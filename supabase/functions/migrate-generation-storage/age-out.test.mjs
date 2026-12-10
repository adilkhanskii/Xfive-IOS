// deno-lint-ignore-file require-await
// Этап 2б: голос и видео старше N дней → Bunny, удаление копий в Supabase по
// флагу и ночная задача (pg_cron). Без сети: строки, Storage и Bunny в памяти.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createMigrateGenerationStorageHandler } from "./handler.mjs";

const SERVICE_KEY = `service-role-${"k".repeat(40)}`;
const CRON_SECRET = "c".repeat(40);
const USER = "11111111-1111-4111-8111-111111111111";
const VOICE = "voice-generation-results";
const VIDEO = "video-generation-results";
const SUPABASE = "https://project.supabase.co";
const BUNNY_STORAGE = "https://storage.bunnycdn.com/x5-generations";
const FUNCTION_URL = "https://x.test/functions/v1/migrate-generation-storage";
const NOW = Date.UTC(2026, 11, 11, 21, 30);
const DAY = 24 * 60 * 60 * 1000;
const ENV = Object.freeze({
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password-value",
  BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key-value",
  GENERATION_STORAGE: "bunny",
  GENERATION_STORAGE_BUNNY_BUCKETS: "image,voice,video",
  GENERATION_STORAGE_CRON_SECRET: CRON_SECRET,
});

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// items: [{bucket, ageDays, moved?, bunny?: "same" | "other" | "none"}].
// moved — строка уже с меткой bunny- (копия в Supabase осталась).
function world(items, env = ENV) {
  const assets = [];
  const supabase = new Map();
  const bunny = new Map();
  items.forEach((item, index) => {
    const n = index + 1;
    const path = item.bucket === VOICE
      ? `${USER}/explicit/${String(n).repeat(64)}/1/audio.mp3`
      : `${USER}/${uuid(500 + n)}/result.mp4`;
    const bytes = Uint8Array.from([0x49, 0x44, 0x33, n, n, n]);
    assets.push({
      id: uuid(n),
      user_id: USER,
      bucket_id: item.moved ? `bunny-${item.bucket}` : item.bucket,
      object_path: path,
      source_id: uuid(900 + n),
      created_at: new Date(NOW - item.ageDays * DAY).toISOString(),
    });
    supabase.set(`${item.bucket}/${path}`, bytes);
    const copy = item.bunny ?? (item.moved ? "same" : "none");
    if (copy === "same") bunny.set(`${item.bucket}/${path}`, bytes);
    if (copy === "other") {
      bunny.set(`${item.bucket}/${path}`, Uint8Array.from([9, 9, 9, n, n, n]));
    }
  });
  const calls = [];
  const younger = (row, before) => !before || row.created_at < before;
  const deps = {
    supabaseURL: SUPABASE,
    serviceRoleKey: SERVICE_KEY,
    getEnv: (name) => env[name],
    now: () => NOW,
    listAssets: async ({ buckets, after, limit, before }) =>
      assets
        .filter((row) => buckets.includes(row.bucket_id))
        .filter((row) => !after || row.id > after)
        .filter((row) => younger(row, before))
        .slice(0, limit)
        .map((row) => ({ ...row })),
    countAssets: async ({ buckets, after, before }) =>
      assets
        .filter((row) => buckets.includes(row.bucket_id))
        .filter((row) => !after || row.id > after)
        .filter((row) => younger(row, before)).length,
    // Как RPC generation_storage_supabase_copies: bunny- и копия в Supabase.
    listSupabaseCopies: async ({ buckets, before, after, limit }) =>
      assets
        .filter((row) =>
          buckets.map((b) => `bunny-${b}`).includes(row.bucket_id)
        )
        .filter((row) => !after || row.id > after)
        .filter((row) => younger(row, before))
        .filter((row) =>
          supabase.has(`${row.bucket_id.slice(6)}/${row.object_path}`)
        )
        .slice(0, limit)
        .map((row) => ({
          ...row,
          size: supabase.get(`${row.bucket_id.slice(6)}/${row.object_path}`)
            .byteLength,
        })),
    selectIn: async () => [],
    listFolder: async (bucket, folder) =>
      [...supabase]
        .filter(([key]) => key.startsWith(`${bucket}/${folder}/`))
        .map(([key, bytes]) => ({
          name: key.slice(bucket.length + folder.length + 2),
          size: bytes.byteLength,
        }))
        .filter((file) => !file.name.includes("/")),
    fetchImpl: async (url, init = {}) => {
      const method = init.method || "GET";
      const href = String(url);
      calls.push(`${method} ${href}`);
      const objects = `${SUPABASE}/storage/v1/object/`;
      if (href.startsWith(`${objects}authenticated/`)) {
        const bytes = supabase.get(href.slice(objects.length + 14));
        return bytes ? new Response(bytes) : new Response("", { status: 404 });
      }
      if (method === "DELETE" && href.startsWith(objects)) {
        const bucket = href.slice(objects.length);
        for (const path of JSON.parse(init.body).prefixes) {
          supabase.delete(`${bucket}/${path}`);
        }
        return Response.json([]);
      }
      if (href.startsWith(`${BUNNY_STORAGE}/`)) {
        const key = href.slice(BUNNY_STORAGE.length + 1);
        if (method === "PUT") {
          bunny.set(key, new Uint8Array(init.body));
          return new Response("", { status: 201 });
        }
        if (key.endsWith("/")) {
          return Response.json(
            [...bunny]
              .filter(([path]) =>
                path.startsWith(key) && !path.slice(key.length).includes("/")
              )
              .map(([path, bytes]) => ({
                ObjectName: path.slice(key.length),
                IsDirectory: false,
                Length: bytes.byteLength,
                Checksum: sha(bytes).toUpperCase(),
              })),
          );
        }
        const bytes = bunny.get(key);
        return bytes ? new Response(bytes) : new Response("", { status: 404 });
      }
      if (href.startsWith(`${SUPABASE}/rest/v1/generated_assets?`)) {
        const query = new URL(href).searchParams;
        const paths = query.get("object_path").slice(4, -1).split(",")
          .map((item) => item.replace(/^"|"$/g, ""));
        const changed = assets.filter((row) =>
          `eq.${row.bucket_id}` === query.get("bucket_id") &&
          paths.includes(row.object_path)
        );
        for (const row of changed) {
          row.bucket_id = JSON.parse(init.body).bucket_id;
        }
        return Response.json(changed.map((row) => ({ id: row.id })));
      }
      return new Response("unexpected", { status: 500 });
    },
  };
  return { deps, assets, supabase, bunny, calls };
}

async function call(
  w,
  body,
  headers = { Authorization: `Bearer ${SERVICE_KEY}` },
) {
  const handler = createMigrateGenerationStorageHandler(w.deps);
  const response = await handler(
    new Request(FUNCTION_URL, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const cron = { "X-X5-Reconcile-Secret": CRON_SECRET };
const labels = (w) => w.assets.map((row) => row.bucket_id);

test("voice/video: only rows older than N days move, fresh ones stay in Supabase", async () => {
  const w = world([
    { bucket: VOICE, ageDays: 20 },
    { bucket: VOICE, ageDays: 3 },
    { bucket: VIDEO, ageDays: 30 },
  ]);
  const dry = await call(w, { buckets: [VOICE, VIDEO] });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.candidates, 2);
  assert.deepEqual(w.calls, []);

  const run = await call(w, { buckets: [VOICE, VIDEO], dryRun: false });
  assert.equal(run.status, 200);
  assert.equal(run.body.migrated, 2);
  assert.equal(run.body.remaining, 0);
  assert.deepEqual(labels(w), [`bunny-${VOICE}`, VOICE, `bunny-${VIDEO}`]);
  // Копии в Supabase не трогаем: перенос никогда не удаляет.
  assert.equal(w.supabase.size, 3);
  assert.equal(w.calls.some((line) => line.startsWith("DELETE")), false);

  // N = 0 (все iPhone обновлены) — переносится и свежий.
  const zero = world([{ bucket: VOICE, ageDays: 1 }], {
    ...ENV,
    GENERATION_STORAGE_SUPABASE_DAYS: "0",
  });
  const all = await call(zero, { buckets: [VOICE], dryRun: false });
  assert.equal(all.body.migrated, 1);
  assert.deepEqual(labels(zero), [`bunny-${VOICE}`]);
});

test("voice/video: scope, no mixing with images, known modes only", async () => {
  const imagesOnly = { ...ENV, GENERATION_STORAGE_BUNNY_BUCKETS: "image" };
  const off = world([{ bucket: VOICE, ageDays: 20 }], imagesOnly);
  const outOfScope = await call(off, { buckets: [VOICE], dryRun: false });
  assert.equal(outOfScope.status, 400);
  assert.equal(outOfScope.body.error, "bucket_not_in_scope");

  const w = world([{ bucket: VOICE, ageDays: 20 }]);
  const mixed = await call(w, {
    buckets: ["image-generation-results", VOICE],
  });
  assert.equal(mixed.body.error, "voice_video_alone");
  const mode = await call(w, { buckets: [VOICE], mode: "purge" });
  assert.equal(mode.body.error, "mode_invalid");
  const images = await call(w, {
    buckets: ["image-generation-results"],
    mode: "delete_copies",
  });
  assert.equal(images.body.error, "delete_copies_voice_video_only");
  assert.deepEqual(w.calls, []);
});

test("delete_copies: dry run shows what would be freed, deleting needs the flag", async () => {
  const w = world([
    { bucket: VOICE, ageDays: 20, moved: true },
    { bucket: VIDEO, ageDays: 40, moved: true },
    { bucket: VOICE, ageDays: 2, moved: true },
  ]);
  const dry = await call(w, {
    buckets: [VOICE, VIDEO],
    mode: "delete_copies",
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dryRun, true);
  assert.equal(dry.body.deleteEnabled, false);
  assert.equal(dry.body.candidates, 2);
  assert.equal(dry.body.bytes, 12);
  assert.equal(dry.body.complete, true);

  const refused = await call(w, {
    buckets: [VOICE, VIDEO],
    mode: "delete_copies",
    dryRun: false,
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "delete_copies_disabled");
  assert.deepEqual(w.calls, []);
  assert.equal(w.supabase.size, 3);
});

test("delete_copies: a copy goes only when Bunny holds the same bytes", async () => {
  const w = world([
    { bucket: VOICE, ageDays: 20, moved: true },
    { bucket: VOICE, ageDays: 21, moved: true, bunny: "other" },
    { bucket: VIDEO, ageDays: 22, moved: true, bunny: "none" },
    { bucket: VOICE, ageDays: 1, moved: true },
  ], { ...ENV, GENERATION_STORAGE_DELETE_SUPABASE_COPY: "on" });
  const result = await call(w, {
    buckets: [VOICE, VIDEO],
    mode: "delete_copies",
    dryRun: false,
    concurrency: 1,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.deleted, 1);
  assert.equal(result.body.bytes, 6);
  assert.deepEqual(result.body.attention, [
    {
      bucket: VOICE,
      path: w.assets[1].object_path,
      status: "bunny_sha256_mismatch",
    },
    {
      bucket: VIDEO,
      path: w.assets[2].object_path,
      status: "bunny_copy_missing",
    },
  ]);
  assert.deepEqual(result.body.failed, []);
  assert.equal(result.body.stoppedBy, "end");
  const left = [...w.supabase.keys()];
  assert.equal(left.includes(`${VOICE}/${w.assets[0].object_path}`), false);
  // Несовпадение, нет копии в Bunny и свежий (моложе N дней) — на месте.
  assert.equal(left.length, 3);
  assert.equal(
    w.calls.filter((line) => line.startsWith("DELETE")).length,
    1,
  );
});

test("cron: own secret only, body ignored, voice then video, copies kept", async () => {
  const w = world([
    { bucket: VOICE, ageDays: 20 },
    { bucket: VIDEO, ageDays: 30 },
    { bucket: VIDEO, ageDays: 5 },
  ]);
  for (const headers of [{}, { "X-X5-Reconcile-Secret": "wrong" }]) {
    const denied = await call(w, {}, headers);
    assert.equal(denied.status, 401);
  }
  // Короткий секрет в окружении — тоже отказ.
  const weak = world([{ bucket: VOICE, ageDays: 20 }], {
    ...ENV,
    GENERATION_STORAGE_CRON_SECRET: "short",
  });
  const weakResult = await call(weak, {}, { "X-X5-Reconcile-Secret": "short" });
  assert.equal(weakResult.status, 401);
  assert.deepEqual(w.calls, []);

  const result = await call(w, { dryRun: true, buckets: ["avatars"] }, cron);
  assert.equal(result.status, 200);
  assert.equal(result.body.cron, true);
  assert.equal(result.body.supabaseDays, 14);
  assert.equal(result.body.deleteSupabaseCopy, false);
  assert.deepEqual(
    result.body.passes.map((pass) => [
      pass.bucket,
      pass.move.migrated,
      pass.deleteCopies,
    ]),
    [[VOICE, 1, null], [VIDEO, 1, null]],
  );
  assert.deepEqual(labels(w), [`bunny-${VOICE}`, `bunny-${VIDEO}`, VIDEO]);
  assert.equal(w.supabase.size, 3);
});

test("cron with the delete flag: move, then verified deletion of old copies", async () => {
  const w = world([
    { bucket: VOICE, ageDays: 20 },
    { bucket: VOICE, ageDays: 30, moved: true },
    { bucket: VOICE, ageDays: 2 },
  ], { ...ENV, GENERATION_STORAGE_DELETE_SUPABASE_COPY: "1" });
  const result = await call(w, {}, cron);
  assert.equal(result.status, 200);
  const [voice, video] = result.body.passes;
  assert.equal(voice.move.migrated, 1);
  assert.equal(voice.deleteCopies.deleted, 2);
  assert.equal(video.move.migrated, 0);
  assert.equal(video.deleteCopies.deleted, 0);
  // Остался только свежий файл (моложе 14 дней) — он ещё нужен iPhone 1.1.22.
  assert.deepEqual([...w.supabase.keys()], [
    `${VOICE}/${w.assets[2].object_path}`,
  ]);
  assert.equal(w.bunny.size, 2);
});

test("cron with nothing in scope does nothing", async () => {
  const w = world([{ bucket: VOICE, ageDays: 20 }], {
    ...ENV,
    GENERATION_STORAGE_BUNNY_BUCKETS: "image,voice-samples",
  });
  const result = await call(w, {}, cron);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.passes, []);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(labels(w), [VOICE]);
});
