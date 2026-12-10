// deno-lint-ignore-file require-await
import assert from "node:assert/strict";
import test from "node:test";

import { VideoStorage } from "./storage.mjs";
import { readGenerationStorage } from "../_shared/generation-storage.mjs";

const userId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const mp4 = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4]);
const bunnyEnv = {
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password",
  BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key",
};
const storageFor = (env) => () => readGenerationStorage((name) => env[name]);

function recordingStorage(env) {
  const calls = [];
  const storage = new VideoStorage({
    supabaseUrl: "https://project.supabase.co",
    serviceKey: "service-secret",
    now: () => new Date("2026-12-04T12:00:00Z"),
    generationStorage: storageFor(env),
    fetchImpl: async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET" });
      if (String(url).includes("/object/sign/")) {
        return Response.json({ signedURL: "/object/sign/x?token=t" });
      }
      return new Response("", { status: 201 });
    },
  });
  return { storage, calls };
}

test("without the flag the video result goes to Supabase exactly as before", async () => {
  for (const env of [{}, bunnyEnv, { ...bunnyEnv, GENERATION_STORAGE: "bunny" }]) {
    const { storage, calls } = recordingStorage(env);
    const stored = await storage.storeResult({ userId, jobId, bytes: mp4 });
    assert.equal(stored.storage, undefined);
    assert.deepEqual(calls, [{
      url:
        `https://project.supabase.co/storage/v1/object/video-generation-results/${userId}/${jobId}/result.mp4`,
      method: "POST",
    }]);
  }
});

test("with video in the Bunny scope the result is PUT to the zone and signed by the CDN", async () => {
  // N = 0: новые видео сразу в Bunny (когда старых iPhone не осталось).
  const env = {
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    GENERATION_STORAGE_BUNNY_BUCKETS: "image,video",
    GENERATION_STORAGE_SUPABASE_DAYS: "0",
  };
  const { storage, calls } = recordingStorage(env);
  const stored = await storage.storeResult({ userId, jobId, bytes: mp4 });
  assert.equal(stored.storage, "bunny");
  assert.equal(stored.path, `${userId}/${jobId}/result.mp4`);
  assert.deepEqual(calls, [{
    url:
      `https://storage.bunnycdn.com/x5-generations/video-generation-results/${userId}/${jobId}/result.mp4`,
    method: "PUT",
  }]);

  const signed = await storage.signResult(stored.path, { inBunny: true });
  assert.match(
    signed.signedUrl,
    /^https:\/\/x5-generations\.b-cdn\.net\/video-generation-results\/.+\/result\.mp4\?token=HS256-[A-Za-z0-9_-]+&expires=\d+$/,
  );
  assert.equal(calls.length, 1);
});

test("a Supabase 400 for a video result falls back to Bunny only with video in the scope", async () => {
  const missing = (env) =>
    new VideoStorage({
      supabaseUrl: "https://project.supabase.co",
      serviceKey: "service-secret",
      generationStorage: storageFor(env),
      fetchImpl: async () => Response.json({}, { status: 400 }),
    });
  const videoScope = { ...bunnyEnv, GENERATION_STORAGE_BUNNY_BUCKETS: "video" };
  const signed = await missing(videoScope).signResult(
    `${userId}/${jobId}/result.mp4`,
  );
  assert.match(signed.signedUrl, /^https:\/\/x5-generations\.b-cdn\.net\//);
  // Видео вне зоны (по умолчанию только картинки) и без Bunny — прежняя ошибка.
  for (const env of [bunnyEnv, {}]) {
    await assert.rejects(
      missing(env).signResult(`${userId}/${jobId}/result.mp4`),
      /video_storage_sign_failed_400/,
    );
  }
});

test("default 14 days: video in scope is still written to Supabase", async () => {
  const env = {
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    GENERATION_STORAGE_BUNNY_BUCKETS: "image,video",
  };
  const { storage, calls } = recordingStorage(env);
  const stored = await storage.storeResult({ userId, jobId, bytes: mp4 });
  assert.equal(stored.storage, undefined);
  assert.deepEqual(calls, [{
    url:
      `https://project.supabase.co/storage/v1/object/video-generation-results/${userId}/${jobId}/result.mp4`,
    method: "POST",
  }]);
});

test("while N > 0 a moved video is signed from the Supabase copy, without it — Bunny", async () => {
  const path = `${userId}/${jobId}/result.mp4`;
  // Копия ещё в Supabase: iPhone 1.1.22 сохраняет видео по ссылке Supabase.
  const kept = recordingStorage(bunnyEnv);
  const signed = await kept.storage.signResult(path, { inBunny: true });
  assert.equal(
    signed.signedUrl,
    "https://project.supabase.co/storage/v1/object/sign/x?token=t",
  );
  assert.equal(kept.calls[0].method, "POST");

  // Копию удалили — Bunny, даже без video в scope (метка bunny- уже стоит).
  for (const status of [400, 404]) {
    const deleted = new VideoStorage({
      supabaseUrl: "https://project.supabase.co",
      serviceKey: "service-secret",
      generationStorage: storageFor(bunnyEnv),
      fetchImpl: async () => Response.json({}, { status }),
    });
    const fallback = await deleted.signResult(path, { inBunny: true });
    assert.match(fallback.signedUrl, /^https:\/\/x5-generations\.b-cdn\.net\//);
  }

  // Другие ошибки Supabase не маскируем ссылкой Bunny.
  const broken = new VideoStorage({
    supabaseUrl: "https://project.supabase.co",
    serviceKey: "service-secret",
    generationStorage: storageFor(bunnyEnv),
    fetchImpl: async () => Response.json({}, { status: 500 }),
  });
  await assert.rejects(
    broken.signResult(path, { inBunny: true }),
    /video_storage_sign_failed_500/,
  );
});
