// deno-lint-ignore-file require-await
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { VoiceGenerationBackend } from "./backend.mjs";
import { readGenerationStorage } from "../_shared/generation-storage.mjs";

const userID = "11111111-1111-4111-8111-111111111111";
const requestKey = `explicit:${"a".repeat(64)}`;
const mp3 = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 1, 2, 3]);
const mp3SHA = createHash("sha256").update(mp3).digest("hex");
const path = `${userID}/explicit/${"a".repeat(64)}/1/audio.mp3`;
const bunnyEnv = {
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password",
  BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key",
};
// N = 0: новые озвучки сразу в Bunny (когда старых iPhone не осталось).
const voiceInBunny = {
  ...bunnyEnv,
  GENERATION_STORAGE: "bunny",
  GENERATION_STORAGE_BUNNY_BUCKETS: "image,voice",
  GENERATION_STORAGE_SUPABASE_DAYS: "0",
};
const supabaseUpload =
  "https://project.supabase.co/storage/v1/object/voice-generation-results/";
const bunnyUpload =
  "https://storage.bunnycdn.com/x5-generations/voice-generation-results/";

function backendFor(env, respond) {
  const calls = [];
  const backend = new VoiceGenerationBackend({
    supabaseURL: "https://project.supabase.co",
    serviceRoleKey: "service-secret",
    generationStorage: () => readGenerationStorage((name) => env[name]),
    fetchImpl: async (url, options = {}) => {
      const call = {
        url: String(url),
        method: options.method || "GET",
        body: options.body,
      };
      calls.push(call);
      return respond(call);
    },
  });
  return { backend, calls };
}

function listingWith(sha256) {
  return () => {
    return Response.json([{
      ObjectName: "audio.mp3",
      IsDirectory: false,
      Length: mp3.byteLength,
      Checksum: sha256.toUpperCase(),
    }]);
  };
}

test("default scope keeps voice in Supabase even with the flag on", async () => {
  const env = { ...bunnyEnv, GENERATION_STORAGE: "bunny" };
  const { backend, calls } = backendFor(env, () => {
    return new Response("", { status: 200 });
  });
  const stored = await backend.storeAudio({
    audioBytes: mp3,
    userID,
    requestKey,
    attempt: 1,
  });
  assert.equal(stored.storage, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${supabaseUpload}${path}`);
});

test("voice in scope: lists the folder, then PUTs to Bunny", async () => {
  const { backend, calls } = backendFor(voiceInBunny, (call) => {
    if (call.method === "GET") return new Response("", { status: 404 });
    return new Response("", { status: 201 });
  });
  const stored = await backend.storeAudio({
    audioBytes: mp3,
    userID,
    requestKey,
    attempt: 1,
  });
  assert.equal(stored.storage, "bunny");
  assert.equal(stored.sha256, mp3SHA);
  assert.deepEqual(calls.map((call) => call.method), ["GET", "PUT"]);
  assert.equal(calls[1].url, `${bunnyUpload}${path}`);
});

test("an existing Bunny file is reused only when identical", async () => {
  const same = backendFor(voiceInBunny, listingWith(mp3SHA));
  await same.backend.storeAudio({
    audioBytes: mp3,
    userID,
    requestKey,
    attempt: 1,
  });
  assert.deepEqual(same.calls.map((call) => call.method), ["GET"]);

  const other = backendFor(voiceInBunny, listingWith("b".repeat(64)));
  await assert.rejects(
    other.backend.storeAudio({
      audioBytes: mp3,
      userID,
      requestKey,
      attempt: 1,
    }),
    /voice_result_existing_object_conflict/,
  );
});

test("completion promotes the gallery row only for Bunny writes", async () => {
  const parameters = {
    p_user_id: userID,
    p_result_manifest: { object: { path } },
  };
  const off = backendFor(bunnyEnv, () => Response.json([]));
  await off.backend.promoteCompletedResult(parameters, {
    status: "completed",
  });
  assert.equal(off.calls.length, 0);

  const on = backendFor(voiceInBunny, () => Response.json([{ id: "a" }]));
  await on.backend.promoteCompletedResult(parameters, { status: "failed" });
  assert.equal(on.calls.length, 0);
  await on.backend.promoteCompletedResult(parameters, {
    status: "completed",
  });
  assert.equal(on.calls.length, 1);
  assert.equal(on.calls[0].method, "PATCH");
  const body = JSON.parse(on.calls[0].body);
  assert.equal(body.bucket_id, "bunny-voice-generation-results");
});

test("signing without Bunny makes only the old Supabase call", async () => {
  const plain = backendFor({}, () => {
    return Response.json({ signedURL: "/object/sign/voice?token=t" });
  });
  const signed = await plain.backend.signStoredAudio(path);
  assert.equal(
    signed.signedURL,
    "https://project.supabase.co/storage/v1/object/sign/voice?token=t",
  );
  assert.deepEqual(plain.calls.map((call) => call.method), ["POST"]);
  assert.match(plain.calls[0].url, /\/storage\/v1\/object\/sign\//);
});

test("bunny- rows are signed by the CDN without Supabase Storage", async () => {
  const zeroDays = { ...bunnyEnv, GENERATION_STORAGE_SUPABASE_DAYS: "0" };
  const moved = backendFor(zeroDays, (call) => {
    if (call.url.includes("generated_asset_by_object_service")) {
      return Response.json({ status: "found", id: "asset", user_id: userID });
    }
    return Response.json({}, { status: 500 });
  });
  const signed = await moved.backend.signStoredAudio(path);
  assert.match(
    signed.signedURL,
    /^https:\/\/x5-generations\.b-cdn\.net\/voice-generation-results\//,
  );
  assert.equal(moved.calls.length, 1);
  const body = JSON.parse(moved.calls[0].body);
  assert.equal(body.p_bucket_id, "bunny-voice-generation-results");
});

test("default 14 days: voice in scope is still written to Supabase", async () => {
  const env = { ...voiceInBunny };
  delete env.GENERATION_STORAGE_SUPABASE_DAYS;
  const { backend, calls } = backendFor(env, () => {
    return new Response("", { status: 200 });
  });
  const stored = await backend.storeAudio({
    audioBytes: mp3,
    userID,
    requestKey,
    attempt: 1,
  });
  assert.equal(stored.storage, undefined);
  assert.deepEqual(calls.map((call) => [call.method, call.url]), [
    ["POST", `${supabaseUpload}${path}`],
  ]);
});

test("while N > 0 a moved row is signed from the Supabase copy, without it — Bunny", async () => {
  // Копия ещё в Supabase: iPhone 1.1.22 получает привычную ссылку.
  const kept = backendFor(bunnyEnv, (call) => {
    if (call.url.includes("generated_asset_by_object_service")) {
      return Response.json({ status: "found", id: "asset", user_id: userID });
    }
    return Response.json({ signedURL: "/object/sign/voice?token=t" });
  });
  const signed = await kept.backend.signStoredAudio(path);
  assert.equal(
    signed.signedURL,
    "https://project.supabase.co/storage/v1/object/sign/voice?token=t",
  );

  // Копию удалили (Supabase 400/404) — ссылка Bunny, даже вне scope.
  for (const status of [400, 404]) {
    const deleted = backendFor(bunnyEnv, (call) => {
      if (call.url.includes("generated_asset_by_object_service")) {
        return Response.json({
          status: "found",
          id: "asset",
          user_id: userID,
        });
      }
      return Response.json({}, { status });
    });
    const fallback = await deleted.backend.signStoredAudio(path);
    assert.match(
      fallback.signedURL,
      /^https:\/\/x5-generations\.b-cdn\.net\/voice-generation-results\//,
    );
  }

  // Строка без метки и без файла — прежняя ошибка, Bunny не подставляем.
  const plain = backendFor(bunnyEnv, (call) => {
    if (call.url.includes("generated_asset_by_object_service")) {
      return Response.json({ status: "not_found" });
    }
    return Response.json({}, { status: 400 });
  });
  await assert.rejects(
    plain.backend.signStoredAudio(path),
    /voice_result_sign_failed_400/,
  );
});
