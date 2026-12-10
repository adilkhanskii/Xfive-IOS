// Контракт миграции этапа 2б (голос/видео → Bunny ночью): только чтение
// storage.objects, только service_role, свой секрет для pg_cron, откат есть.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const migrationNames = fs.readdirSync(path.join(root, "supabase", "migrations"))
  .filter((name) => name.endsWith("_generation_storage_age_out.sql"));
const migration = fs.readFileSync(
  path.join(root, "supabase", "migrations", migrationNames[0] || "missing"),
  "utf8",
);
const rollback = fs.readFileSync(
  path.join(
    root,
    "supabase",
    "rollback",
    "20261211120000_generation_storage_age_out.rollback.sql",
  ),
  "utf8",
);
const handler = fs.readFileSync(
  path.join(
    root,
    "supabase",
    "functions",
    "migrate-generation-storage",
    "handler.mjs",
  ),
  "utf8",
);

const functionBody = (name) =>
  migration.match(
    new RegExp(
      `create or replace function public\\.${name}\\(([\\s\\S]*?)\\$function\\$;`,
      "i",
    ),
  )?.[1] || "";

test("age-out migration is present exactly once and changes no table or data", () => {
  assert.deepEqual(migrationNames, [
    "20261211120000_generation_storage_age_out.sql",
  ]);
  const code = migration.replace(/--.*$/gm, "");
  assert.doesNotMatch(
    code,
    /\b(alter|drop|truncate)\s+table\b|\bdelete\s+from\b|\bupdate\s+public\./i,
  );
});

test("copies lookup is read-only, voice/video only and service_role only", () => {
  const lookup = functionBody("generation_storage_supabase_copies");
  assert.match(lookup, /security definer/i);
  assert.match(lookup, /set search_path = ''/i);
  assert.match(lookup, /\bstable\b/i);
  assert.match(lookup, /service_role_required/);
  assert.match(
    lookup,
    /p_buckets <@ array\['voice-generation-results', 'video-generation-results'\]/,
  );
  assert.match(lookup, /join storage\.objects as object/i);
  assert.match(lookup, /p_limit > 200/);
  assert.match(
    migration,
    /revoke all on function public\.generation_storage_supabase_copies\(\s*text\[\], timestamptz, uuid, integer\s*\) from public, anon, authenticated, service_role;/i,
  );
  assert.match(
    migration,
    /grant execute on function public\.generation_storage_supabase_copies\(\s*text\[\], timestamptz, uuid, integer\s*\) to service_role;/i,
  );
});

test("nightly job uses its own Vault secret, is off without it and never sends service_role", () => {
  const enqueue = functionBody("enqueue_generation_storage_age_out");
  assert.match(enqueue, /session_user <> 'postgres'/);
  assert.match(enqueue, /name = 'x5_generation_storage_cron_secret'/);
  assert.match(enqueue, /if v_secret_count = 0 then\s+return null;/);
  assert.match(enqueue, /length\(pg_catalog\.btrim\(v_secret\)\) < 32/);
  assert.match(enqueue, /functions\/v1\/migrate-generation-storage'/);
  assert.match(enqueue, /'X-X5-Reconcile-Secret', v_secret/);
  assert.doesNotMatch(enqueue, /'Authorization'|'apikey'|service_role_key/);
  assert.match(
    migration,
    /grant execute on function public\.enqueue_generation_storage_age_out\(\)\s+to postgres;/i,
  );
  assert.match(
    migration,
    /cron\.schedule\(\s*'x5-generation-storage-age-out',\s*'30 21 \* \* \*',\s*'select public\.enqueue_generation_storage_age_out\(\);'/,
  );
  // Функция ждёт этот же секрет из своего окружения.
  assert.match(handler, /"X-X5-Reconcile-Secret"/);
  assert.match(handler, /"GENERATION_STORAGE_CRON_SECRET"/);
  assert.match(handler, /"GENERATION_STORAGE_DELETE_SUPABASE_COPY"/);
});

test("rollback unschedules the job and drops both functions", () => {
  assert.match(rollback, /cron\.unschedule\('x5-generation-storage-age-out'\)/);
  assert.match(
    rollback,
    /drop function if exists public\.enqueue_generation_storage_age_out\(\);/,
  );
  assert.match(
    rollback,
    /drop function if exists public\.generation_storage_supabase_copies\(\s*text\[\], timestamptz, uuid, integer\s*\);/,
  );
});
