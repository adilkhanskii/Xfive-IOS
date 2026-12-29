// deno-lint-ignore-file require-await
import assert from "node:assert/strict";
import test from "node:test";

import {
  createAccountDeletionCleanupHandler,
  deleteAccountFiles,
  deleteBunnyUserFolders,
} from "./handler.mjs";
import { readGenerationStorage } from "../_shared/generation-storage.mjs";

const gone = "11111111-1111-4111-8111-111111111111";
const stays = "22222222-2222-4222-8222-222222222222";
const video = "33333333-3333-4333-8333-333333333333";
const secret = "s".repeat(64);

function request(value = secret, query = "") {
  return new Request(`https://example.test/account-deletion-cleanup${query}`, {
    method: "POST",
    headers: { "X-Account-Deletion-Secret": value },
  });
}

/** Поддельные база и хранилища на двух людей: удалён только первый. */
function world({ jobs = [gone], fail = {} } = {}) {
  const queue = [...jobs];
  const w = {
    files: new Map([
      [`avatars/${gone}/1.jpg`, gone],
      [`portfolio/${gone}/2.jpg`, gone],
      [`chat-media/${gone}_${stays}/3.jpg`, gone],
      [`avatars/${stays}/1.jpg`, stays],
      [`chat-media/${gone}_${stays}/4.jpg`, stays],
    ]),
    bunny: new Set([gone, stays]),
    videos: new Set([video]),
    recorded: [],
    released: [],
  };
  w.deps = {
    cronSecret: secret,
    claimJob: async () =>
      queue.length
        ? { status: "claimed", user_id: queue.shift() }
        : { status: "empty" },
    listFiles: async ({ p_user_id }) => {
      if (p_user_id === stays) return { status: "account_exists" };
      return {
        status: "ok",
        files: [...w.files].filter(([, owner]) => owner === p_user_id).map(
          ([key]) => ({
            bucket: key.slice(0, key.indexOf("/")),
            name: key.slice(key.indexOf("/") + 1),
          }),
        ),
        kept: 0,
        stream_video_ids: [...w.videos],
        next: null,
      };
    },
    deletePaths: async (bucket, names) => {
      if (fail.storage) throw new Error("account_deletion_storage_failed_500");
      for (const name of names) w.files.delete(`${bucket}/${name}`);
    },
    deleteStreamVideo: async (id) => w.videos.delete(id),
    deleteBunnyUserFiles: async (id) => {
      if (fail.bunny) throw new Error("generation_bunny_delete_failed_500");
      w.bunny.delete(id);
    },
    recordCleanupPass: async (parameters) => {
      w.recorded.push(parameters);
      return { status: "scheduled" };
    },
    releaseJob: async (parameters) => {
      w.released.push(parameters);
      return { status: "released" };
    },
  };
  return w;
}
const run = (w) => createAccountDeletionCleanupHandler(w.deps)(request());

test("two people, one deleted: only the deleted person's files go", async () => {
  const w = world();
  const response = await run(w);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    processed: 1,
    deleted: 3,
    kept: 0,
    failed: 0,
  });
  assert.deepEqual([...w.files.values()], [stays, stays]);
  assert.deepEqual([...w.bunny], [stays]);
  assert.equal(w.videos.size, 0);
  assert.equal(w.recorded[0].p_deleted_count, 3);
});

test("a living account in the queue: nothing is deleted anywhere", async () => {
  const w = world({ jobs: [stays] });
  const body = await (await run(w)).json();
  assert.equal(body.failed, 1);
  assert.equal(w.files.size, 5);
  assert.equal(w.bunny.size, 2);
  assert.equal(w.videos.size, 1);
  assert.equal(
    w.released[0].p_error_code,
    "account_deletion_list_account_exists",
  );
});

test("storage or Bunny failure keeps the job for a retry", async () => {
  for (const fail of [{ storage: true }, { bunny: true }]) {
    const w = world({ fail });
    const response = await run(w);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, false);
    assert.equal(w.recorded.length, 0);
    assert.match(w.released[0].p_error_code, /failed_500$/);
  }
});

test("one failing person does not block the others", async () => {
  const w = world({ jobs: [stays, gone] });
  const body = await (await run(w)).json();
  assert.equal(body.processed, 2);
  assert.equal(body.failed, 1);
  assert.equal(w.recorded[0].p_user_id, gone);
});

test("a foreign personal folder in the list stops before any deletion", async () => {
  let deletes = 0;
  for (const bucket of ["avatars", "portfolio", "voice-generation-results"]) {
    await assert.rejects(
      deleteAccountFiles({
        userID: gone,
        deps: {
          listFiles: async () => ({
            status: "ok",
            files: [{ bucket, name: `${stays}/1.jpg` }],
            stream_video_ids: [],
          }),
          deletePaths: async () => deletes += 1,
        },
      }),
      /foreign_path/,
    );
  }
  assert.equal(deletes, 0);
});

test("pages are followed to the end and Bunny is cleaned once", async () => {
  const names = Array.from({ length: 45 }, (_, i) => `${gone}/${100 + i}.jpg`);
  const deleted = [];
  let bunny = 0;
  const result = await deleteAccountFiles({
    userID: gone,
    deps: {
      listFiles: async ({ p_after, p_limit }) => {
        const start = p_after ? names.indexOf(p_after.slice(8)) + 1 : 0;
        const page = names.slice(start, start + p_limit);
        return {
          status: "ok",
          files: page.map((name) => ({ bucket: "avatars", name })),
          kept: 0,
          stream_video_ids: [],
          next: page.length === p_limit ? `avatars/${page.at(-1)}` : null,
        };
      },
      deletePaths: async (_bucket, paths) => deleted.push(...paths),
      deleteBunnyUserFiles: async () => bunny += 1,
    },
  });
  assert.equal(result.deleted, 45);
  assert.deepEqual(deleted, names);
  assert.equal(bunny, 1);
});

test("wrong secret never claims a job; health needs no database", async () => {
  let claims = 0;
  const handler = createAccountDeletionCleanupHandler({
    cronSecret: secret,
    claimJob: async () => claims += 1,
  });
  assert.equal((await handler(request("wrong"))).status, 401);
  const health = await handler(request(secret, "?health=1"));
  assert.equal((await health.json()).healthy, true);
  assert.equal(claims, 0);
});

test("Bunny folders: one recursive DELETE per bucket, nothing without secrets", async () => {
  const urls = [];
  const fetchImpl = async (url, init = {}) => {
    urls.push(`${init.method} ${url}`);
    return new Response("", { status: urls.length === 1 ? 404 : 200 });
  };
  const storage = readGenerationStorage((name) =>
    ({
      BUNNY_STORAGE_ZONE: "x5-generations",
      BUNNY_STORAGE_KEY: "storage-password",
      BUNNY_STORAGE_HOST: "storage.bunnycdn.com",
      BUNNY_STORAGE_CDN_HOST: "x5-generations.b-cdn.net",
      BUNNY_STORAGE_TOKEN_KEY: "token-key",
    })[name]
  );
  const count = await deleteBunnyUserFolders({
    storage,
    userID: gone.toUpperCase(),
    fetchImpl,
  });
  assert.equal(count, 4);
  const zone = "https://storage.bunnycdn.com/x5-generations";
  assert.deepEqual(urls, [
    `DELETE ${zone}/image-generation-results/${gone}/`,
    `DELETE ${zone}/voice-generation-results/${gone}/`,
    `DELETE ${zone}/video-generation-results/${gone}/`,
    `DELETE ${zone}/voice-samples/${gone}/`,
  ]);

  urls.length = 0;
  const off = readGenerationStorage(() => "");
  assert.equal(
    await deleteBunnyUserFolders({ storage: off, userID: gone, fetchImpl }),
    0,
  );
  assert.deepEqual(urls, []);
  await assert.rejects(
    deleteBunnyUserFolders({ storage, userID: "../x", fetchImpl }),
    /account_deletion_user_invalid/,
  );
  assert.deepEqual(urls, []);
});
