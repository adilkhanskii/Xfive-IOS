// deno-lint-ignore-file require-await
import assert from "node:assert/strict";
import test from "node:test";
import { readGenerationStorage } from "./generation-storage.mjs";
import {
  createVoiceSleeper,
  sampleType,
  voiceSamplePath,
  VoiceSampleStorage,
} from "./voice-sleep.mjs";

const USER = "11111111-2222-4333-8444-555555555555";

// Мини-база user_voices + фейковый ElevenLabs с ограничением мест.
function world({ slots = 2, voices = [] } = {}) {
  const rows = new Map(voices.map((v) => [v.id, { asleep: false, ...v }]));
  const provider = new Set(
    voices.filter((v) => !v.asleep).map((v) => v.live || v.id),
  );
  const stored = new Map();
  const calls = [];
  let n = 0;
  const live = (r) => (r.asleep ? null : r.live || r.id);
  const rpc = async (name, p) => {
    calls.push(name);
    const r = rows.get(p.p_provider_voice_id);
    switch (name) {
      case "user_voice_state":
        if (!r || p.p_user_id !== USER) return { owned: false };
        return {
          owned: true,
          id: r.id,
          name: r.name || "Мой",
          asleep: r.asleep,
          live_voice_id: live(r),
          sample_path: r.sample || null,
        };
      case "touch_user_voice":
        if (r) r.used = Infinity;
        return { status: "ok" };
      case "set_user_voice_sample":
        r.sample = p.p_sample_path;
        return { status: "ok" };
      case "user_voice_sleep_candidates":
        return {
          voices: [...rows.values()]
            .filter((x) =>
              !x.asleep && x.id !== p.p_exclude && x.used !== Infinity
            )
            .sort((a, b) => (a.used || 0) - (b.used || 0))
            .map((x) => ({
              id: x.id,
              user_id: USER,
              live_voice_id: live(x),
              sample_path: x.sample || null,
            })),
        };
      case "mark_user_voice_asleep":
        if (!r || r.asleep || !r.sample || live(r) !== p.p_live_voice_id) {
          return { status: "skipped" };
        }
        r.asleep = true;
        r.live = null;
        return { status: "asleep" };
      case "mark_user_voice_awake":
        if (!r) return { status: "not_found" };
        if (!r.asleep) {
          return { status: "already_awake", live_voice_id: live(r) };
        }
        r.asleep = false;
        r.live = p.p_live_voice_id;
        return { status: "awake", live_voice_id: r.live };
      default:
        throw new Error(name);
    }
  };
  const client = {
    async clone() {
      if (provider.size >= slots) {
        const e = new Error("full");
        e.code = "elevenlabs_voice_slots_full";
        throw e;
      }
      n += 1;
      const id = `NewVoice${String(n).padStart(4, "0")}`;
      provider.add(id);
      return { voiceID: id };
    },
    async deleteVoice(id) {
      provider.delete(id);
      return { deleted: true };
    },
  };
  const storage = {
    async upload(path, bytes) {
      stored.set(path, bytes);
    },
    async download(path) {
      if (!stored.has(path)) throw new Error("missing");
      return stored.get(path);
    },
    async remove(path) {
      stored.delete(path);
    },
  };
  for (const v of voices) {
    if (v.sample) stored.set(v.sample, new Uint8Array(40000));
  }
  const captured = [];
  const sleeper = createVoiceSleeper({
    rpc,
    voices: client,
    storage,
    capture: async (id) => {
      captured.push(id);
      return new Uint8Array(40000);
    },
  });
  return { rows, provider, stored, calls, sleeper, captured, client, rpc };
}

test("awake voice: returns current id, no provider calls", async () => {
  const w = world({
    voices: [{ id: "VoiceAAAA1", sample: `${USER}/VoiceAAAA1.m4a` }],
  });
  assert.equal(await w.sleeper.ensureAwake(USER, "VoiceAAAA1"), "VoiceAAAA1");
  assert.deepEqual([...w.provider], ["VoiceAAAA1"]);
});

test("foreign voice is refused", async () => {
  const w = world({ voices: [{ id: "VoiceAAAA1" }] });
  await assert.rejects(
    w.sleeper.ensureAwake("99999999-2222-4333-8444-555555555555", "VoiceAAAA1"),
    /voice_not_owned/,
  );
});

test("asleep voice wakes from its sample when there is room", async () => {
  const w = world({
    slots: 2,
    voices: [{
      id: "VoiceAAAA1",
      asleep: true,
      sample: `${USER}/VoiceAAAA1.m4a`,
    }],
  });
  const live = await w.sleeper.ensureAwake(USER, "VoiceAAAA1");
  assert.equal(live, "NewVoice0001");
  assert.equal(w.rows.get("VoiceAAAA1").asleep, false);
  assert.ok(w.provider.has("NewVoice0001"));
});

test("slots full: least recently used X5 voice sleeps, wanted one wakes", async () => {
  const w = world({
    slots: 2,
    voices: [
      { id: "VoiceOld01", used: 1, sample: `${USER}/VoiceOld01.mp3` },
      { id: "VoiceNew02", used: 5, sample: `${USER}/VoiceNew02.mp3` },
      { id: "VoiceWant3", asleep: true, sample: `${USER}/VoiceWant3.m4a` },
    ],
  });
  const live = await w.sleeper.ensureAwake(USER, "VoiceWant3");
  assert.equal(live, "NewVoice0001");
  assert.equal(w.rows.get("VoiceOld01").asleep, true, "oldest went to sleep");
  assert.equal(w.rows.get("VoiceNew02").asleep, false);
  assert.ok(!w.provider.has("VoiceOld01"));
  assert.equal(w.provider.size, 2);
});

test("old voice without a sample is recorded before it sleeps", async () => {
  const w = world({
    slots: 1,
    voices: [
      { id: "VoiceLegacy", used: 1 },
      { id: "VoiceWant3", asleep: true, sample: `${USER}/VoiceWant3.m4a` },
    ],
  });
  await w.sleeper.ensureAwake(USER, "VoiceWant3");
  assert.deepEqual(w.captured, ["VoiceLegacy"]);
  assert.equal(w.rows.get("VoiceLegacy").sample, `${USER}/VoiceLegacy.mp3`);
  assert.ok(w.stored.has(`${USER}/VoiceLegacy.mp3`));
  assert.equal(w.rows.get("VoiceLegacy").asleep, true);
  // и сам потом просыпается из этой записи
  w.rows.get("VoiceWant3").used = 0;
  assert.match(await w.sleeper.ensureAwake(USER, "VoiceLegacy"), /^NewVoice/);
});

test("nothing to evict: slots-full error goes up (caller refunds)", async () => {
  const w = world({
    slots: 1,
    voices: [{
      id: "VoiceWant3",
      asleep: true,
      sample: `${USER}/VoiceWant3.m4a`,
    }],
  });
  w.provider.add("ForeignAccountVoice");
  await assert.rejects(
    w.sleeper.ensureAwake(USER, "VoiceWant3"),
    (e) => e.code === "elevenlabs_voice_slots_full",
  );
  assert.ok(w.provider.has("ForeignAccountVoice"), "non-X5 voices untouched");
});

test("parallel wake: the extra clone is deleted, existing id is used", async () => {
  const w = world({
    slots: 5,
    voices: [{
      id: "VoiceWant3",
      asleep: true,
      sample: `${USER}/VoiceWant3.m4a`,
    }],
  });
  const original = w.client.clone.bind(w.client);
  w.client.clone = async (args) => {
    const made = await original(args);
    // пока мы клонировали, другой запрос уже разбудил голос
    const r = w.rows.get("VoiceWant3");
    if (r.asleep) {
      r.asleep = false;
      r.live = "OtherWake99";
      w.provider.add("OtherWake99");
    }
    return made;
  };
  assert.equal(await w.sleeper.ensureAwake(USER, "VoiceWant3"), "OtherWake99");
  assert.ok(!w.provider.has("NewVoice0001"));
});

test("provider refuses delete: voice is marked awake again", async () => {
  const w = world({
    slots: 1,
    voices: [
      { id: "VoiceOld01", used: 1, sample: `${USER}/VoiceOld01.mp3` },
      { id: "VoiceWant3", asleep: true, sample: `${USER}/VoiceWant3.m4a` },
    ],
  });
  w.client.deleteVoice = async () => {
    throw new Error("down");
  };
  await assert.rejects(w.sleeper.ensureAwake(USER, "VoiceWant3"));
  assert.equal(w.rows.get("VoiceOld01").asleep, false);
  assert.equal(w.rows.get("VoiceOld01").live, "VoiceOld01");
});

test("sample path and type helpers match the DB check", () => {
  const path = voiceSamplePath(USER, "VoiceAAAA1", "audio/x-m4a");
  assert.match(
    path,
    /^[0-9a-f-]{36}\/[A-Za-z0-9]{8,40}\.(mp3|m4a|wav|webm|ogg)$/,
  );
  assert.equal(sampleType(path), "audio/mp4");
  assert.equal(sampleType(`${USER}/x.webm`), "audio/webm");
});

// ── Хранилище записей: Supabase (как было) и Bunny по флагу ──

const SUPABASE = "https://project.supabase.co";
const OBJECTS = `${SUPABASE}/storage/v1/object`;
const BUNNY = "https://storage.bunnycdn.com/x5-generations/voice-samples";
const SAMPLE = `${USER}/VoiceAAAA1.mp3`;
const BUNNY_ENV = {
  BUNNY_STORAGE_ZONE: "x5-generations",
  BUNNY_STORAGE_KEY: "storage-password",
  BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
  BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
  BUNNY_STORAGE_TOKEN_KEY: "token-key",
};
const VOICE_ON = {
  ...BUNNY_ENV,
  GENERATION_STORAGE: "bunny",
  GENERATION_STORAGE_BUNNY_BUCKETS: "image-generation-results,voice-samples",
};

// Две «облачные» папки в памяти; bunnyDown — Bunny отвечает 500 на всё.
function sampleStore({ env = {}, supabase = [], bunny = [], bunnyDown } = {}) {
  const inSupabase = new Map(supabase.map((p) => [p, Uint8Array.of(1, 2)]));
  const inBunny = new Map(bunny.map((p) => [p, Uint8Array.of(3, 4)]));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const href = String(url);
    calls.push(`${method} ${href}`);
    if (href.startsWith(`${BUNNY}/`)) {
      if (bunnyDown) return new Response("", { status: 500 });
      const key = href.slice(BUNNY.length + 1);
      if (method === "PUT") {
        inBunny.set(key, new Uint8Array(init.body));
        return new Response("", { status: 201 });
      }
      if (method === "DELETE") {
        const had = inBunny.delete(key);
        return new Response("", { status: had ? 200 : 404 });
      }
      const bytes = inBunny.get(key);
      return bytes ? new Response(bytes) : new Response("", { status: 404 });
    }
    if (href === `${OBJECTS}/voice-samples` && method === "DELETE") {
      for (const p of JSON.parse(init.body).prefixes) inSupabase.delete(p);
      return Response.json([]);
    }
    if (href.startsWith(`${OBJECTS}/authenticated/voice-samples/`)) {
      const bytes = inSupabase.get(href.split("/voice-samples/")[1]);
      return bytes ? new Response(bytes) : new Response("", { status: 404 });
    }
    if (href.startsWith(`${OBJECTS}/voice-samples/`) && method === "POST") {
      inSupabase.set(href.split("/voice-samples/")[1], init.body);
      return Response.json({});
    }
    return new Response("unexpected", { status: 500 });
  };
  const storage = new VoiceSampleStorage({
    supabaseURL: SUPABASE,
    serviceRoleKey: "service-key",
    fetchImpl,
    generationStorage: () => readGenerationStorage((name) => env[name]),
  });
  return { storage, calls, inSupabase, inBunny };
}

const bytesOf = (data) => [...data];

test("samples: flag off — only Supabase, same requests as before Bunny", async () => {
  // Секреты Bunny есть (картинки уже там), voice-samples в списке нет.
  for (const env of [{}, { ...BUNNY_ENV, GENERATION_STORAGE: "bunny" }]) {
    const s = sampleStore({ env });
    await s.storage.upload(SAMPLE, Uint8Array.of(9), "audio/mpeg");
    assert.deepEqual(bytesOf(await s.storage.download(SAMPLE)), [9]);
    await s.storage.remove(SAMPLE);
    assert.equal(s.inSupabase.size, 0);
    assert.deepEqual(s.calls, [
      `POST ${OBJECTS}/voice-samples/${SAMPLE}`,
      `GET ${OBJECTS}/authenticated/voice-samples/${SAMPLE}`,
      `DELETE ${OBJECTS}/voice-samples`,
    ]);
  }
  // Конструктор без generationStorage — тоже только Supabase.
  const calls = [];
  const plain = new VoiceSampleStorage({
    supabaseURL: SUPABASE,
    serviceRoleKey: "k",
    fetchImpl: async (url, init = {}) => {
      calls.push(`${init.method || "GET"} ${url}`);
      return Response.json({});
    },
  });
  await plain.upload(SAMPLE, Uint8Array.of(1), "audio/mpeg");
  assert.deepEqual(calls, [`POST ${OBJECTS}/voice-samples/${SAMPLE}`]);
});

test("samples: flag on — new recording goes to Bunny only, with checksum", async () => {
  const s = sampleStore({ env: VOICE_ON });
  const calls = [];
  const original = s.storage.fetchImpl;
  s.storage.fetchImpl = async (url, init = {}) => {
    calls.push(init.headers || {});
    return original(url, init);
  };
  await s.storage.upload(SAMPLE, Uint8Array.of(7, 7), "audio/mpeg");
  assert.deepEqual(s.calls, [`PUT ${BUNNY}/${SAMPLE}`]);
  assert.deepEqual(bytesOf(s.inBunny.get(SAMPLE)), [7, 7]);
  assert.equal(s.inSupabase.size, 0);
  assert.match(calls[0].Checksum, /^[0-9A-F]{64}$/);
  assert.equal(calls[0].AccessKey, "storage-password");
});

test("samples: Bunny refuses the upload — recording is kept in Supabase", async () => {
  const s = sampleStore({ env: VOICE_ON, bunnyDown: true });
  await s.storage.upload(SAMPLE, Uint8Array.of(5), "audio/mpeg");
  assert.deepEqual(s.calls, [
    `PUT ${BUNNY}/${SAMPLE}`,
    `POST ${OBJECTS}/voice-samples/${SAMPLE}`,
  ]);
  assert.equal(s.inSupabase.has(SAMPLE), true);
});

test("samples: download reads Bunny first, old recordings from Supabase", async () => {
  const fresh = sampleStore({ env: VOICE_ON, bunny: [SAMPLE] });
  assert.deepEqual(bytesOf(await fresh.storage.download(SAMPLE)), [3, 4]);
  assert.deepEqual(fresh.calls, [`GET ${BUNNY}/${SAMPLE}`]);

  const old = sampleStore({ env: VOICE_ON, supabase: [SAMPLE] });
  assert.deepEqual(bytesOf(await old.storage.download(SAMPLE)), [1, 2]);
  assert.deepEqual(old.calls, [
    `GET ${BUNNY}/${SAMPLE}`,
    `GET ${OBJECTS}/authenticated/voice-samples/${SAMPLE}`,
  ]);

  const down = sampleStore({ env: VOICE_ON, supabase: [SAMPLE], bunnyDown: 1 });
  assert.deepEqual(bytesOf(await down.storage.download(SAMPLE)), [1, 2]);

  const none = sampleStore({ env: VOICE_ON });
  await assert.rejects(none.storage.download(SAMPLE), /sample_missing/);
});

test("samples: remove deletes from both places, Bunny errors do not throw", async () => {
  const both = sampleStore({
    env: VOICE_ON,
    supabase: [SAMPLE],
    bunny: [SAMPLE],
  });
  await both.storage.remove(SAMPLE);
  assert.equal(both.inBunny.size, 0);
  assert.equal(both.inSupabase.size, 0);

  const down = sampleStore({ env: VOICE_ON, supabase: [SAMPLE], bunnyDown: 1 });
  await down.storage.remove(SAMPLE);
  assert.equal(down.inSupabase.size, 0);
  assert.deepEqual(down.calls, [
    `DELETE ${BUNNY}/${SAMPLE}`,
    `DELETE ${OBJECTS}/voice-samples`,
  ]);
});
