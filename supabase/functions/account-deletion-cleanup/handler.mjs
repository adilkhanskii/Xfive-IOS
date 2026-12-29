import {
  deleteBunnyObjects,
  GENERATION_RESULT_BUCKETS,
  VOICE_SAMPLE_BUCKET,
} from "../_shared/generation-storage.mjs";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Все пути в Bunny начинаются с <user_id>/: картинки, голос, видео, образцы.
const BUNNY_USER_BUCKETS = Object.freeze([
  ...GENERATION_RESULT_BUCKETS,
  VOICE_SAMPLE_BUCKET,
]);
// Личные папки: uuid в начале пути обязан совпасть с удалённым человеком.
const PERSONAL_PATH =
  /^(?:avatars\/|portfolio\/)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\//;
const SHARED_BUCKETS = Object.freeze([
  "chat-media",
  "course-covers",
  "course-media",
  "videos",
]);
const PAGE_LIMIT = 20;
const MAXIMUM_PAGES = 50;
// Сколько людей и секунд на один ночной вызов; остальные — следующим, через 5 минут.
const MAXIMUM_JOBS = 25;
const TIME_BUDGET_MS = 60_000;

/**
 * Ночная уборка файлов удалённых аккаунтов. Аккаунта в базе уже нет: функция
 * стирает его файлы и отмечает проход. Сбой — запись остаётся в очереди.
 */
export function createAccountDeletionCleanupHandler(deps) {
  return async function handleCleanup(req) {
    if (req.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }
    if (
      !secureEqual(
        req.headers.get("X-Account-Deletion-Secret") || "",
        deps.cronSecret,
      )
    ) {
      return json({ error: "unauthorized" }, 401);
    }
    if (new URL(req.url).searchParams.get("health") === "1") {
      return json({ ok: true, healthy: true });
    }

    const now = deps.now ?? Date.now;
    const deadline = now() + TIME_BUDGET_MS;
    const summary = { processed: 0, deleted: 0, kept: 0, failed: 0 };
    for (let turn = 0; turn < MAXIMUM_JOBS && now() < deadline; turn += 1) {
      const leaseToken = createLeaseToken();
      let job;
      try {
        job = await deps.claimJob({ p_lease_token: leaseToken });
      } catch {
        return json({ error: "cleanup_temporarily_unavailable" }, 503);
      }
      if (job?.status === "empty") break;
      const userID = String(job?.user_id || "").toLowerCase();
      if (job?.status !== "claimed" || !UUID_PATTERN.test(userID)) {
        return json({ error: "cleanup_temporarily_unavailable" }, 503);
      }
      summary.processed += 1;
      try {
        const result = await deleteAccountFiles({ userID, deps });
        summary.deleted += result.deleted;
        summary.kept += result.kept;
        const recorded = await deps.recordCleanupPass({
          p_user_id: userID,
          p_lease_token: leaseToken,
          p_deleted_count: result.deleted,
        });
        if (!["scheduled", "completed"].includes(recorded?.status)) {
          throw new Error("account_deletion_pass_record_failed");
        }
      } catch (error) {
        // Один сбойный человек не мешает остальным: его запись вернётся сама.
        summary.failed += 1;
        const code = safeErrorCode(error);
        deps.logger?.error?.(
          JSON.stringify({ event: "account_files_cleanup_failed", code }),
        );
        await deps.releaseJob({
          p_user_id: userID,
          p_lease_token: leaseToken,
          p_error_code: code,
        }).catch(() => null);
      }
    }
    return json({ ok: summary.failed === 0, ...summary });
  };
}

/**
 * Стирает файлы одного удалённого человека. Список даёт база: она проверяет, что
 * аккаунта нет и что на файл никто не ссылается. Bunny — только после этой проверки.
 */
export async function deleteAccountFiles({ userID, deps }) {
  if (!UUID_PATTERN.test(String(userID || ""))) {
    throw new Error("account_deletion_user_invalid");
  }
  let after = null;
  let deleted = 0;
  let kept = 0;
  for (let page = 0; page < MAXIMUM_PAGES; page += 1) {
    const listed = await deps.listFiles({
      p_user_id: userID,
      p_after: after,
      p_limit: PAGE_LIMIT,
    });
    if (
      listed?.status !== "ok" ||
      !Array.isArray(listed.files) ||
      !Array.isArray(listed.stream_video_ids)
    ) {
      // account_exists, not_queued, invalid_request — ничего не трогаем.
      throw new Error(
        `account_deletion_list_${listed?.status || "unavailable"}`,
      );
    }
    for (const [bucket, names] of groupByBucket(listed.files, userID)) {
      await deps.deletePaths(bucket, names);
      deleted += names.length;
    }
    if (page === 0) {
      for (const id of listed.stream_video_ids) {
        if (!UUID_PATTERN.test(String(id))) {
          throw new Error("account_deletion_video_invalid");
        }
        await deps.deleteStreamVideo(String(id));
      }
      await deps.deleteBunnyUserFiles(userID);
    }
    kept += Number(listed.kept) || 0;
    if (!listed.next) return { deleted, kept };
    if (after !== null && String(listed.next) === after) {
      throw new Error("account_deletion_cursor_stuck");
    }
    after = String(listed.next);
  }
  throw new Error("account_deletion_too_many_files");
}

function groupByBucket(files, userID) {
  const groups = new Map();
  for (const file of files) {
    const bucket = String(file?.bucket || "");
    const name = String(file?.name || "");
    if (
      !/^[a-z0-9-]{1,64}$/.test(bucket) || !name || name.length > 1024 ||
      name.split("/").includes("..")
    ) {
      throw new Error("account_deletion_path_invalid");
    }
    // Второй замок на случай ошибки в SQL: чужая личная папка — стоп.
    const owner = name.match(PERSONAL_PATH)?.[1];
    if (!SHARED_BUCKETS.includes(bucket) && owner && owner !== userID) {
      throw new Error("account_deletion_foreign_path");
    }
    groups.set(bucket, [...(groups.get(bucket) || []), name]);
  }
  return groups;
}

/**
 * Удаляет в Bunny папку <бакет>/<user_id>/ целиком в каждом бакете (404 —
 * уже пусто). Без секретов Bunny — ничего, как до Bunny.
 * @param {{storage: {bunny: Record<string, string> | null}, userID: string, fetchImpl?: typeof fetch}} input
 */
export async function deleteBunnyUserFolders({
  storage,
  userID,
  fetchImpl = fetch,
}) {
  if (!storage?.bunny) return 0;
  const user = String(userID || "").toLowerCase();
  if (!UUID_PATTERN.test(user)) {
    throw new Error("account_deletion_user_invalid");
  }
  for (const bucket of BUNNY_USER_BUCKETS) {
    await deleteBunnyObjects({
      config: storage.bunny,
      bucket,
      paths: [user],
      directories: true,
      fetchImpl,
    });
  }
  return BUNNY_USER_BUCKETS.length;
}

function createLeaseToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function secureEqual(candidate, expected) {
  const left = new TextEncoder().encode(String(candidate || ""));
  const right = new TextEncoder().encode(String(expected || ""));
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] || 0) ^ (right[index] || 0);
  }
  return difference === 0 && right.length >= 32;
}

function safeErrorCode(error) {
  const value = String(error?.message || "worker_failed").toLowerCase();
  return /^[a-z0-9_:-]{1,120}$/.test(value) ? value : "worker_failed";
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}
