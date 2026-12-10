// Один шаг переноса объекта Supabase → Bunny. Общий для CLI
// (supabase/scripts/migrate-generation-storage-to-bunny.mjs) и Edge Function
// migrate-generation-storage, поэтому лежит в _shared и без node:crypto —
// один код в Deno и в node. DELETE здесь нет и быть не должно: копию в
// Supabase удаляет только migrate-generation-storage по отдельному флагу
// GENERATION_STORAGE_DELETE_SUPABASE_COPY («да» владельца).

import {
  downloadBunnyObject,
  isGenerationBucket,
  promoteAssetsToBunny,
  statBunnyObject,
  uploadBunnyObject,
} from "./generation-storage.mjs";

/** @param {Uint8Array} bytes */
export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * move — есть строка галереи с бакетом Supabase (копируем и переключаем);
 * already — строка уже с меткой bunny-; trend — видео по шаблону с сайта
 * (generate-trend-video подписывает только Supabase, не трогаем);
 * orphan — объект без строки в БД (никто не читает, по умолчанию не копируем);
 * not_in_supabase — строка галереи есть, файла в Supabase нет: либо файл уже
 * записан в Bunny, а метку не поставили, либо он потерян. Проверяем по Bunny.
 * @param {{asset_id?: string | null, has_alias_row?: boolean, is_trend?: boolean, in_supabase?: boolean}} row
 */
export function classifyObject(row) {
  if (row.in_supabase === false) return "not_in_supabase";
  if (row.has_alias_row && !row.asset_id) return "already";
  if (row.is_trend) return "trend";
  if (!row.asset_id) return "orphan";
  return "move";
}

export async function sha256InBunny({ bunny, row, stat, fetchImpl }) {
  if (stat.sha256) return stat.sha256;
  const response = await downloadBunnyObject({
    config: bunny,
    bucket: row.bucket,
    path: row.path,
    fetchImpl,
  });
  return await sha256Hex(new Uint8Array(await response.arrayBuffer()));
}

// Строка без файла в Supabase: переключаем, только если в Bunny лежит
// именно тот файл (sha256 из манифеста), иначе честно сообщаем «нет нигде».
async function reconcileFromBunny({
  row,
  supabaseURL,
  serviceKey,
  bunny,
  fetchImpl,
}) {
  const stat = await statBunnyObject({
    config: bunny,
    bucket: row.bucket,
    path: row.path,
    fetchImpl,
  });
  if (!stat || !(stat.length > 0)) return { status: "missing_everywhere" };
  if (row.sha256) {
    const actual = await sha256InBunny({ bunny, row, stat, fetchImpl });
    if (actual !== row.sha256) return { status: "bunny_sha256_mismatch" };
  }
  // Образец голоса записан сразу в Bunny (флаг включён): переключать нечего,
  // строки галереи у него нет.
  if (!isGenerationBucket(row.bucket)) return { status: "already_in_bunny" };
  const switched = await promoteAssetsToBunny({
    supabaseURL,
    serviceRoleKey: serviceKey,
    userID: String(row.user_id || ""),
    bucket: row.bucket,
    paths: [row.path],
    fetchImpl,
  });
  return { status: "reconciled", switched };
}

export async function downloadSupabaseObject({
  supabaseURL,
  serviceKey,
  row,
  fetchImpl,
}) {
  const encoded = row.path.split("/").map(encodeURIComponent).join("/");
  const response = await fetchImpl(
    `${supabaseURL}/storage/v1/object/authenticated/${row.bucket}/${encoded}`,
    {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      redirect: "manual",
    },
  );
  if (!response.ok) {
    throw new Error(`supabase_download_failed_${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Скачать → сверить размер и sha256 (из манифеста, если есть) → залить в
 * Bunny, если там нет такой же копии → сверить копию → переключить строку.
 * @param {{row: {bucket: string, path: string, size: number | string, sha256?: string | null, asset_id?: string | null, user_id?: string | null, has_alias_row?: boolean, is_trend?: boolean}, supabaseURL: string, serviceKey: string, bunny: Record<string, string>, fetchImpl?: typeof fetch}} input
 */
export async function migrateObject({
  row,
  supabaseURL,
  serviceKey,
  bunny,
  fetchImpl = fetch,
}) {
  const kind = classifyObject(row);
  if (kind === "already") return { status: "already_switched" };
  if (kind === "not_in_supabase") {
    return await reconcileFromBunny({
      row,
      supabaseURL,
      serviceKey,
      bunny,
      fetchImpl,
    });
  }
  const bytes = await downloadSupabaseObject({
    supabaseURL,
    serviceKey,
    row,
    fetchImpl,
  });
  const sha256 = await sha256Hex(bytes);
  if (bytes.byteLength !== Number(row.size)) {
    throw new Error(`size_mismatch_supabase_${bytes.byteLength}_${row.size}`);
  }
  if (row.sha256 && row.sha256 !== sha256) {
    throw new Error("sha256_mismatch_with_db_manifest");
  }
  const target = { config: bunny, bucket: row.bucket, path: row.path };
  const before = await statBunnyObject({ ...target, fetchImpl });
  // Готовую копию берём, только если совпал sha256. Нет хэша в листинге —
  // перезаливаем: PUT с Checksum Bunny сам сверяет содержимое.
  const sameInBunny = Boolean(
    before && before.length === bytes.byteLength && before.sha256 === sha256,
  );
  if (!sameInBunny) {
    await uploadBunnyObject({ ...target, bytes, sha256, fetchImpl });
  }
  const after = await statBunnyObject({ ...target, fetchImpl });
  if (!after || after.length !== bytes.byteLength) {
    throw new Error("bunny_size_check_failed");
  }
  if (after.sha256 && after.sha256 !== sha256) {
    throw new Error("bunny_sha256_check_failed");
  }
  // Указатель переключаем только после проверенной копии в Bunny. У образцов
  // голоса указателя нет: читатель сам берёт Bunny, а нет там — Supabase.
  const switched = row.asset_id && isGenerationBucket(row.bucket)
    ? await promoteAssetsToBunny({
      supabaseURL,
      serviceRoleKey: serviceKey,
      userID: String(row.user_id || ""),
      bucket: row.bucket,
      paths: [row.path],
      fetchImpl,
    })
    : 0;
  return {
    status: sameInBunny ? "verified_existing" : "copied",
    sha256,
    switched,
  };
}
