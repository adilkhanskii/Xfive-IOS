#!/usr/bin/env node
// Перенос старых результатов ИИ-генераций из Supabase Storage в Bunny Storage.
//
// --dry-run (по умолчанию): только чтение. SQL идёт в read-only транзакции
// через `supabase db query --linked` (Management API работает и при 402).
// Печатает по бакетам: объекты, байты, какие строки БД переключатся и сколько
// останется в Supabase после чистки перенесённого.
//
// --apply (только по «да» владельца, после оплаты Pro и секретов Bunny):
// для каждого объекта скачать из Supabase → сверить размер и sha256 →
// PUT в Bunny с заголовком Checksum → сверить размер/sha256 в Bunny →
// перевести строку generated_assets на метку bunny-<бакет>. Повторный запуск
// продолжает с места остановки (что уже переведено, видно по БД). Копию в
// Supabase скрипт не удаляет никогда — чистка отдельно, по «да» владельца.
//
// Манифесты генераций (image/voice manifest, video result_object_path) не
// трогаем: пути те же, а где лежит файл, читатели узнают по generated_assets.
//
// Запуск из папки, где сделан `supabase link`:
//   node supabase/scripts/migrate-generation-storage-to-bunny.mjs --dry-run
//   node .../migrate-generation-storage-to-bunny.mjs --apply \
//     --confirm-project <ref> [--buckets image] [--limit 50] [--concurrency 4]
// Для --apply нужны env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// BUNNY_STORAGE_ZONE, BUNNY_STORAGE_KEY, BUNNY_STORAGE_HOST,
// BUNNY_STORAGE_CDN_HOST, BUNNY_STORAGE_TOKEN_KEY.
// Ключей Bunny на руках нет (они только в секретах функций) — тот же перенос
// на сервере: Edge Function migrate-generation-storage.

import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import {
  bunnyAliasFor,
  DEFAULT_BUNNY_BUCKETS,
  GENERATION_RESULT_BUCKETS,
  normalizeBunnyStorageConfig,
} from "../functions/_shared/generation-storage.mjs";
// Тот же шаг переноса, что в Edge Function migrate-generation-storage.
import {
  classifyObject as classify,
  migrateObject,
} from "../functions/_shared/generation-storage-migration.mjs";

const SHORT_NAMES = { image: 0, voice: 1, video: 2 };
const MiB = 1024 * 1024;
const FREE_PLAN_BYTES = 1024 * MiB;

const { values: options } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    "apply": { type: "boolean", default: false },
    "buckets": { type: "string", default: "" },
    "workdir": { type: "string", default: process.cwd() },
    "json": { type: "string", default: "" },
    "state": { type: "string", default: "" },
    "limit": { type: "string", default: "0" },
    "concurrency": { type: "string", default: "4" },
    "include-trend": { type: "boolean", default: false },
    "include-orphans": { type: "boolean", default: false },
    "confirm-project": { type: "string", default: "" },
  },
});

const buckets = parseBuckets(options.buckets);

function parseBuckets(raw) {
  const names = String(raw || "").split(",").map((name) => name.trim())
    .filter(Boolean)
    .map((name) =>
      name in SHORT_NAMES ? GENERATION_RESULT_BUCKETS[SHORT_NAMES[name]] : name
    );
  const unknown = names.filter((name) =>
    !GENERATION_RESULT_BUCKETS.includes(name)
  );
  if (unknown.length) throw new Error(`unknown bucket: ${unknown.join(", ")}`);
  return names.length ? [...new Set(names)] : [...DEFAULT_BUNNY_BUCKETS];
}

function sqlList(items) {
  return items.map((item) => `'${String(item).replace(/'/g, "''")}'`).join(
    ",",
  );
}

// Любой SQL этого скрипта — только чтение: первая команда закрывает запись.
function runReadOnlySQL(sql) {
  const statement = `set transaction read only;\n${sql}`;
  const result = spawnSync(
    "supabase",
    [
      "db",
      "query",
      "--linked",
      "--agent=no",
      "-o",
      "json",
      "--workdir",
      options.workdir,
      statement,
    ],
    { encoding: "utf8", maxBuffer: 512 * MiB },
  );
  if (result.status !== 0) {
    const reason = String(result.stderr || result.error || "")
      .split("\n")
      .filter((line) => line && !/new version|recommend|Initialising/i.test(line))
      .slice(-3)
      .join(" | ");
    throw new Error(`supabase db query failed: ${reason}`);
  }
  const parsed = JSON.parse(result.stdout);
  return Array.isArray(parsed) ? parsed : parsed.rows || [];
}

// Одна строка на объект трёх бакетов + что на него ссылается в БД.
function planSQL(bucketNames) {
  return `
with objs as (
  select o.bucket_id as bucket, o.name as path,
         coalesce((o.metadata->>'size')::bigint, 0) as size
    from storage.objects o
   where o.bucket_id in (${sqlList(bucketNames)})
),
expected as (
  select 'image-generation-results' as bucket, item->>'path' as path,
         item->>'sha256' as sha256
    from public.image_generation_requests r,
         jsonb_array_elements(r.result_manifest->'objects') item
   where r.result_manifest is not null
  union all
  select 'voice-generation-results', r.result_manifest->'object'->>'path',
         r.result_manifest->'object'->>'sha256'
    from public.voice_generation_requests r
   where r.result_manifest is not null
  union all
  select 'video-generation-results', j.result_object_path, j.result_sha256
    from public.video_generation_jobs j
   where j.result_object_path is not null
),
trend as (
  select j.result_object_path as path
    from public.trend_video_jobs t
    join public.video_generation_jobs j on j.id = t.job_id
   where j.result_object_path is not null
),
-- Строки галереи с бакетом Supabase, у которых файла в Supabase нет.
missing as (
  select a.bucket_id as bucket, a.object_path as path, 0::bigint as size
    from public.generated_assets a
   where a.bucket_id in (${sqlList(bucketNames)})
     and not exists (select 1 from storage.objects o
                      where o.bucket_id = a.bucket_id
                        and o.name = a.object_path)
),
candidates as (
  select bucket, path, size, true as in_supabase from objs
  union all
  select bucket, path, size, false from missing
)
select c.bucket, c.path, c.size, c.in_supabase,
       a.id as asset_id, a.user_id::text as user_id,
       (alias.id is not null) as has_alias_row,
       (select e.sha256 from expected e
         where e.bucket = c.bucket and e.path = c.path limit 1) as sha256,
       exists (select 1 from expected e
                where e.bucket = c.bucket and e.path = c.path) as in_manifest,
       (c.bucket = 'video-generation-results'
         and c.path in (select path from trend)) as is_trend
  from candidates c
  left join public.generated_assets a
    on a.bucket_id = c.bucket and a.object_path = c.path
  left join public.generated_assets alias
    on alias.bucket_id = 'bunny-' || c.bucket and alias.object_path = c.path
 order by c.bucket, c.path`;
}

function summarySQL() {
  return `
select 'total' as kind, null::text as bucket,
       count(*)::bigint as n,
       coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint as bytes
  from storage.objects o
union all
select 'alias_rows', a.bucket_id, count(*)::bigint, 0::bigint
  from public.generated_assets a
 where a.bucket_id like 'bunny-%'
 group by a.bucket_id
union all
select 'image_requests_with_result', 'image-generation-results',
       count(*)::bigint, 0::bigint
  from public.image_generation_requests r
 where r.result_manifest is not null
union all
select 'voice_requests_with_result', 'voice-generation-results',
       count(*)::bigint, 0::bigint
  from public.voice_generation_requests r
 where r.result_manifest is not null
union all
select 'video_jobs_with_result', 'video-generation-results',
       count(*)::bigint, 0::bigint
  from public.video_generation_jobs j
 where j.result_object_path is not null`;
}

function mb(bytes) {
  return `${(Number(bytes) / MiB).toFixed(1)} MB`;
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function dryRun() {
  const rows = runReadOnlySQL(planSQL(GENERATION_RESULT_BUCKETS));
  const summary = runReadOnlySQL(summarySQL());
  const total = summary.find((item) => item.kind === "total");
  const countOf = (kind, bucket) =>
    Number(
      summary.find((item) => item.kind === kind && item.bucket === bucket)?.n ||
        0,
    );
  const report = [];
  for (const bucket of GENERATION_RESULT_BUCKETS) {
    const all = rows.filter((row) => row.bucket === bucket);
    const own = all.filter((row) => row.in_supabase !== false);
    const notInSupabase = all.filter((row) => row.in_supabase === false);
    const sum = (list) => list.reduce((acc, row) => acc + Number(row.size), 0);
    const group = (kind) => own.filter((row) => classify(row) === kind);
    const move = group("move");
    const orphan = group("orphan");
    const trend = group("trend");
    const already = group("already");
    const inScope = buckets.includes(bucket);
    const copy = inScope
      ? [
        ...move,
        ...(options["include-trend"] ? trend : []),
        ...(options["include-orphans"] ? orphan : []),
      ]
      : [];
    report.push({
      bucket,
      in_scope: inScope,
      objects: own.length,
      bytes: sum(own),
      to_copy: copy.length,
      to_copy_bytes: sum(copy),
      asset_rows_to_switch: copy.filter((row) => row.asset_id).length,
      manifest_refs: own.filter((row) => row.in_manifest).length,
      manifest_rows_changed: 0,
      generation_rows_with_result: countOf(
        bucket === "image-generation-results"
          ? "image_requests_with_result"
          : bucket === "voice-generation-results"
          ? "voice_requests_with_result"
          : "video_jobs_with_result",
        bucket,
      ),
      orphans: orphan.length,
      orphan_bytes: sum(orphan),
      trend_skipped: trend.length,
      trend_bytes: sum(trend),
      already_in_bunny: Math.max(
        already.length,
        countOf("alias_rows", bunnyAliasFor(bucket)),
      ),
      // Строки без файла в Supabase: --apply проверит их по Bunny и переключит,
      // если файл там тот же. Руками как мусор не удалять.
      rows_without_supabase_file: notInSupabase.length,
    });
  }
  const totalBytes = Number(total?.bytes || 0);
  const moved = report.reduce((acc, item) => acc + item.to_copy_bytes, 0);
  const orphanBytes = report.reduce(
    (acc, item) => acc + (item.in_scope ? item.orphan_bytes : 0),
    0,
  );
  const result = {
    mode: "dry-run",
    generated_at: new Date().toISOString(),
    scope: buckets,
    buckets: report,
    supabase_total_bytes_now: totalBytes,
    supabase_total_objects_now: Number(total?.n || 0),
    supabase_bytes_after_cleanup_of_moved: totalBytes - moved,
    supabase_bytes_after_cleanup_incl_orphans: totalBytes - moved -
      (options["include-orphans"] ? 0 : orphanBytes),
    free_plan_bytes: FREE_PLAN_BYTES,
  };
  printDryRun(result);
  if (options.json) {
    writeFileSync(options.json, `${JSON.stringify(result, null, 2)}\n`);
  }
}

function printDryRun(result) {
  const header = [
    pad("бакет", 26),
    pad("перенос", 8),
    pad("объектов", 9),
    pad("размер", 11),
    pad("копировать", 18),
    pad("строк→bunny-", 13),
    pad("манифесты", 10),
    pad("сироты", 16),
    pad("тренд(web)", 11),
    pad("уже bunny", 10),
    "строк без файла в Supabase",
  ].join(" | ");
  console.log(header);
  console.log("-".repeat(header.length));
  for (const item of result.buckets) {
    console.log([
      pad(item.bucket, 26),
      pad(item.in_scope ? "да" : "нет", 8),
      pad(item.objects, 9),
      pad(mb(item.bytes), 11),
      pad(`${item.to_copy} / ${mb(item.to_copy_bytes)}`, 18),
      pad(item.asset_rows_to_switch, 13),
      pad(`${item.manifest_refs}→0`, 10),
      pad(`${item.orphans} / ${mb(item.orphan_bytes)}`, 16),
      pad(item.trend_skipped, 11),
      pad(item.already_in_bunny, 10),
      item.rows_without_supabase_file,
    ].join(" | "));
  }
  console.log("");
  console.log(
    `Supabase Storage сейчас (все бакеты): ${mb(result.supabase_total_bytes_now)}` +
      ` в ${result.supabase_total_objects_now} объектах; лимит Free: ` +
      `${mb(result.free_plan_bytes)}`,
  );
  console.log(
    "После переноса и удаления перенесённых копий (по «да» владельца): " +
      mb(result.supabase_bytes_after_cleanup_of_moved),
  );
  console.log(
    "Если удалить ещё и сирот из бакетов переноса: " +
      mb(result.supabase_bytes_after_cleanup_incl_orphans),
  );
  console.log(
    "Манифесты генераций не меняются (пути те же): «манифесты N→0» = " +
      "N ссылок, 0 изменённых строк. Переключается только generated_assets.",
  );
  console.log(
    "«Строк без файла в Supabase»: --apply проверит их по Bunny и переключит, " +
      "если там тот же файл (sha256). Руками как мусор не удалять.",
  );
}

function requiredEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is required for --apply`);
  return value;
}

async function apply() {
  const supabaseURL = requiredEnv("SUPABASE_URL").replace(/\/+$/, "");
  const serviceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
  const projectRef = new URL(supabaseURL).hostname.split(".")[0];
  if (options["confirm-project"] !== projectRef) {
    throw new Error(
      `--apply needs --confirm-project ${projectRef} (protects from a wrong project)`,
    );
  }
  const bunny = normalizeBunnyStorageConfig(process.env);
  if (!bunny) throw new Error("BUNNY_STORAGE_* env is missing or invalid");
  const rows = runReadOnlySQL(planSQL(buckets)).filter((row) => {
    const kind = classify(row);
    if (kind === "trend") return options["include-trend"];
    if (kind === "orphan") return options["include-orphans"];
    // not_in_supabase безопасно: переключаем, только если в Bunny тот же файл.
    return kind === "move" || kind === "not_in_supabase";
  });
  const limit = Math.max(0, Number(options.limit) || 0);
  const queue = limit ? rows.slice(0, limit) : rows;
  const statePath = options.state ||
    `bunny-migration-${new Date().toISOString().slice(0, 10)}.jsonl`;
  const context = { supabaseURL, serviceKey, bunny };
  const counters = { copied: 0, verified_existing: 0, failed: 0, bytes: 0 };
  let next = 0;
  async function worker() {
    while (next < queue.length) {
      const row = queue[next];
      next += 1;
      const entry = {
        at: new Date().toISOString(),
        bucket: row.bucket,
        path: row.path,
      };
      try {
        const outcome = await migrateObject({ ...context, row });
        counters[outcome.status] = (counters[outcome.status] || 0) + 1;
        if (outcome.status === "copied" || outcome.status === "verified_existing") {
          counters.bytes += Number(row.size);
        }
        appendFileSync(statePath, `${JSON.stringify({ ...entry, ...outcome })}\n`);
      } catch (error) {
        counters.failed += 1;
        const reason = error instanceof Error ? error.message : String(error);
        const line = JSON.stringify({ ...entry, status: "failed", reason });
        appendFileSync(statePath, `${line}\n`);
        console.error(`FAIL ${row.bucket}/${row.path}: ${reason}`);
      }
      if ((next % 50) === 0) {
        console.log(`… ${next}/${queue.length} ${JSON.stringify(counters)}`);
      }
    }
  }
  const concurrency = Math.min(8, Math.max(1, Number(options.concurrency) || 4));
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  console.log(`done ${queue.length} objects: ${JSON.stringify(counters)}`);
  console.log(`state log: ${statePath} (Supabase copies were NOT deleted)`);
  // Не ошибка переноса, но человеку надо посмотреть: строка есть, файла нет
  // нигде, или в Bunny лежит другой файл (строку тогда не переключали).
  const attention = (counters.missing_everywhere || 0) +
    (counters.bunny_sha256_mismatch || 0);
  if (attention) {
    console.log(`check by hand: ${attention} rows (see state log statuses)`);
  }
  if (counters.failed) process.exitCode = 1;
}

if (options.apply && options["dry-run"]) {
  throw new Error("use either --dry-run or --apply");
}
if (options.apply) {
  await apply();
} else {
  dryRun();
}
