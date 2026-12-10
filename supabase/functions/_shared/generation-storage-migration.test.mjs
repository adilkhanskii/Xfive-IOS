// deno-lint-ignore-file require-await
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  classifyObject,
  migrateObject,
} from "./generation-storage-migration.mjs";
import { normalizeBunnyStorageConfig } from "./generation-storage.mjs";

const userID = "11111111-1111-4111-8111-111111111111";
const path = `${userID}/explicit/${"c".repeat(64)}/1/0.png`;
const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const bunny = normalizeBunnyStorageConfig({
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password",
  BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key",
});
const row = {
  bucket: "image-generation-results",
  path,
  size: bytes.byteLength,
  sha256,
  asset_id: "asset-1",
  user_id: userID,
  has_alias_row: false,
  is_trend: false,
};

// Имитация: Supabase отдаёт файл, Bunny хранит то, что ему залили.
// withChecksum=false — листинг Bunny без хэша (тогда сверяем иначе).
function fakeWorld({
  bunnyHas = null,
  supabaseBytes = bytes,
  withChecksum = true,
  objectName = "0.png",
} = {}) {
  const calls = [];
  let stored = bunnyHas;
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || "GET";
    const target = String(url);
    const listing = target.endsWith("/");
    calls.push(`${method} ${new URL(target).hostname}${listing ? " list" : ""}`);
    if (target.includes("/storage/v1/object/authenticated/")) {
      return new Response(supabaseBytes);
    }
    if (target.includes("storage.bunnycdn.com") && method === "PUT") {
      stored = new Uint8Array(options.body);
      return new Response("", { status: 201 });
    }
    if (target.includes("storage.bunnycdn.com") && method === "GET") {
      if (!stored) return new Response("", { status: 404 });
      if (!listing) return new Response(stored);
      const digest = createHash("sha256").update(stored).digest("hex");
      return Response.json([{
        ObjectName: objectName,
        IsDirectory: false,
        Length: stored.byteLength,
        Checksum: withChecksum ? digest.toUpperCase() : null,
      }]);
    }
    if (target.includes("/rest/v1/generated_assets") && method === "PATCH") {
      return Response.json([{ id: "asset-1" }]);
    }
    return new Response("unexpected", { status: 500 });
  };
  return { calls, fetchImpl };
}

const context = {
  supabaseURL: "https://project.supabase.co",
  serviceKey: "service-secret",
  bunny,
};

test("copies, verifies in Bunny, then switches the gallery row", async () => {
  const world = fakeWorld();
  const outcome = await migrateObject({ ...context, row, ...world });
  assert.deepEqual(outcome, { status: "copied", sha256, switched: 1 });
  assert.deepEqual(world.calls, [
    "GET project.supabase.co",
    "GET storage.bunnycdn.com list",
    "PUT storage.bunnycdn.com",
    "GET storage.bunnycdn.com list",
    "PATCH project.supabase.co",
  ]);
});

test("a copy in Bunny without a listed checksum is not trusted: re-upload with Checksum", async () => {
  const world = fakeWorld({ bunnyHas: bytes, withChecksum: false });
  const outcome = await migrateObject({ ...context, row, ...world });
  assert.equal(outcome.status, "copied");
  assert.equal(world.calls.includes("PUT storage.bunnycdn.com"), true);
});

test("a row without a Supabase file is switched only if Bunny has the same file", async () => {
  const missingRow = { ...row, in_supabase: false, size: 0 };

  const same = fakeWorld({ bunnyHas: bytes });
  assert.deepEqual(
    await migrateObject({ ...context, row: missingRow, ...same }),
    { status: "reconciled", switched: 1 },
  );
  assert.deepEqual(same.calls, [
    "GET storage.bunnycdn.com list",
    "PATCH project.supabase.co",
  ]);

  // Нет хэша в листинге — скачиваем из Bunny и считаем сами.
  const noChecksum = fakeWorld({ bunnyHas: bytes, withChecksum: false });
  assert.equal(
    (await migrateObject({ ...context, row: missingRow, ...noChecksum }))
      .status,
    "reconciled",
  );
  assert.deepEqual(noChecksum.calls, [
    "GET storage.bunnycdn.com list",
    "GET storage.bunnycdn.com",
    "PATCH project.supabase.co",
  ]);

  const other = fakeWorld({ bunnyHas: Uint8Array.from([7, 7]) });
  assert.deepEqual(
    await migrateObject({ ...context, row: missingRow, ...other }),
    { status: "bunny_sha256_mismatch" },
  );
  assert.equal(other.calls.some((call) => call.startsWith("PATCH")), false);

  const nowhere = fakeWorld();
  assert.deepEqual(
    await migrateObject({ ...context, row: missingRow, ...nowhere }),
    { status: "missing_everywhere" },
  );
  assert.deepEqual(nowhere.calls, ["GET storage.bunnycdn.com list"]);
});

test("a re-run reuses the verified copy and never deletes anything", async () => {
  const world = fakeWorld({ bunnyHas: bytes });
  const outcome = await migrateObject({ ...context, row, ...world });
  assert.equal(outcome.status, "verified_existing");
  assert.equal(world.calls.some((call) => call.startsWith("PUT")), false);
  assert.equal(world.calls.some((call) => call.startsWith("DELETE")), false);
});

test("a manifest hash mismatch stops before any Bunny write or DB switch", async () => {
  const world = fakeWorld({
    supabaseBytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]),
  });
  await assert.rejects(
    migrateObject({ ...context, row, ...world }),
    /sha256_mismatch_with_db_manifest/,
  );
  assert.deepEqual(world.calls, ["GET project.supabase.co"]);
});

test("a different file already in Bunny is overwritten from the verified source", async () => {
  const world = fakeWorld({ bunnyHas: Uint8Array.from([1, 2]) });
  const outcome = await migrateObject({ ...context, row, ...world });
  assert.equal(outcome.status, "copied");
  assert.equal(outcome.switched, 1);
});

test("classification keeps trend videos and orphans out of the default run", () => {
  assert.equal(classifyObject(row), "move");
  assert.equal(
    classifyObject({ ...row, asset_id: null, has_alias_row: true }),
    "already",
  );
  assert.equal(classifyObject({ ...row, is_trend: true }), "trend");
  assert.equal(classifyObject({ ...row, asset_id: null }), "orphan");
  assert.equal(
    classifyObject({ ...row, in_supabase: false }),
    "not_in_supabase",
  );
});

test("voice sample: copied and verified, no gallery row to switch", async () => {
  // Образец голоса: asset_id — id строки user_voices, строки галереи нет.
  const voiceRow = {
    ...row,
    bucket: "voice-samples",
    path: `${userID}/VoiceAAAA1.mp3`,
    sha256: null,
  };
  const world = fakeWorld({ objectName: "VoiceAAAA1.mp3" });
  const outcome = await migrateObject({ ...context, row: voiceRow, ...world });
  assert.deepEqual(outcome, { status: "copied", sha256, switched: 0 });
  assert.equal(world.calls.some((call) => call.startsWith("PATCH")), false);
  assert.equal(world.calls.some((call) => call.startsWith("DELETE")), false);

  // Записан сразу в Bunny (флаг включён): в Supabase нет — пропускаем.
  const missing = { ...voiceRow, in_supabase: false, size: 0 };
  const inBunny = fakeWorld({ bunnyHas: bytes, objectName: "VoiceAAAA1.mp3" });
  assert.deepEqual(
    await migrateObject({ ...context, row: missing, ...inBunny }),
    { status: "already_in_bunny" },
  );
  assert.deepEqual(inBunny.calls, ["GET storage.bunnycdn.com list"]);
});
