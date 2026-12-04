// Один шаг переноса объекта Supabase → Bunny (для migrate-generation-storage-to-bunny.mjs).
// Вынесено отдельно, чтобы проверить тестами без прода. DELETE здесь нет и
// быть не должно: копию в Supabase удаляют отдельно, по «да» владельца.

import { createHash } from "node:crypto";

import {
  promoteAssetsToBunny,
  statBunnyObject,
  uploadBunnyObject,
} from "../functions/_shared/generation-storage.mjs";

/**
 * move — есть строка галереи с бакетом Supabase (копируем и переключаем);
 * already — строка уже с меткой bunny-; trend — видео по шаблону с сайта
 * (generate-trend-video подписывает только Supabase, не трогаем);
 * orphan — объект без строки в БД (никто не читает, по умолчанию не копируем).
 * @param {{asset_id?: string | null, has_alias_row?: boolean, is_trend?: boolean}} row
 */
export function classifyObject(row) {
  if (row.has_alias_row && !row.asset_id) return "already";
  if (row.is_trend) return "trend";
  if (!row.asset_id) return "orphan";
  return "move";
}

async function downloadSupabaseObject({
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
  if (classifyObject(row) === "already") return { status: "already_switched" };
  const bytes = await downloadSupabaseObject({
    supabaseURL,
    serviceKey,
    row,
    fetchImpl,
  });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== Number(row.size)) {
    throw new Error(`size_mismatch_supabase_${bytes.byteLength}_${row.size}`);
  }
  if (row.sha256 && row.sha256 !== sha256) {
    throw new Error("sha256_mismatch_with_db_manifest");
  }
  const target = { config: bunny, bucket: row.bucket, path: row.path };
  const before = await statBunnyObject({ ...target, fetchImpl });
  const sameInBunny = Boolean(
    before && before.length === bytes.byteLength &&
      (!before.sha256 || before.sha256 === sha256),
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
  // Указатель переключаем только после проверенной копии в Bunny.
  const switched = row.asset_id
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
