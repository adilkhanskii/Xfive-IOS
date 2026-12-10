// Где лежат результаты ИИ-генераций: Supabase Storage (как было) или Bunny Storage.
// Чистый ESM: один и тот же код работает в Deno (Edge Runtime) и в node:test.
// Ключи BUNNY_STORAGE_KEY / BUNNY_STORAGE_TOKEN_KEY не логировать и не отдавать.
//
// Метка «файл в Bunny» — bucket_id строки generated_assets с префиксом "bunny-"
// (bunny-image-generation-results). Двоеточие запрещено CHECK-ом
// generated_assets_bucket_valid (^[a-z0-9][a-z0-9-]{1,62}$), поэтому дефис;
// схема БД не меняется. Путь объекта тот же, в Bunny он лежит как
// <зона>/<бакет Supabase>/<путь>.

export const GENERATION_RESULT_BUCKETS = Object.freeze([
  "image-generation-results",
  "voice-generation-results",
  "video-generation-results",
]);

// Голос и видео по умолчанию не переносим: iOS до 1.1.23 (276)
// (VoiceGenerationService, VideoGenerationResultFileService) принимает ссылки
// только с хоста Supabase. Включаются явно в GENERATION_STORAGE_BUNNY_BUCKETS.
export const DEFAULT_BUNNY_BUCKETS = Object.freeze([
  "image-generation-results",
]);

// Голос и видео: свежий результат первые N дней лежит в Supabase
// (GENERATION_STORAGE_SUPABASE_DAYS, по умолчанию 14) — старые iPhone получают
// привычную ссылку. Старше N дней переносит ночная задача
// migrate-generation-storage. N = 0 — новые сразу в Bunny, как картинки.
export const SUPABASE_FIRST_BUCKETS = Object.freeze([
  "voice-generation-results",
  "video-generation-results",
]);
export const DEFAULT_SUPABASE_DAYS = 14;
const MAX_SUPABASE_DAYS = 365;

export const BUNNY_BUCKET_PREFIX = "bunny-";

// Образцы голосов («Голос спит») — не результаты генераций: строк
// generated_assets и меток bunny- у них нет, читает их только сервер.
// В Bunny лежат как <зона>/voice-samples/<sample_path>. По умолчанию
// выключены: только явное voice-samples в GENERATION_STORAGE_BUNNY_BUCKETS.
export const VOICE_SAMPLE_BUCKET = "voice-samples";
const BUNNY_OBJECT_BUCKETS = Object.freeze([
  ...GENERATION_RESULT_BUCKETS,
  VOICE_SAMPLE_BUCKET,
]);

const SHORT_BUCKET_NAMES = Object.freeze({
  image: "image-generation-results",
  voice: "voice-generation-results",
  video: "video-generation-results",
});
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ZONE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{1,62}$/;
const STORAGE_HOST_PATTERN = /^(?:[a-z0-9-]+\.)?storage\.bunnycdn\.com$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const encoder = new TextEncoder();

/** @param {string} bucket */
export function bunnyAliasFor(bucket) {
  if (!GENERATION_RESULT_BUCKETS.includes(bucket)) {
    throw new Error("generation_bucket_invalid");
  }
  return `${BUNNY_BUCKET_PREFIX}${bucket}`;
}

/** @param {unknown} bucketID */
export function isBunnyAlias(bucketID) {
  const value = String(bucketID || "");
  return value.startsWith(BUNNY_BUCKET_PREFIX) &&
    GENERATION_RESULT_BUCKETS.includes(
      value.slice(BUNNY_BUCKET_PREFIX.length),
    );
}

/** @param {unknown} bucketID */
export function baseBucketOf(bucketID) {
  const value = String(bucketID || "");
  return isBunnyAlias(value) ? value.slice(BUNNY_BUCKET_PREFIX.length) : value;
}

/** @param {unknown} bucketID */
export function isGenerationBucket(bucketID) {
  return GENERATION_RESULT_BUCKETS.includes(baseBucketOf(bucketID));
}

/**
 * Ключ объекта в зоне Bunny: <бакет>/<путь>. Пути генераций — uuid, hex и
 * цифры, поэтому принимаем только безопасные символы: так подписанный путь
 * совпадает с тем, что увидит CDN, без вопросов кодирования.
 * @param {string} bucket
 * @param {string} path
 */
export function bunnyObjectKey(bucket, path) {
  const base = baseBucketOf(bucket);
  if (!BUNNY_OBJECT_BUCKETS.includes(base)) {
    throw new Error("generation_bucket_invalid");
  }
  const value = String(path || "");
  if (
    !value || value.length > 500 || value.includes("..") ||
    !value.split("/").every((segment) => SAFE_SEGMENT.test(segment))
  ) {
    throw new Error("generation_object_path_invalid");
  }
  return `${base}/${value}`;
}

function hostOnly(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

function isHostname(value) {
  return value.length > 3 && value.length <= 253 && value.includes(".") &&
    !/^[0-9.]+$/.test(value) && value.split(".").every((label) =>
      HOST_LABEL.test(label)
    );
}

function secret(value) {
  const text = String(value || "").trim();
  return text && !/\s/.test(text) ? text : "";
}

/**
 * Возвращает null, если не хватает хотя бы одного секрета: тогда код ведёт
 * себя как до Bunny (ни одного лишнего запроса).
 * @param {Record<string, unknown>} env
 */
export function normalizeBunnyStorageConfig(env) {
  const zone = String(env?.BUNNY_STORAGE_ZONE || "").trim();
  const accessKey = secret(env?.BUNNY_STORAGE_KEY);
  const tokenKey = secret(env?.BUNNY_STORAGE_TOKEN_KEY);
  const host = hostOnly(env?.BUNNY_STORAGE_HOST);
  const cdnHost = hostOnly(env?.BUNNY_STORAGE_CDN_HOST);
  if (
    !ZONE_PATTERN.test(zone) || !accessKey || !tokenKey ||
    !STORAGE_HOST_PATTERN.test(host) || !isHostname(cdnHost)
  ) {
    return null;
  }
  return Object.freeze({ zone, accessKey, tokenKey, host, cdnHost });
}

/** @param {string} raw */
function parseScope(raw) {
  const buckets = String(raw || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .map((item) => SHORT_BUCKET_NAMES[item] || item)
    .filter((item) => BUNNY_OBJECT_BUCKETS.includes(item));
  return buckets.length ? [...new Set(buckets)] : [...DEFAULT_BUNNY_BUCKETS];
}

/** @param {string} raw */
function parseSupabaseDays(raw) {
  // Пусто или мусор — 14: ошибка в настройке не должна ломать старые iPhone.
  return /^\d{1,3}$/.test(raw)
    ? Math.min(MAX_SUPABASE_DAYS, Number(raw))
    : DEFAULT_SUPABASE_DAYS;
}

function defaultEnvironment(name) {
  return globalThis.Deno?.env?.get?.(name);
}

/**
 * GENERATION_STORAGE=bunny включает запись в Bunny для бакетов из
 * GENERATION_STORAGE_BUNNY_BUCKETS (по умолчанию только картинки).
 * Чтение строк с меткой bunny- работает всегда, когда заданы секреты Bunny —
 * так откат флага не ломает уже перенесённые файлы.
 * @param {(name: string) => unknown} [getEnv]
 */
export function readGenerationStorage(getEnv = defaultEnvironment) {
  const read = (name) => String(getEnv(name) ?? "").trim();
  const bunny = normalizeBunnyStorageConfig({
    BUNNY_STORAGE_ZONE: read("BUNNY_STORAGE_ZONE"),
    BUNNY_STORAGE_KEY: read("BUNNY_STORAGE_KEY"),
    BUNNY_STORAGE_TOKEN_KEY: read("BUNNY_STORAGE_TOKEN_KEY"),
    BUNNY_STORAGE_HOST: read("BUNNY_STORAGE_HOST"),
    BUNNY_STORAGE_CDN_HOST: read("BUNNY_STORAGE_CDN_HOST"),
  });
  const requested = read("GENERATION_STORAGE").toLowerCase() === "bunny";
  const scope = parseScope(read("GENERATION_STORAGE_BUNNY_BUCKETS"));
  const supabaseDays = parseSupabaseDays(
    read("GENERATION_STORAGE_SUPABASE_DAYS"),
  );
  // N > 0: голос и видео сначала в Supabase, в Bunny их переносит ночная задача.
  const keepsInSupabase = (bucket) =>
    supabaseDays > 0 && SUPABASE_FIRST_BUCKETS.includes(baseBucketOf(bucket));
  return Object.freeze({
    bunny,
    // Флаг включён, а секретов нет: пишем по-старому в Supabase и громко логируем.
    misconfigured: requested && bunny === null,
    supabaseDays,
    /** @param {string} bucket */
    writesToBunny: (bucket) =>
      requested && bunny !== null && scope.includes(bucket) &&
      !keepsInSupabase(bucket),
    // Пока N > 0, iPhone 1.1.22 ещё в ходу: для перенесённого голоса/видео
    // отдаём ссылку на копию в Supabase, пока её не удалили.
    /** @param {string} bucket */
    prefersSupabaseCopy: keepsInSupabase,
    // Файл без метки bunny- может лежать в Bunny только для бакетов из scope:
    // для остальных запасной путь не включаем, ответы как раньше.
    /** @param {string} bucket */
    mayBeInBunny: (bucket) =>
      bunny !== null && scope.includes(baseBucketOf(bucket)),
  });
}

// Таймауты Storage API: зависший Bunny не должен держать запрос генерации.
const UPLOAD_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const API_TIMEOUT_MS = 10_000;

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

/**
 * Токен Bunny CDN (Token Authentication, HMAC-SHA256), как в официальном
 * BunnyCDN.TokenAuthentication: "HS256-" + base64url(HMAC(key, путь + expires
 * + параметры)). IP и страны не используем.
 * @param {{tokenKey: string, path: string, expires: number | string, signingData?: string}} input
 */
export async function bunnyToken({
  tokenKey,
  path,
  expires,
  signingData = "",
}) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(tokenKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${path}${expires}${signingData}`),
  );
  return `HS256-${base64Url(new Uint8Array(digest))}`;
}

/**
 * Временная подписанная ссылка на приватный файл через Pull Zone с Token
 * Authentication. Публичных ссылок нет: без токена CDN отвечает 403.
 * @param {{config: {cdnHost: string, tokenKey: string}, bucket: string, path: string, expiresIn: number, now?: () => number}} input
 */
export async function signBunnyObjectURL({
  config,
  bucket,
  path,
  expiresIn,
  now = () => Date.now(),
}) {
  if (!config?.cdnHost || !config?.tokenKey) {
    throw new Error("generation_bunny_not_configured");
  }
  const urlPath = `/${bunnyObjectKey(bucket, path)}`;
  const ttl = Math.max(60, Math.floor(Number(expiresIn) || 0));
  const expires = Math.floor(now() / 1000) + ttl;
  const token = await bunnyToken({
    tokenKey: config.tokenKey,
    path: urlPath,
    expires,
  });
  return {
    signedURL: `https://${config.cdnHost}${urlPath}?token=${token}` +
      `&expires=${expires}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}

function storageURL(config, key) {
  return `https://${config.host}/${encodeURIComponent(config.zone)}/${key}`;
}

/**
 * PUT в Storage Zone. Заголовок Checksum (SHA256, HEX в верхнем регистре)
 * заставляет Bunny сверить содержимое и отклонить битую загрузку.
 * @param {{config: Record<string, string>, bucket: string, path: string, bytes: Uint8Array, sha256?: string, fetchImpl?: typeof fetch}} input
 */
export async function uploadBunnyObject({
  config,
  bucket,
  path,
  bytes,
  sha256,
  fetchImpl = fetch,
}) {
  const checksum = String(sha256 || "");
  const response = await fetchImpl(
    storageURL(config, bunnyObjectKey(bucket, path)),
    {
      method: "PUT",
      headers: {
        "AccessKey": config.accessKey,
        "Content-Type": "application/octet-stream",
        ...(/^[0-9a-f]{64}$/i.test(checksum)
          ? { "Checksum": checksum.toUpperCase() }
          : {}),
      },
      body: Uint8Array.from(bytes).buffer,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    },
  );
  await response.body?.cancel?.().catch?.(() => undefined);
  if (response.status !== 201 && response.status !== 200) {
    throw new Error(`generation_bunny_upload_failed_${response.status}`);
  }
}

/**
 * Скачивание с сервера (Storage API, AccessKey). Возвращает Response для
 * чтения с ограничением размера на стороне вызывающего.
 * @param {{config: Record<string, string>, bucket: string, path: string, fetchImpl?: typeof fetch}} input
 */
export async function downloadBunnyObject({
  config,
  bucket,
  path,
  fetchImpl = fetch,
}) {
  const response = await fetchImpl(
    storageURL(config, bunnyObjectKey(bucket, path)),
    {
      headers: {
        "AccessKey": config.accessKey,
        "Accept": "*/*",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    },
  );
  if (!response.ok || !response.body) {
    await response.body?.cancel?.().catch?.(() => undefined);
    throw new Error(`generation_bunny_download_failed_${response.status}`);
  }
  return response;
}

/**
 * Удаляет файлы или папки (путь с "/" на конце — папка целиком). 404 — уже нет.
 * @param {{config: Record<string, string>, bucket: string, paths: string[], directories?: boolean, fetchImpl?: typeof fetch}} input
 */
export async function deleteBunnyObjects({
  config,
  bucket,
  paths,
  directories = false,
  fetchImpl = fetch,
}) {
  const unique = [
    ...new Set((Array.isArray(paths) ? paths : []).map(String)),
  ].filter(Boolean);
  for (const path of unique) {
    const key = bunnyObjectKey(bucket, path);
    const response = await fetchImpl(
      storageURL(config, directories ? `${key}/` : key),
      {
        method: "DELETE",
        headers: { "AccessKey": config.accessKey },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      },
    );
    await response.body?.cancel?.().catch?.(() => undefined);
    if (!response.ok && response.status !== 404) {
      throw new Error(`generation_bunny_delete_failed_${response.status}`);
    }
  }
}

/**
 * Размер и SHA256 файла по листингу его папки; null — файла нет.
 * @param {{config: Record<string, string>, bucket: string, path: string, fetchImpl?: typeof fetch}} input
 */
export async function statBunnyObject({
  config,
  bucket,
  path,
  fetchImpl = fetch,
}) {
  const key = bunnyObjectKey(bucket, path);
  const slash = key.lastIndexOf("/");
  const response = await fetchImpl(
    storageURL(config, key.slice(0, slash + 1)),
    {
      headers: {
        "AccessKey": config.accessKey,
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    },
  );
  if (response.status === 404) {
    await response.body?.cancel?.().catch?.(() => undefined);
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch?.(() => undefined);
    throw new Error(`generation_bunny_list_failed_${response.status}`);
  }
  const items = await response.json().catch(() => null);
  const name = key.slice(slash + 1);
  const item = Array.isArray(items)
    ? items.find((entry) => entry?.ObjectName === name && !entry?.IsDirectory)
    : null;
  if (!item) return null;
  const checksum = String(item.Checksum || "").toLowerCase();
  return {
    length: Number(item.Length),
    sha256: /^[0-9a-f]{64}$/.test(checksum) ? checksum : null,
  };
}

/**
 * Переводит строки generated_assets на метку bunny- после того, как триггер
 * завершения создал их с бакетом Supabase. Не атомарно с завершением, поэтому
 * читатели умеют брать файл из Bunny, если в Supabase его нет.
 * @param {{supabaseURL: string, serviceRoleKey: string, userID: string, bucket: string, paths: string[], fetchImpl?: typeof fetch, attempts?: number}} input
 */
export async function promoteAssetsToBunny({
  supabaseURL,
  serviceRoleKey,
  userID,
  bucket,
  paths,
  fetchImpl = fetch,
  attempts = 3,
}) {
  const alias = bunnyAliasFor(bucket);
  const unique = [
    ...new Set((Array.isArray(paths) ? paths : []).map(String)),
  ].filter(Boolean);
  if (!unique.length) return 0;
  unique.forEach((path) => bunnyObjectKey(bucket, path));
  if (!/^[0-9a-f-]{36}$/i.test(String(userID || ""))) {
    throw new Error("generation_asset_owner_invalid");
  }
  const query = new URLSearchParams({
    "select": "id",
    "user_id": `eq.${userID}`,
    "bucket_id": `eq.${bucket}`,
    "object_path": `in.(${unique.map((path) => `"${path}"`).join(",")})`,
  });
  const url = `${String(supabaseURL).replace(/\/+$/, "")}/rest/v1/` +
    `generated_assets?${query}`;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await fetchImpl(url, {
      method: "PATCH",
      headers: {
        "apikey": serviceRoleKey,
        "Authorization": `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
        "Prefer": "return=representation",
        "Cache-Control": "no-store",
      },
      body: JSON.stringify({
        bucket_id: alias,
        updated_at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    }).catch(() => null);
    if (response?.ok) {
      const rows = await response.json().catch(() => []);
      return Array.isArray(rows) ? rows.length : 0;
    }
    await response?.body?.cancel?.().catch?.(() => undefined);
    if (attempt + 1 < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
  throw new Error("generation_asset_promote_failed");
}

/**
 * Supabase отвечает 400/404, когда объекта нет (файл записан в Bunny, а метка
 * ещё не переставлена). Только для бакетов из scope и при настроенном Bunny.
 * @param {number} status
 * @param {unknown} bucket
 * @param {{mayBeInBunny?: (bucket: string) => boolean} | null | undefined} storage
 */
export function shouldFallBackToBunny(status, bucket, storage) {
  return (status === 400 || status === 404) && isGenerationBucket(bucket) &&
    Boolean(storage?.mayBeInBunny?.(String(bucket)));
}
