// deno-lint-ignore-file require-await
// Без сети: generated_assets, Storage, Bunny и PATCH строк — в памяти.
// Проверяем доступ, dryRun без записи, limit, таймер и продолжение с места.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createMigrateGenerationStorageHandler } from "./handler.mjs";

const SERVICE_KEY = `service-role-${"k".repeat(40)}`;
const BUCKET = "image-generation-results";
const ALIAS = `bunny-${BUCKET}`;
const USER = "11111111-1111-4111-8111-111111111111";
const SUPABASE = "https://project.supabase.co";
const SUPABASE_OBJECTS = `${SUPABASE}/storage/v1/object/authenticated`;
const BUNNY_STORAGE = "https://storage.bunnycdn.com/x5-generations";
const FUNCTION_URL = "https://x.test/functions/v1/migrate-generation-storage";
const BUNNY_ENV = Object.freeze({
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password-value",
  BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key-value",
});

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// count картинок; lost — номера без файла в Supabase; failPut — номера, на
// которых Bunny отвечает 500; putCost — сколько «мс» уходит на одну загрузку.
function world(options = {}) {
  const {
    count = 3,
    lost = [],
    failPut = [],
    putCost = 0,
    env = BUNNY_ENV,
  } = options;
  const clock = { now: 0 };
  const assets = [];
  const supabaseFiles = new Map();
  const bunnyFiles = new Map();
  const manifests = new Map();
  for (let n = 1; n <= count; n += 1) {
    const digest = String(n).repeat(64);
    const path = `${USER}/explicit/${digest}/1/0.png`;
    const bytes = Uint8Array.from([0x89, 0x50, n, n, n, n]);
    const requestID = uuid(1000 + n);
    assets.push({
      id: uuid(n),
      user_id: USER,
      bucket_id: BUCKET,
      object_path: path,
      source_id: requestID,
    });
    if (!lost.includes(n)) supabaseFiles.set(path, bytes);
    manifests.set(requestID, {
      id: requestID,
      result_manifest: { objects: [{ path, sha256: sha(bytes) }] },
    });
  }
  const failing = new Set(failPut.map((n) => assets[n - 1].object_path));
  const calls = [];
  const deps = {
    supabaseURL: SUPABASE,
    serviceRoleKey: SERVICE_KEY,
    getEnv: (name) => env[name],
    now: () => clock.now,
    calls: { listAssets: 0 },
    listAssets: async ({ buckets, after, limit }) => {
      deps.calls.listAssets += 1;
      return assets
        .filter((row) => buckets.includes(row.bucket_id))
        .filter((row) => !after || row.id > after)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },
    countAssets: async ({ buckets, after }) => {
      const left = assets
        .filter((row) => buckets.includes(row.bucket_id))
        .filter((row) => !after || row.id > after);
      return left.length;
    },
    selectIn: async (table, _columns, _column, values) => {
      if (table !== "image_generation_requests") return [];
      return values.map((id) => manifests.get(id)).filter(Boolean);
    },
    listFolder: async (_bucket, folder) => {
      const files = [];
      for (const [path, bytes] of supabaseFiles) {
        const name = path.slice(folder.length + 1);
        if (!path.startsWith(`${folder}/`) || name.includes("/")) continue;
        files.push({ name, size: bytes.byteLength });
      }
      return files;
    },
    fetchImpl: async (url, init = {}) => {
      const method = init.method || "GET";
      const href = String(url);
      calls.push(`${method} ${href}`);
      if (method === "DELETE") return new Response("", { status: 500 });
      const supabasePrefix = `${SUPABASE_OBJECTS}/${BUCKET}/`;
      if (href.startsWith(supabasePrefix)) {
        const bytes = supabaseFiles.get(href.slice(supabasePrefix.length));
        return bytes ? new Response(bytes) : new Response("", { status: 404 });
      }
      const bunnyPrefix = `${BUNNY_STORAGE}/${BUCKET}/`;
      if (href.startsWith(bunnyPrefix)) {
        const key = href.slice(bunnyPrefix.length);
        if (method === "PUT") {
          clock.now += putCost;
          if (failing.has(key)) return new Response("", { status: 500 });
          bunnyFiles.set(key, new Uint8Array(init.body));
          return new Response("", { status: 201 });
        }
        if (key.endsWith("/")) {
          const listing = [...bunnyFiles.entries()]
            .filter(([path]) => path.startsWith(key))
            .map(([path, bytes]) => ({
              ObjectName: path.slice(key.length),
              IsDirectory: false,
              Length: bytes.byteLength,
              Checksum: sha(bytes).toUpperCase(),
            }));
          return Response.json(listing);
        }
        const bytes = bunnyFiles.get(key);
        return bytes ? new Response(bytes) : new Response("", { status: 404 });
      }
      if (href.startsWith(`${SUPABASE}/rest/v1/generated_assets?`)) {
        const query = new URL(href).searchParams;
        // object_path=in.("a","b") → ["a", "b"]
        const list = query.get("object_path").slice(4, -1).split(",");
        const paths = list.map((item) => item.replace(/^"|"$/g, ""));
        const changed = assets.filter((row) =>
          `eq.${row.user_id}` === query.get("user_id") &&
          `eq.${row.bucket_id}` === query.get("bucket_id") &&
          paths.includes(row.object_path)
        );
        const patch = JSON.parse(init.body);
        for (const row of changed) row.bucket_id = patch.bucket_id;
        return Response.json(changed.map((row) => ({ id: row.id })));
      }
      return new Response("unexpected", { status: 500 });
    },
  };
  return { deps, assets, calls, clock, bunnyFiles };
}

function post(body, key = SERVICE_KEY) {
  return new Request(FUNCTION_URL, {
    method: "POST",
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function call(w, body, key) {
  const handler = createMigrateGenerationStorageHandler(w.deps);
  const response = await handler(post(body, key));
  return { status: response.status, body: await response.json() };
}

test("without the service_role key: 401 and nothing is read", async () => {
  for (const key of ["", "wrong-key", `${SERVICE_KEY}x`, "anon-public-key"]) {
    const w = world();
    const result = await call(w, { dryRun: false }, key);
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: "unauthorized" });
    assert.equal(w.deps.calls.listAssets, 0);
    assert.deepEqual(w.calls, []);
  }
  const w = world();
  const handler = createMigrateGenerationStorageHandler(w.deps);
  const headers = { Authorization: `Bearer ${SERVICE_KEY}` };
  const response = await handler(new Request(FUNCTION_URL, { headers }));
  assert.equal(response.status, 405);
});

test("without Bunny secrets: 412 with names only, no values", async () => {
  const w = world({
    env: { BUNNY_STORAGE_KEY: "only-this-secret-value-is-set" },
  });
  const handler = createMigrateGenerationStorageHandler(w.deps);
  const response = await handler(post({ dryRun: true }));
  const text = await response.text();
  assert.equal(response.status, 412);
  const body = JSON.parse(text);
  assert.equal(body.error, "bunny_not_configured");
  assert.deepEqual(body.missing, [
    "BUNNY_STORAGE_ZONE",
    "BUNNY_STORAGE_HOST",
    "BUNNY_STORAGE_CDN_HOST",
    "BUNNY_STORAGE_TOKEN_KEY",
  ]);
  assert.equal(text.includes("only-this-secret-value-is-set"), false);
  assert.equal(w.deps.calls.listAssets, 0);
});

test("dry run is the default and only counts: no writes anywhere", async () => {
  const w = world({ count: 3, lost: [2] });
  for (const body of [undefined, {}, { dryRun: true, limit: 1 }]) {
    const result = await call(w, body);
    assert.equal(result.status, 200);
    assert.equal(result.body.dryRun, true);
    assert.equal(result.body.candidates, 2);
    assert.equal(result.body.bytes, 12);
    assert.equal(result.body.notInSupabase, 1);
    assert.equal(result.body.complete, true);
  }
  // Ни одного запроса к Storage/Bunny/REST: ни чтения файлов, ни записи.
  assert.deepEqual(w.calls, []);
  assert.equal(w.assets.every((row) => row.bucket_id === BUCKET), true);
});

test("limit: copies only that many, reports remaining and the cursor", async () => {
  const w = world({ count: 5 });
  const result = await call(w, { dryRun: false, limit: 2, concurrency: 1 });
  assert.equal(result.status, 200);
  assert.equal(result.body.migrated, 2);
  assert.deepEqual(result.body.statuses, { copied: 2 });
  assert.equal(result.body.remaining, 3);
  assert.equal(result.body.next, uuid(2));
  assert.equal(result.body.stoppedBy, "limit");
  assert.deepEqual(
    w.assets.map((row) => row.bucket_id),
    [ALIAS, ALIAS, BUCKET, BUCKET, BUCKET],
  );
  assert.equal(w.bunnyFiles.size, 2);
  assert.equal(w.calls.some((line) => line.startsWith("DELETE")), false);
});

test("limit and concurrency are capped at 200 and 6", async () => {
  const w = world({ count: 1 });
  const result = await call(w, { dryRun: false, limit: 5000, concurrency: 50 });
  assert.equal(result.body.limit, 200);
  assert.equal(result.body.concurrency, 6);
  const defaults = await call(world({ count: 1 }), { dryRun: false });
  assert.equal(defaults.body.limit, 20);
  assert.equal(defaults.body.concurrency, 3);
});

test("timer: stops taking new objects after ~100 s, the next call resumes", async () => {
  // Каждая загрузка «занимает» 60 с: после второй бюджет 100 с исчерпан.
  const w = world({ count: 4, putCost: 60_000 });
  const first = await call(w, { dryRun: false, limit: 20, concurrency: 1 });
  assert.equal(first.body.migrated, 2);
  assert.equal(first.body.stoppedBy, "time");
  assert.equal(first.body.next, uuid(2));
  assert.equal(first.body.remaining, 2);

  w.calls.length = 0;
  w.clock.now = 0;
  const second = await call(w, { dryRun: false, limit: 20, concurrency: 1 });
  assert.equal(second.body.migrated, 2);
  assert.equal(second.body.stoppedBy, "end");
  assert.equal(second.body.remaining, 0);
  assert.equal(w.assets.every((row) => row.bucket_id === ALIAS), true);
});

test("a repeat call never takes rows that were already switched", async () => {
  const w = world({ count: 3 });
  await call(w, { dryRun: false, limit: 1 });
  const moved = w.assets[0].object_path;

  w.calls.length = 0;
  const again = await call(w, { dryRun: false, limit: 20 });
  assert.equal(again.body.migrated, 2);
  assert.equal(again.body.remaining, 0);
  assert.equal(w.calls.some((line) => line.includes(moved)), false);

  w.calls.length = 0;
  const done = await call(w, { dryRun: false });
  assert.equal(done.body.migrated, 0);
  assert.equal(done.body.remaining, 0);
  assert.deepEqual(w.calls, []);
  const dry = await call(w, {});
  assert.equal(dry.body.candidates, 0);
});

test("failures and rows without a Supabase file do not stop the batch", async () => {
  const w = world({ count: 4, lost: [1], failPut: [3] });
  const result = await call(w, { dryRun: false, limit: 20, concurrency: 1 });
  assert.equal(result.body.migrated, 2);
  assert.equal(result.body.skipped, 1);
  // Строка без файла нигде — не ошибка, а «посмотреть руками».
  const lost = {
    bucket: BUCKET,
    path: w.assets[0].object_path,
    status: "missing_everywhere",
  };
  assert.deepEqual(result.body.attention, [lost]);
  const failed = {
    bucket: BUCKET,
    path: w.assets[2].object_path,
    error: "generation_bunny_upload_failed_500",
  };
  assert.deepEqual(result.body.failed, [failed]);
  assert.equal(result.body.remaining, 0);
  assert.deepEqual(
    w.assets.map((row) => row.bucket_id),
    [BUCKET, ALIAS, BUCKET, ALIAS],
  );
  assert.equal(w.calls.some((line) => line.startsWith("DELETE")), false);
});

test("voice and video stay out unless they are in the Bunny scope", async () => {
  const voice = { buckets: ["voice-generation-results"] };
  const result = await call(world(), voice);
  assert.equal(result.status, 400);
  assert.equal(result.body.error, "bucket_not_in_scope");
  const unknown = await call(world(), { buckets: ["avatars"] });
  assert.equal(unknown.body.error, "buckets_invalid");
  const badCursor = await call(world(), { after: "../x" });
  assert.equal(badCursor.body.error, "after_invalid");
});

test("no SELECT on the request table (prod 05.12): copy goes on without the manifest", async () => {
  const w = world({ count: 2 });
  w.deps.selectIn = async (table) => {
    if (table === "image_generation_requests") {
      throw new Error("image_generation_requests_select_failed");
    }
    return [];
  };
  const result = await call(w, { dryRun: false, limit: 2, concurrency: 1 });
  assert.equal(result.status, 200);
  assert.equal(result.body.migrated, 2);
  assert.deepEqual(w.assets.map((row) => row.bucket_id), [ALIAS, ALIAS]);
  assert.equal(w.bunnyFiles.size, 2);
});

// Образцы голосов: строки user_voices, файлы voice-samples/<user>/<id>.mp3.
// sampleOnlyInBunny — номера, записанные сразу в Bunny (в Supabase их нет).
function voiceWorld({ count = 3, sampleOnlyInBunny = [], env } = {}) {
  const SAMPLES = "voice-samples";
  const voices = [];
  const supabaseFiles = new Map();
  const bunnyFiles = new Map();
  for (let n = 1; n <= count; n += 1) {
    const path = `${USER}/VoiceSample${n}.mp3`;
    const bytes = Uint8Array.from([0x49, 0x44, 0x33, n, n]);
    voices.push({ id: uuid(n), user_id: USER, sample_path: path });
    if (sampleOnlyInBunny.includes(n)) bunnyFiles.set(path, bytes);
    else supabaseFiles.set(path, bytes);
  }
  const calls = [];
  const after = (rows, cursor) =>
    rows.filter((row) => !cursor || row.id > cursor);
  const deps = {
    supabaseURL: SUPABASE,
    serviceRoleKey: SERVICE_KEY,
    getEnv: (name) =>
      (env ?? {
        ...BUNNY_ENV,
        GENERATION_STORAGE: "bunny",
        GENERATION_STORAGE_BUNNY_BUCKETS:
          "image-generation-results,voice-samples",
      })[name],
    now: () => 0,
    calls: { listAssets: 0 },
    listAssets: async () => {
      deps.calls.listAssets += 1;
      return [];
    },
    countAssets: async () => 0,
    listVoiceSamples: async ({ after: cursor, limit }) =>
      after(voices, cursor).slice(0, limit).map((row) => ({ ...row })),
    countVoiceSamples: async ({ after: cursor }) =>
      after(voices, cursor).length,
    selectIn: async () => {
      throw new Error("no manifest table for voice samples");
    },
    listFolder: async (bucket, folder) => {
      assert.equal(bucket, SAMPLES);
      return [...supabaseFiles]
        .filter(([path]) => path.startsWith(`${folder}/`))
        .map(([path, bytes]) => ({
          name: path.slice(folder.length + 1),
          size: bytes.byteLength,
        }));
    },
    fetchImpl: async (url, init = {}) => {
      const method = init.method || "GET";
      const href = String(url);
      calls.push(`${method} ${href}`);
      const supabasePrefix = `${SUPABASE_OBJECTS}/${SAMPLES}/`;
      if (href.startsWith(supabasePrefix)) {
        const bytes = supabaseFiles.get(href.slice(supabasePrefix.length));
        return bytes ? new Response(bytes) : new Response("", { status: 404 });
      }
      const bunnyPrefix = `${BUNNY_STORAGE}/${SAMPLES}/`;
      if (href.startsWith(bunnyPrefix)) {
        const key = href.slice(bunnyPrefix.length);
        if (method === "PUT") {
          bunnyFiles.set(key, new Uint8Array(init.body));
          return new Response("", { status: 201 });
        }
        if (key.endsWith("/")) {
          return Response.json(
            [...bunnyFiles]
              .filter(([path]) => path.startsWith(key))
              .map(([path, bytes]) => ({
                ObjectName: path.slice(key.length),
                IsDirectory: false,
                Length: bytes.byteLength,
                Checksum: sha(bytes).toUpperCase(),
              })),
          );
        }
      }
      return new Response("unexpected", { status: 500 });
    },
  };
  return { deps, calls, voices, supabaseFiles, bunnyFiles };
}

test("voice samples: dry run counts user_voices samples, writes nothing", async () => {
  const w = voiceWorld({ count: 3, sampleOnlyInBunny: [2] });
  const result = await call(w, { buckets: ["voice-samples"] });
  assert.equal(result.status, 200);
  assert.equal(result.body.dryRun, true);
  assert.equal(result.body.candidates, 2);
  assert.equal(result.body.bytes, 10);
  assert.equal(result.body.notInSupabase, 1);
  assert.equal(result.body.complete, true);
  assert.deepEqual(w.calls, []);
  assert.equal(w.deps.calls.listAssets, 0);
});

test("voice samples: copy + size/sha256 check, Supabase copy stays, no DB writes", async () => {
  const w = voiceWorld({ count: 3, sampleOnlyInBunny: [2] });
  const result = await call(w, {
    buckets: ["voice-samples"],
    dryRun: false,
    concurrency: 1,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.migrated, 2);
  assert.deepEqual(result.body.statuses, { copied: 2, already_in_bunny: 1 });
  assert.equal(result.body.skipped, 1);
  assert.deepEqual(result.body.attention, []);
  assert.deepEqual(result.body.failed, []);
  assert.equal(result.body.stoppedBy, "end");
  assert.equal(result.body.remaining, 0);
  assert.equal(w.bunnyFiles.size, 3);
  for (const [path, bytes] of w.supabaseFiles) {
    assert.deepEqual([...w.bunnyFiles.get(path)], [...bytes]);
  }
  assert.equal(w.supabaseFiles.size, 2);
  assert.equal(
    w.calls.some((line) => /^(DELETE|PATCH|POST)/.test(line)),
    false,
  );

  // Повтор с начала: готовые копии сверяются, не перезаливаются.
  w.calls.length = 0;
  const again = await call(w, { buckets: ["voice-samples"], dryRun: false });
  assert.deepEqual(again.body.statuses, {
    verified_existing: 2,
    already_in_bunny: 1,
  });
  assert.equal(w.calls.some((line) => line.startsWith("PUT")), false);
});

test("voice samples: limit and cursor walk user_voices by id", async () => {
  const w = voiceWorld({ count: 3 });
  const first = await call(w, {
    buckets: ["voice-samples"],
    dryRun: false,
    limit: 2,
  });
  assert.equal(first.body.migrated, 2);
  assert.equal(first.body.next, uuid(2));
  assert.equal(first.body.remaining, 1);
  const second = await call(w, {
    buckets: ["voice-samples"],
    dryRun: false,
    after: first.body.next,
  });
  assert.equal(second.body.migrated, 1);
  assert.equal(second.body.remaining, 0);
  assert.equal(w.bunnyFiles.size, 3);
});

test("voice samples: only alone and only when in the Bunny scope", async () => {
  const mixed = await call(voiceWorld(), {
    buckets: ["voice-samples", "image-generation-results"],
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.error, "voice_samples_alone");

  const off = voiceWorld({
    env: { ...BUNNY_ENV, GENERATION_STORAGE: "bunny" },
  });
  const result = await call(off, { buckets: ["voice-samples"] });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, "bucket_not_in_scope");
  assert.deepEqual(off.calls, []);
});
