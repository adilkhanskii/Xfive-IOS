// deno-lint-ignore-file require-await
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import {
  baseBucketOf,
  bunnyAliasFor,
  bunnyObjectKey,
  bunnyToken,
  deleteBunnyObjects,
  GENERATION_RESULT_BUCKETS,
  isBunnyAlias,
  promoteAssetsToBunny,
  readGenerationStorage,
  shouldFallBackToBunny,
  signBunnyObjectURL,
  statBunnyObject,
  uploadBunnyObject,
} from "./generation-storage.mjs";
import {
  downloadAIStorageObject,
  signAIStorageObject,
} from "./ai-studio.mjs";

const userID = "11111111-1111-4111-8111-111111111111";
const imagePath = `${userID}/explicit/${"a".repeat(64)}/1/0.png`;
const bunnyEnv = Object.freeze({
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password",
  BUNNY_STORAGE_HOST: "https://storage.bunnycdn.com/",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key",
});
const envOf = (values) => (name) => values[name];
const bunnyOnly = readGenerationStorage(envOf(bunnyEnv));
const noBunny = readGenerationStorage(envOf({}));

test("token matches the official BunnyCDN.TokenAuthentication vectors", async () => {
  // Векторы из BunnyWay/BunnyCDN.TokenAuthentication nodejs/token.test.js.
  assert.equal(
    await bunnyToken({
      tokenKey: "SecurityKey",
      path: "/300kb.jpg",
      expires: 1598024587,
      signingData: "limit=1000",
    }),
    "HS256-DAVapqNNED3Z7JkjRTYX0UOIHNtbHEuuhRNEc4A7mMQ",
  );
  assert.equal(
    await bunnyToken({
      tokenKey: "SecurityKey",
      path: "/300kb.jpg",
      expires: 1598024587,
      signingData: "v=123",
    }),
    "HS256-q6oRQr-5ccQ-piO1HSEQu1DVMy9UMppRxGlIQwoeM5Y",
  );
});

test("signed URL is private, time-limited and signs the exact CDN path", async () => {
  const now = Date.UTC(2026, 11, 4, 12, 0, 0);
  const signed = await signBunnyObjectURL({
    config: bunnyOnly.bunny,
    bucket: "image-generation-results",
    path: imagePath,
    expiresIn: 900,
    now: () => now,
  });
  const expires = now / 1000 + 900;
  const urlPath = `/image-generation-results/${imagePath}`;
  const expectedToken = "HS256-" + createHmac("sha256", "token-key")
    .update(`${urlPath}${expires}`)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  assert.equal(
    signed.signedURL,
    `https://x5-generations.b-cdn.net${urlPath}?token=${expectedToken}` +
      `&expires=${expires}`,
  );
  assert.equal(signed.expiresAt, new Date(expires * 1000).toISOString());
  assert.doesNotMatch(signed.signedURL, /storage-password|token-key/);

  // Алиас bunny- и бакет Supabase дают один и тот же путь в зоне.
  const viaAlias = await signBunnyObjectURL({
    config: bunnyOnly.bunny,
    bucket: "bunny-image-generation-results",
    path: imagePath,
    expiresIn: 900,
    now: () => now,
  });
  assert.equal(viaAlias.signedURL, signed.signedURL);
});

test("object keys accept only generation buckets and safe paths", () => {
  assert.equal(
    bunnyObjectKey("image-generation-results", imagePath),
    `image-generation-results/${imagePath}`,
  );
  for (const path of ["", "../x.png", "a/../b.png", "a b.png", "a\\b.png"]) {
    assert.throws(
      () => bunnyObjectKey("image-generation-results", path),
      /generation_object_path_invalid/,
    );
  }
  assert.throws(
    () => bunnyObjectKey("avatars", imagePath),
    /generation_bucket_invalid/,
  );
});

test("bunny- alias passes the live generated_assets bucket CHECK, colon would not", () => {
  const liveCheck = /^[a-z0-9][a-z0-9-]{1,62}$/;
  for (const bucket of GENERATION_RESULT_BUCKETS) {
    const alias = bunnyAliasFor(bucket);
    assert.match(alias, liveCheck);
    assert.equal(isBunnyAlias(alias), true);
    assert.equal(baseBucketOf(alias), bucket);
    assert.equal(isBunnyAlias(bucket), false);
  }
  assert.doesNotMatch("bunny:image-generation-results", liveCheck);
  assert.equal(isBunnyAlias("bunny-avatars"), false);
  assert.throws(() => bunnyAliasFor("avatars"), /generation_bucket_invalid/);
});

test("flag switch: nothing changes without GENERATION_STORAGE=bunny", () => {
  assert.equal(noBunny.bunny, null);
  assert.equal(noBunny.misconfigured, false);
  for (const bucket of GENERATION_RESULT_BUCKETS) {
    assert.equal(noBunny.writesToBunny(bucket), false);
    // Секреты есть, флага нет: читатели готовы, писатели — как раньше.
    assert.equal(bunnyOnly.writesToBunny(bucket), false);
  }
  assert.equal(bunnyOnly.bunny.host, "storage.bunnycdn.com");
  assert.equal(bunnyOnly.bunny.zone, "x5-generations");
});

test("flag switch: GENERATION_STORAGE=bunny moves only images by default", () => {
  const storage = readGenerationStorage(
    envOf({ ...bunnyEnv, GENERATION_STORAGE: "bunny" }),
  );
  assert.equal(storage.writesToBunny("image-generation-results"), true);
  assert.equal(storage.writesToBunny("voice-generation-results"), false);
  assert.equal(storage.writesToBunny("video-generation-results"), false);

  // N = 0 (все iPhone обновлены): голос и видео тоже сразу в Bunny.
  const all = readGenerationStorage(envOf({
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    GENERATION_STORAGE_BUNNY_BUCKETS: "image, voice,video-generation-results",
    GENERATION_STORAGE_SUPABASE_DAYS: "0",
  }));
  for (const bucket of GENERATION_RESULT_BUCKETS) {
    assert.equal(all.writesToBunny(bucket), true);
  }
});

test("voice/video: fresh results stay in Supabase for N days (14 by default)", () => {
  const scope = {
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    GENERATION_STORAGE_BUNNY_BUCKETS: "image,voice,video",
  };
  const byDefault = readGenerationStorage(envOf(scope));
  assert.equal(byDefault.supabaseDays, 14);
  assert.equal(byDefault.writesToBunny("image-generation-results"), true);
  for (
    const bucket of ["voice-generation-results", "video-generation-results"]
  ) {
    // Пишем в Supabase, но перенос (mayBeInBunny) разрешён.
    assert.equal(byDefault.writesToBunny(bucket), false);
    assert.equal(byDefault.mayBeInBunny(bucket), true);
    assert.equal(byDefault.prefersSupabaseCopy(bucket), true);
    assert.equal(byDefault.prefersSupabaseCopy(bunnyAliasFor(bucket)), true);
  }
  assert.equal(
    byDefault.prefersSupabaseCopy("image-generation-results"),
    false,
  );

  const days = (value) =>
    readGenerationStorage(
      envOf({ ...scope, GENERATION_STORAGE_SUPABASE_DAYS: value }),
    ).supabaseDays;
  assert.equal(days("7"), 7);
  assert.equal(days(" 0 "), 0);
  assert.equal(days("999"), 365);
  // Мусор в настройке — безопасные 14, а не «сразу в Bunny».
  for (const junk of ["", "-1", "abc", "1.5", "7d"]) {
    assert.equal(days(junk), 14);
  }

  const zero = readGenerationStorage(
    envOf({ ...scope, GENERATION_STORAGE_SUPABASE_DAYS: "0" }),
  );
  assert.equal(zero.writesToBunny("voice-generation-results"), true);
  assert.equal(zero.prefersSupabaseCopy("voice-generation-results"), false);
});

test("voice-samples: off by default, only an explicit list item turns it on", () => {
  const imagesOnly = readGenerationStorage(
    envOf({ ...bunnyEnv, GENERATION_STORAGE: "bunny" }),
  );
  assert.equal(imagesOnly.writesToBunny("voice-samples"), false);
  assert.equal(imagesOnly.mayBeInBunny("voice-samples"), false);
  // "voice" — это результаты озвучки, не образцы голосов.
  const voiceResults = readGenerationStorage(envOf({
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    GENERATION_STORAGE_BUNNY_BUCKETS: "image,voice",
  }));
  assert.equal(voiceResults.writesToBunny("voice-samples"), false);

  const scope = "image-generation-results, voice-samples";
  const on = readGenerationStorage(envOf({
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    GENERATION_STORAGE_BUNNY_BUCKETS: scope,
  }));
  assert.equal(on.writesToBunny("voice-samples"), true);
  assert.equal(on.writesToBunny("image-generation-results"), true);
  // Флаг снят, список оставлен: пишем в Supabase, но читаем перенесённое.
  const rollback = readGenerationStorage(envOf({
    ...bunnyEnv,
    GENERATION_STORAGE_BUNNY_BUCKETS: scope,
  }));
  assert.equal(rollback.writesToBunny("voice-samples"), false);
  assert.equal(rollback.mayBeInBunny("voice-samples"), true);

  const samplePath = `${userID}/AbCdEf0123456789.mp3`;
  assert.equal(
    bunnyObjectKey("voice-samples", samplePath),
    `voice-samples/${samplePath}`,
  );
  // Образцы — не галерея: ни метки bunny-, ни запасного пути генераций.
  assert.throws(() => bunnyAliasFor("voice-samples"), /bucket_invalid/);
  assert.equal(shouldFallBackToBunny(404, "voice-samples", on), false);
});

test("flag without valid secrets falls back to Supabase and reports it", () => {
  const missing = readGenerationStorage(envOf({ GENERATION_STORAGE: "bunny" }));
  assert.equal(missing.bunny, null);
  assert.equal(missing.misconfigured, true);
  assert.equal(missing.writesToBunny("image-generation-results"), false);

  const wrongHost = readGenerationStorage(envOf({
    ...bunnyEnv,
    GENERATION_STORAGE: "bunny",
    BUNNY_STORAGE_HOST: "evil.example.com",
  }));
  assert.equal(wrongHost.bunny, null);
  assert.equal(wrongHost.misconfigured, true);
});

test("upload sends the zone password, uppercase SHA256 checksum and raw bytes", async () => {
  const calls = [];
  const bytes = Uint8Array.from([1, 2, 3]);
  await uploadBunnyObject({
    config: bunnyOnly.bunny,
    bucket: "image-generation-results",
    path: imagePath,
    bytes,
    sha256: "ab".repeat(32),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response("", { status: 201 });
    },
  });
  assert.equal(
    calls[0].url,
    `https://storage.bunnycdn.com/x5-generations/image-generation-results/${imagePath}`,
  );
  assert.equal(calls[0].options.method, "PUT");
  assert.equal(calls[0].options.headers.AccessKey, "storage-password");
  assert.equal(calls[0].options.headers.Checksum, "AB".repeat(32));
  assert.deepEqual(new Uint8Array(calls[0].options.body), bytes);

  await assert.rejects(
    uploadBunnyObject({
      config: bunnyOnly.bunny,
      bucket: "image-generation-results",
      path: imagePath,
      bytes,
      fetchImpl: async () => new Response("", { status: 400 }),
    }),
    /generation_bunny_upload_failed_400/,
  );
});

test("directory delete uses a trailing slash; 404 counts as already gone", async () => {
  const calls = [];
  await deleteBunnyObjects({
    config: bunnyOnly.bunny,
    bucket: "image-generation-results",
    paths: [`${userID}/explicit/${"a".repeat(64)}/1`],
    directories: true,
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method });
      return new Response("", { status: 404 });
    },
  });
  assert.deepEqual(calls, [{
    url: `https://storage.bunnycdn.com/x5-generations/image-generation-results/${userID}/explicit/${
      "a".repeat(64)
    }/1/`,
    method: "DELETE",
  }]);
});

test("stat reads size and checksum from the parent directory listing", async () => {
  const stat = await statBunnyObject({
    config: bunnyOnly.bunny,
    bucket: "image-generation-results",
    path: imagePath,
    fetchImpl: async (url) => {
      assert.match(String(url), /\/1\/$/);
      return Response.json([
        { ObjectName: "0.png", IsDirectory: false, Length: 3, Checksum: "AB".repeat(32) },
      ]);
    },
  });
  assert.deepEqual(stat, { length: 3, sha256: "ab".repeat(32) });
});

test("promote moves only the caller's rows from the Supabase bucket to the alias", async () => {
  const calls = [];
  const count = await promoteAssetsToBunny({
    supabaseURL: "https://project.supabase.co/",
    serviceRoleKey: "service-secret",
    userID,
    bucket: "image-generation-results",
    paths: [imagePath, imagePath],
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), options });
      return Response.json([{ id: "row-1" }]);
    },
  });
  assert.equal(count, 1);
  const { url, options } = calls[0];
  assert.equal(url.pathname, "/rest/v1/generated_assets");
  assert.equal(url.searchParams.get("user_id"), `eq.${userID}`);
  assert.equal(
    url.searchParams.get("bucket_id"),
    "eq.image-generation-results",
  );
  assert.equal(url.searchParams.get("object_path"), `in.("${imagePath}")`);
  assert.equal(options.method, "PATCH");
  assert.equal(
    JSON.parse(options.body).bucket_id,
    "bunny-image-generation-results",
  );

  let attempts = 0;
  await assert.rejects(
    promoteAssetsToBunny({
      supabaseURL: "https://project.supabase.co",
      serviceRoleKey: "service-secret",
      userID,
      bucket: "image-generation-results",
      paths: [imagePath],
      attempts: 2,
      fetchImpl: async () => {
        attempts += 1;
        return new Response("{}", { status: 503 });
      },
    }),
    /generation_asset_promote_failed/,
  );
  assert.equal(attempts, 2);
});

test("fallback to Bunny only for missing generation objects in the Bunny scope", () => {
  assert.equal(
    shouldFallBackToBunny(400, "image-generation-results", bunnyOnly),
    true,
  );
  // Голос по умолчанию вне зоны: его ошибка остаётся ошибкой Supabase.
  assert.equal(
    shouldFallBackToBunny(404, "voice-generation-results", bunnyOnly),
    false,
  );
  const voiceScope = readGenerationStorage(envOf({
    ...bunnyEnv,
    GENERATION_STORAGE_BUNNY_BUCKETS: "image,voice",
  }));
  assert.equal(
    shouldFallBackToBunny(404, "voice-generation-results", voiceScope),
    true,
  );
  assert.equal(
    shouldFallBackToBunny(404, "video-generation-results", voiceScope),
    false,
  );
  assert.equal(
    shouldFallBackToBunny(400, "image-generation-results", noBunny),
    false,
  );
  assert.equal(shouldFallBackToBunny(400, "ai-studio-inputs", bunnyOnly), false);
  assert.equal(
    shouldFallBackToBunny(402, "image-generation-results", bunnyOnly),
    false,
  );
});

test("gallery signer: without Bunny the Supabase call is unchanged", async () => {
  const calls = [];
  const signed = await signAIStorageObject({
    supabaseURL: "https://project.supabase.co",
    serviceRoleKey: "service-secret",
    bucket: "image-generation-results",
    path: imagePath,
    storage: noBunny,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return Response.json({ signedURL: "/object/sign/x?token=t" });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `https://project.supabase.co/storage/v1/object/sign/image-generation-results/${imagePath}`,
  );
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.body, JSON.stringify({ expiresIn: 900 }));
  assert.equal(
    signed.signedURL,
    "https://project.supabase.co/storage/v1/object/sign/x?token=t",
  );

  await assert.rejects(
    signAIStorageObject({
      supabaseURL: "https://project.supabase.co",
      serviceRoleKey: "service-secret",
      bucket: "image-generation-results",
      path: imagePath,
      storage: noBunny,
      fetchImpl: async () => Response.json({}, { status: 400 }),
    }),
    /ai_storage_sign_failed_400/,
  );
});

test("gallery signer: bunny- rows are signed locally, missing objects fall back", async () => {
  const viaAlias = await signAIStorageObject({
    supabaseURL: "https://project.supabase.co",
    serviceRoleKey: "service-secret",
    bucket: "bunny-image-generation-results",
    path: imagePath,
    storage: bunnyOnly,
    fetchImpl: async () => {
      throw new Error("Supabase must not be called for bunny- rows");
    },
  });
  assert.match(
    viaAlias.signedURL,
    new RegExp(
      `^https://x5-generations\\.b-cdn\\.net/image-generation-results/${imagePath}\\?token=HS256-`,
    ),
  );

  const fallback = await signAIStorageObject({
    supabaseURL: "https://project.supabase.co",
    serviceRoleKey: "service-secret",
    bucket: "image-generation-results",
    path: imagePath,
    storage: bunnyOnly,
    fetchImpl: async () =>
      Response.json({ error: "not_found" }, { status: 400 }),
  });
  assert.match(fallback.signedURL, /^https:\/\/x5-generations\.b-cdn\.net\//);

  await assert.rejects(
    signAIStorageObject({
      supabaseURL: "https://project.supabase.co",
      serviceRoleKey: "service-secret",
      bucket: "ai-studio-inputs",
      path: `${userID}/x/source.png`,
      storage: bunnyOnly,
      fetchImpl: async () => Response.json({}, { status: 400 }),
    }),
    /ai_storage_sign_failed_400/,
  );
  await assert.rejects(
    signAIStorageObject({
      supabaseURL: "https://project.supabase.co",
      serviceRoleKey: "service-secret",
      bucket: "bunny-image-generation-results",
      path: imagePath,
      storage: noBunny,
    }),
    /ai_storage_bunny_not_configured/,
  );
});

test("server-side download of bunny- rows uses the Storage API with the zone password", async () => {
  const calls = [];
  const bytes = await downloadAIStorageObject({
    supabaseURL: "https://project.supabase.co",
    serviceRoleKey: "service-secret",
    bucket: "bunny-image-generation-results",
    path: imagePath,
    maximumBytes: 10,
    storage: bunnyOnly,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(Uint8Array.from([7, 8, 9]));
    },
  });
  assert.deepEqual(bytes, Uint8Array.from([7, 8, 9]));
  assert.equal(
    calls[0].url,
    `https://storage.bunnycdn.com/x5-generations/image-generation-results/${imagePath}`,
  );
  assert.equal(calls[0].options.headers.AccessKey, "storage-password");
});
