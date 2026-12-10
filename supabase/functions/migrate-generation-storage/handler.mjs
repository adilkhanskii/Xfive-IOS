// Одноразовый перенос старых результатов генераций из Supabase Storage в
// Bunny Storage — на сервере, с ключами Bunny из секретов функции: у
// оператора их нет, поэтому локальный --apply CLI запустить нечем. Шаг
// переноса тот же, что в CLI: _shared/generation-storage-migration.mjs.
//
// POST, только Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>. Тело:
//   { dryRun?: true, limit?: 20 (до 200), concurrency?: 3 (до 6),
//     buckets?: ["image-generation-results"], after?: "<next из ответа>" }
// dryRun (по умолчанию) только считает. Иначе — до limit объектов за вызов
// и стоп по таймеру; повторный вызов продолжает с места: переведённые строки
// (bucket_id = bunny-…) в выборку уже не попадают. Копию в Supabase не
// удаляет никогда. Ключи в ответ и логи не попадают.
//
// Образцы голосов: { buckets: ["voice-samples"] } (только отдельным вызовом,
// voice-samples должен быть в GENERATION_STORAGE_BUNNY_BUCKETS). Строки —
// user_voices с sample_path, курсор after = user_voices.id. Строки из выборки
// не уходят, поэтому идём по next до stoppedBy "end"; повтор с начала
// безопасен — готовая копия сверяется по sha256 и не перезаливается.
//
// Голос и видео (этап 2б): { buckets: ["voice-generation-results"] } и/или
// "video-generation-results" (без картинок, оба в GENERATION_STORAGE_BUNNY_BUCKETS)
// — берём только строки старше GENERATION_STORAGE_SUPABASE_DAYS дней (14):
// свежие нужны iPhone 1.1.22 в Supabase. mode: "delete_copies" — удалить копии
// в Supabase у уже перенесённых (метка bunny-) после сверки размера и sha256 с
// Bunny; dryRun считает, сколько освободится, удаление — только при
// GENERATION_STORAGE_DELETE_SUPABASE_COPY=on.
//
// Ночная задача (pg_cron, миграция 20261211120000): заголовок
// X-X5-Reconcile-Secret = GENERATION_STORAGE_CRON_SECRET, тело не читаем —
// голос, потом видео: перенос старше N дней, затем удаление копий, если флаг.
import {
  bearerToken,
  json,
  normalizeUUID,
  timingSafeEqual,
} from "../_shared/bunny-stream.mjs";
import {
  baseBucketOf,
  DEFAULT_BUNNY_BUCKETS,
  GENERATION_RESULT_BUCKETS,
  readGenerationStorage,
  statBunnyObject,
  SUPABASE_FIRST_BUCKETS,
  VOICE_SAMPLE_BUCKET,
} from "../_shared/generation-storage.mjs";
import {
  classifyObject,
  downloadSupabaseObject,
  migrateObject,
  sha256Hex,
  sha256InBunny,
} from "../_shared/generation-storage-migration.mjs";

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 200;
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 6;
// Функцию без ответа обрывают на 150 с: после 100 с новые объекты не берём,
// начатые успевают закончиться.
export const TIME_BUDGET_MS = 100_000;
const PAGE_SIZE = 100;

const BUNNY_SECRET_NAMES = Object.freeze([
  "BUNNY_STORAGE_ZONE",
  "BUNNY_STORAGE_KEY",
  "BUNNY_STORAGE_HOST",
  "BUNNY_STORAGE_CDN_HOST",
  "BUNNY_STORAGE_TOKEN_KEY",
]);
const MOVED = new Set(["copied", "verified_existing", "reconciled"]);
// Строка есть, а файла нет нигде или в Bunny другой файл: смотреть руками.
const ATTENTION = new Set(["missing_everywhere", "bunny_sha256_mismatch"]);
const VIDEO_BUCKET = "video-generation-results";
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_CRON_SECRET_LENGTH = 32;

// Откуда sha256 из манифеста генерации (как в CLI): лишняя сверка перед
// копией. generated_assets.source_id — id запроса/задачи генерации.
const MANIFESTS = Object.freeze({
  "image-generation-results": {
    table: "image_generation_requests",
    columns: "id,result_manifest",
  },
  "voice-generation-results": {
    table: "voice_generation_requests",
    columns: "id,result_manifest",
  },
  "video-generation-results": {
    table: "video_generation_jobs",
    columns: "id,result_object_path,result_sha256",
  },
});

/**
 * deps: supabaseURL, serviceRoleKey, getEnv, fetchImpl, now, timeBudgetMs,
 * listAssets({buckets, after, limit, before}), countAssets({buckets, after,
 * before}), selectIn(table, columns, column, values), listFolder(bucket,
 * folder), listVoiceSamples({after, limit}) → [{id, user_id, sample_path}],
 * countVoiceSamples({after}), listSupabaseCopies({buckets, before, after,
 * limit}) → [{id, user_id, bucket_id, object_path, size}] — строки bunny-,
 * у которых в Supabase ещё лежит копия.
 */
export function createMigrateGenerationStorageHandler(deps) {
  const now = deps.now || (() => Date.now());
  const budget = deps.timeBudgetMs ?? TIME_BUDGET_MS;
  return async function handleMigration(request) {
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }
    // Ночная задача — свой секрет (как у других pg_cron-задач); иначе только
    // service_role. Ключи сверяем целиком и за постоянное время.
    const cronSecret = request.headers.get("X-X5-Reconcile-Secret");
    const cron = cronSecret !== null;
    if (cron) {
      const expected = env(deps, "GENERATION_STORAGE_CRON_SECRET");
      if (
        expected.length < MIN_CRON_SECRET_LENGTH ||
        !timingSafeEqual(cronSecret, expected)
      ) {
        return json({ error: "unauthorized" }, 401);
      }
    } else {
      const serviceKey = String(deps.serviceRoleKey || "");
      if (
        serviceKey.length < 32 ||
        !timingSafeEqual(bearerToken(request), serviceKey)
      ) {
        return json({ error: "unauthorized" }, 401);
      }
    }
    const storage = readGenerationStorage(deps.getEnv);
    if (!storage.bunny) {
      // Только имена пустых секретов, значения не отдаём.
      const missing = BUNNY_SECRET_NAMES.filter((name) =>
        !String(deps.getEnv(name) ?? "").trim()
      );
      return json({
        error: "bunny_not_configured",
        message: "Нет ключей Bunny Storage в секретах Edge Functions " +
          "(или неверный формат). Нужны: " + BUNNY_SECRET_NAMES.join(", "),
        missing,
      }, 412);
    }
    const startedAt = now();
    const timeUp = () => now() - startedAt >= budget;
    if (cron) {
      return json(await runNightly({ deps, storage, timeUp, now }), 200);
    }
    const body = await readBody(request);
    const options = body
      ? parseOptions(body, storage, deps, now())
      : { error: "body_invalid_json" };
    if (options.error) return json(options, 400);

    const report = await runPass({
      deps,
      options,
      bunny: storage.bunny,
      timeUp,
    });
    return json(report, report.stoppedBy === "error" ? 502 : 200);
  };
}

async function runPass({ deps, options, bunny, timeUp }) {
  const voice = options.buckets[0] === VOICE_SAMPLE_BUCKET;
  const before = options.before || null;
  const run = {
    deps,
    options,
    bunny,
    timeUp,
    // Образцы голосов берём из user_voices в том же виде, что строки
    // generated_assets: дальше общий путь (листинг, копия, сверка).
    listRows: voice
      ? async ({ after, limit }) =>
        (await deps.listVoiceSamples({ after, limit })).map(voiceRow)
      : ({ buckets, after, limit }) =>
        deps.listAssets({ buckets, after, limit, before }),
    countRows: voice
      ? ({ after }) => deps.countVoiceSamples({ after })
      : ({ buckets, after }) => deps.countAssets({ buckets, after, before }),
  };
  let report;
  if (options.mode === "delete_copies") {
    report = options.dryRun ? await countCopies(run) : await deleteCopies(run);
  } else {
    report = options.dryRun
      ? await countCandidates(run)
      : await migrateBatch(run);
  }
  // В лог — только счётчики: пути содержат id пользователей.
  console.log(JSON.stringify({
    event: "migrate_generation_storage",
    mode: options.mode,
    buckets: options.buckets,
    dryRun: report.dryRun,
    candidates: report.candidates,
    migrated: report.migrated,
    deleted: report.deleted,
    skipped: report.skipped,
    failed: report.failed.length,
    remaining: report.remaining,
    stoppedBy: report.stoppedBy,
  }));
  return report;
}

// Ночная задача: голос, потом видео — отдельными проходами (сбой одного не
// держит другой). Только бакеты из GENERATION_STORAGE_BUNNY_BUCKETS, только
// старше N дней; копии в Supabase — только при флаге удаления.
async function runNightly({ deps, storage, timeUp, now }) {
  const deleteCopies = deleteCopiesEnabled(deps);
  const passes = [];
  for (const bucket of SUPABASE_FIRST_BUCKETS) {
    if (!storage.mayBeInBunny(bucket)) continue;
    const options = {
      mode: "move",
      dryRun: false,
      limit: MAX_LIMIT,
      concurrency: DEFAULT_CONCURRENCY,
      buckets: [bucket],
      after: null,
      before: cutoffFor(storage, now()),
    };
    const bunny = storage.bunny;
    const move = await runPass({ deps, options, bunny, timeUp });
    const copies = deleteCopies
      ? await runPass({
        deps,
        options: { ...options, mode: "delete_copies" },
        bunny,
        timeUp,
      })
      : null;
    passes.push({ bucket, move, deleteCopies: copies });
  }
  return {
    cron: true,
    supabaseDays: storage.supabaseDays,
    deleteSupabaseCopy: deleteCopies,
    passes,
  };
}

function env(deps, name) {
  return String(deps.getEnv?.(name) ?? "").trim();
}

function deleteCopiesEnabled(deps) {
  return /^(1|true|on|yes)$/i.test(
    env(deps, "GENERATION_STORAGE_DELETE_SUPABASE_COPY"),
  );
}

// Граница «старше N дней»; N = 0 — без границы.
function cutoffFor(storage, nowMs) {
  return storage.supabaseDays > 0
    ? new Date(nowMs - storage.supabaseDays * DAY_MS).toISOString()
    : null;
}

async function readBody(request) {
  const text = await request.text().catch(() => "");
  if (!text.trim()) return {};
  try {
    const body = JSON.parse(text);
    const isObject = body && typeof body === "object" && !Array.isArray(body);
    return isObject ? body : null;
  } catch {
    return null;
  }
}

function parseOptions(body, storage, deps, nowMs) {
  const buckets = body.buckets ?? [...DEFAULT_BUNNY_BUCKETS];
  const allowed = [...GENERATION_RESULT_BUCKETS, VOICE_SAMPLE_BUCKET];
  if (
    !Array.isArray(buckets) || !buckets.length ||
    !buckets.every((bucket) => allowed.includes(bucket))
  ) {
    return { error: "buckets_invalid", allowed };
  }
  // Образцы голосов — из другой таблицы (user_voices), поэтому отдельным
  // вызовом: так курсор after однозначен.
  if (buckets.includes(VOICE_SAMPLE_BUCKET) && new Set(buckets).size > 1) {
    return { error: "voice_samples_alone" };
  }
  // Голос и видео идут с окном N дней — без картинок в том же вызове.
  const aged = buckets.filter((bucket) =>
    SUPABASE_FIRST_BUCKETS.includes(bucket)
  );
  if (aged.length && aged.length !== buckets.length) {
    return { error: "voice_video_alone" };
  }
  // Голос и видео переносим, только если они в GENERATION_STORAGE_BUNNY_BUCKETS
  // (по умолчанию там только картинки).
  const outOfScope = buckets.filter((bucket) => !storage.mayBeInBunny(bucket));
  if (outOfScope.length) {
    return { error: "bucket_not_in_scope", buckets: outOfScope };
  }
  const mode = body.mode ?? "move";
  if (mode !== "move" && mode !== "delete_copies") {
    return { error: "mode_invalid" };
  }
  // Удалять копии в Supabase — только голос/видео и только по флагу владельца;
  // посчитать (dryRun) можно и без флага.
  if (mode === "delete_copies" && !aged.length) {
    return { error: "delete_copies_voice_video_only" };
  }
  if (
    mode === "delete_copies" && body.dryRun === false &&
    !deleteCopiesEnabled(deps)
  ) {
    return { error: "delete_copies_disabled" };
  }
  const after = normalizeUUID(body.after);
  if (body.after != null && body.after !== "" && !after) {
    return { error: "after_invalid" };
  }
  return {
    mode,
    // Писать — только по явному dryRun: false.
    dryRun: body.dryRun !== false,
    limit: bounded(body.limit, DEFAULT_LIMIT, MAX_LIMIT),
    concurrency: bounded(
      body.concurrency,
      DEFAULT_CONCURRENCY,
      MAX_CONCURRENCY,
    ),
    buckets: [...new Set(buckets)],
    after,
    // Свежие голос/видео (моложе N дней) не трогаем: их ждут iPhone 1.1.22.
    before: aged.length ? cutoffFor(storage, nowMs) : null,
  };
}

function bounded(value, fallback, maximum) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number < 1) return fallback;
  return Math.min(maximum, number);
}

async function countCandidates(run) {
  const { options } = run;
  const report = {
    dryRun: true,
    buckets: options.buckets,
    candidates: 0,
    bytes: 0,
    notInSupabase: 0,
    trend: 0,
    failed: [],
    next: options.after || null,
    stoppedBy: "",
    complete: false,
  };
  try {
    while (!report.stoppedBy) {
      if (run.timeUp()) {
        report.stoppedBy = "time";
        break;
      }
      const page = await run.listRows({
        buckets: options.buckets,
        after: report.next || "",
        limit: PAGE_SIZE,
      });
      for (const { row, kind } of await describePage(page, run)) {
        if (kind === "move") {
          report.candidates += 1;
          report.bytes += row.size;
        } else if (kind === "not_in_supabase") {
          report.notInSupabase += 1;
        } else if (kind === "trend") {
          report.trend += 1;
        } else {
          report.failed.push(failure(row, "supabase_list_failed"));
        }
      }
      if (page.length) report.next = page[page.length - 1].id;
      if (page.length < PAGE_SIZE) report.stoppedBy = "end";
    }
  } catch (error) {
    report.stoppedBy = "error";
    report.error = errorCode(error);
  }
  report.complete = report.stoppedBy === "end";
  return report;
}

async function migrateBatch(run) {
  const { options } = run;
  const report = {
    dryRun: false,
    buckets: options.buckets,
    limit: options.limit,
    concurrency: options.concurrency,
    migrated: 0,
    bytes: 0,
    statuses: {},
    skipped: 0,
    attention: [],
    failed: [],
    remaining: null,
    next: options.after || null,
    stoppedBy: "",
  };
  // В limit идут только объекты с файлом в Supabase (их копируем). Строки
  // без файла — одна сверка с Bunny, как в CLI; переключаются, только если
  // в Bunny тот же файл.
  let copies = 0;
  try {
    while (!report.stoppedBy) {
      if (copies >= options.limit) {
        report.stoppedBy = "limit";
        break;
      }
      if (run.timeUp()) {
        report.stoppedBy = "time";
        break;
      }
      const pageSize = Math.min(PAGE_SIZE, options.limit - copies);
      const page = await run.listRows({
        buckets: options.buckets,
        after: report.next || "",
        limit: pageSize,
      });
      const rows = await describePage(page, run);
      const work = rows.filter((item) =>
        item.kind === "move" || item.kind === "not_in_supabase"
      );
      copies += work.filter((item) => item.kind === "move").length;
      const taken = await runPool({
        items: work,
        concurrency: options.concurrency,
        shouldStop: run.timeUp,
        task: (item) => migrateOne(item.row, run, report),
      });
      // Курсор — до первого объекта, не взятого по таймеру: с него начнётся
      // следующий вызов.
      const stop = taken < work.length
        ? rows.indexOf(work[taken])
        : rows.length;
      for (const item of rows.slice(0, stop)) {
        if (item.kind === "trend") report.skipped += 1;
        if (item.kind === "list_failed") {
          report.failed.push(failure(item.row, "supabase_list_failed"));
        }
      }
      if (stop > 0) report.next = rows[stop - 1].row.id;
      if (stop < rows.length) report.stoppedBy = "time";
      else if (page.length < pageSize) report.stoppedBy = "end";
    }
    // remaining — строк Supabase-бакетов после курсора; 0 = проход дошёл
    // до конца. Упавшие видны в failed, их возьмёт новый проход без after.
    if (report.stoppedBy === "end") {
      report.remaining = 0;
    } else {
      report.remaining = await run.countRows({
        buckets: options.buckets,
        after: report.next || "",
      });
    }
  } catch (error) {
    report.stoppedBy = "error";
    report.error = errorCode(error);
  }
  return report;
}

async function migrateOne(row, run, report) {
  try {
    const outcome = await migrateObject({
      row,
      supabaseURL: run.deps.supabaseURL,
      serviceKey: run.deps.serviceRoleKey,
      bunny: run.bunny,
      fetchImpl: run.deps.fetchImpl,
    });
    const status = outcome.status;
    report.statuses[status] = (report.statuses[status] || 0) + 1;
    if (MOVED.has(status)) {
      report.migrated += 1;
      report.bytes += row.size;
      return;
    }
    report.skipped += 1;
    if (ATTENTION.has(status)) {
      report.attention.push({ bucket: row.bucket, path: row.path, status });
    }
  } catch (error) {
    report.failed.push(failure(row, errorCode(error)));
  }
}

// Строки с меткой bunny-, у которых копия ещё в Supabase (RPC
// generation_storage_supabase_copies), в виде строк переноса.
async function listCopies(run, after, limit) {
  const { options } = run;
  const rows = await run.deps.listSupabaseCopies({
    buckets: options.buckets,
    before: options.before || null,
    after: after || "",
    limit,
  });
  return rows.map((asset) => ({
    id: asset.id,
    user_id: asset.user_id,
    bucket: baseBucketOf(asset.bucket_id),
    path: String(asset.object_path || ""),
    size: Number(asset.size) || 0,
  }));
}

// dryRun удаления: сколько копий и байт освободится в Supabase.
async function countCopies(run) {
  const { options } = run;
  const report = {
    dryRun: true,
    mode: "delete_copies",
    buckets: options.buckets,
    deleteEnabled: deleteCopiesEnabled(run.deps),
    candidates: 0,
    bytes: 0,
    failed: [],
    next: options.after || null,
    stoppedBy: "",
    complete: false,
  };
  try {
    while (!report.stoppedBy) {
      if (run.timeUp()) {
        report.stoppedBy = "time";
        break;
      }
      const page = await listCopies(run, report.next, PAGE_SIZE);
      report.candidates += page.length;
      report.bytes += page.reduce((sum, row) => sum + row.size, 0);
      if (page.length) report.next = page[page.length - 1].id;
      if (page.length < PAGE_SIZE) report.stoppedBy = "end";
    }
  } catch (error) {
    report.stoppedBy = "error";
    report.error = errorCode(error);
  }
  report.complete = report.stoppedBy === "end";
  return report;
}

async function deleteCopies(run) {
  const { options } = run;
  const report = {
    dryRun: false,
    mode: "delete_copies",
    buckets: options.buckets,
    limit: options.limit,
    concurrency: options.concurrency,
    deleted: 0,
    bytes: 0,
    attention: [],
    failed: [],
    next: options.after || null,
    stoppedBy: "",
  };
  let taken = 0;
  try {
    while (!report.stoppedBy) {
      if (taken >= options.limit) {
        report.stoppedBy = "limit";
        break;
      }
      if (run.timeUp()) {
        report.stoppedBy = "time";
        break;
      }
      const pageSize = Math.min(PAGE_SIZE, options.limit - taken);
      const page = await listCopies(run, report.next, pageSize);
      const done = await runPool({
        items: page,
        concurrency: options.concurrency,
        shouldStop: run.timeUp,
        task: (row) => deleteOne(row, run, report),
      });
      taken += done;
      // Курсор и для неудачных: повтор возьмёт их новым проходом без after.
      if (done > 0) report.next = page[done - 1].id;
      if (done < page.length) report.stoppedBy = "time";
      else if (page.length < pageSize) report.stoppedBy = "end";
    }
  } catch (error) {
    report.stoppedBy = "error";
    report.error = errorCode(error);
  }
  return report;
}

async function deleteOne(row, run, report) {
  try {
    const status = await deleteSupabaseCopy(row, run);
    if (status === "supabase_copy_deleted") {
      report.deleted += 1;
      report.bytes += row.size;
      return;
    }
    report.attention.push({ bucket: row.bucket, path: row.path, status });
  } catch (error) {
    report.failed.push(failure(row, errorCode(error)));
  }
}

// Копию в Supabase удаляем, только если в Bunny тот же файл: размер и sha256
// копии в Bunny совпали с байтами из Supabase. Иначе — «посмотреть руками».
async function deleteSupabaseCopy(row, run) {
  const { deps, bunny } = run;
  if (!SUPABASE_FIRST_BUCKETS.includes(row.bucket)) {
    throw new Error("delete_bucket_not_allowed");
  }
  const fetchImpl = deps.fetchImpl || fetch;
  const bytes = await downloadSupabaseObject({
    supabaseURL: deps.supabaseURL,
    serviceKey: deps.serviceRoleKey,
    row,
    fetchImpl,
  });
  const sha256 = await sha256Hex(bytes);
  const stat = await statBunnyObject({
    config: bunny,
    bucket: row.bucket,
    path: row.path,
    fetchImpl,
  });
  if (!stat || stat.length !== bytes.byteLength) return "bunny_copy_missing";
  if (await sha256InBunny({ bunny, row, stat, fetchImpl }) !== sha256) {
    return "bunny_sha256_mismatch";
  }
  const response = await fetchImpl(
    `${deps.supabaseURL}/storage/v1/object/${row.bucket}`,
    {
      method: "DELETE",
      headers: {
        apikey: deps.serviceRoleKey,
        Authorization: `Bearer ${deps.serviceRoleKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefixes: [row.path] }),
    },
  );
  await response.body?.cancel?.().catch?.(() => undefined);
  if (!response.ok) {
    throw new Error(`supabase_delete_failed_${response.status}`);
  }
  return "supabase_copy_deleted";
}

// Для страницы строк: есть ли файл в Supabase и какого размера (листинг
// папки Storage API — те же metadata.size, что storage.objects в CLI),
// sha256 из манифеста и видео по шаблону с сайта.
async function describePage(page, run) {
  const { deps, options } = run;
  const folders = new Map();
  for (const asset of page) {
    const { folder } = splitPath(asset.object_path);
    const key = `${asset.bucket_id}/${folder}`;
    if (!folders.has(key)) {
      folders.set(key, { bucket: asset.bucket_id, folder, files: null });
    }
  }
  await runPool({
    items: [...folders.values()],
    concurrency: options.concurrency,
    task: async (entry) => {
      entry.files = await listFiles(deps, entry.bucket, entry.folder);
    },
  });

  const expected = new Map();
  const trend = new Set();
  for (const bucket of options.buckets) {
    const ids = sourceIDs(page, bucket);
    // У образцов голоса манифеста нет — сверка только Supabase → Bunny.
    const source = MANIFESTS[bucket];
    if (!ids.length || !source) continue;
    // Сверка с манифестом — лишняя: копия и так сверяется по размеру и
    // sha256 (Supabase → Bunny). На проде у service_role нет SELECT на
    // image_generation_requests (05.12) — тогда идём без неё, а не падаем.
    let records = [];
    try {
      records = await deps.selectIn(source.table, source.columns, "id", ids);
    } catch {
      records = [];
    }
    const byID = new Map(
      records.map((record) => [normalizeUUID(record.id), record]),
    );
    for (const asset of page) {
      if (asset.bucket_id !== bucket) continue;
      const record = byID.get(normalizeUUID(asset.source_id));
      if (record) {
        expected.set(asset.id, sha256Of(bucket, record, asset.object_path));
      }
    }
    if (bucket === VIDEO_BUCKET) {
      // generate-trend-video (сайт) подписывает только Supabase — такие
      // видео не переносим, как и CLI.
      const jobs = await deps.selectIn(
        "trend_video_jobs",
        "job_id",
        "job_id",
        ids,
      );
      for (const job of jobs) trend.add(normalizeUUID(job.job_id));
    }
  }

  return page.map((asset) => {
    const { folder, name } = splitPath(asset.object_path);
    const files = folders.get(`${asset.bucket_id}/${folder}`).files;
    const row = {
      id: asset.id,
      bucket: asset.bucket_id,
      path: asset.object_path,
      size: files?.get(name) ?? 0,
      in_supabase: Boolean(files?.has(name)),
      sha256: expected.get(asset.id) || null,
      asset_id: asset.id,
      user_id: asset.user_id,
      has_alias_row: false,
      is_trend: asset.bucket_id === VIDEO_BUCKET &&
        trend.has(normalizeUUID(asset.source_id)),
    };
    return { row, kind: files ? classifyObject(row) : "list_failed" };
  });
}

async function listFiles(deps, bucket, folder) {
  try {
    const files = await deps.listFolder(bucket, folder);
    return new Map(files.map((file) => [file.name, Number(file.size) || 0]));
  } catch {
    // Не знаем, есть ли файл: строку не трогаем, она уходит в failed.
    return null;
  }
}

function sha256Of(bucket, record, path) {
  if (bucket === "image-generation-results") {
    const objects = record.result_manifest?.objects;
    const item = Array.isArray(objects)
      ? objects.find((entry) => entry?.path === path)
      : null;
    return item?.sha256 || null;
  }
  if (bucket === "voice-generation-results") {
    const item = record.result_manifest?.object;
    return item?.path === path ? item.sha256 || null : null;
  }
  return record.result_object_path === path ? record.result_sha256 : null;
}

// user_voices → строка в виде generated_assets (id — курсор, путь — sample_path).
function voiceRow(voice) {
  return {
    id: voice.id,
    user_id: voice.user_id,
    bucket_id: VOICE_SAMPLE_BUCKET,
    object_path: voice.sample_path,
    source_id: null,
  };
}

function sourceIDs(page, bucket) {
  const ids = page
    .filter((asset) => asset.bucket_id === bucket)
    .map((asset) => normalizeUUID(asset.source_id))
    .filter(Boolean);
  return [...new Set(ids)];
}

function splitPath(path) {
  const value = String(path || "");
  const slash = value.lastIndexOf("/");
  return {
    folder: slash < 0 ? "" : value.slice(0, slash),
    name: value.slice(slash + 1),
  };
}

// Задачи берутся строго по порядку, поэтому взятые — всегда начало списка
// (по нему считаем курсор). Возвращает, сколько задач взято.
async function runPool({
  items,
  concurrency,
  shouldStop = () => false,
  task,
}) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !shouldStop()) {
      const item = items[next];
      next += 1;
      await task(item);
    }
  };
  const workers = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return next;
}

function failure(row, error) {
  return { bucket: row.bucket, path: row.path, error };
}

function errorCode(error) {
  return String(error instanceof Error ? error.message : error).slice(0, 200);
}
