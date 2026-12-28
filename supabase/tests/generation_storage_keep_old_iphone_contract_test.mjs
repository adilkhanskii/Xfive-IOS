// Контракт миграции 20261228130000: ночное удаление копий голоса и видео не
// трогает людей со старым iPhone (до сборки 276), остальное — как было.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const read = (...parts) =>
  fs.readFileSync(path.join(root, "supabase", ...parts), "utf8");
const lookup = (sql) =>
  sql.match(
    /create or replace function public\.generation_storage_supabase_copies\([\s\S]*?\$function\$;/,
  )?.[0] || "";
const name = "20261228130000_generation_storage_keep_old_iphone";
const migration = read("migrations", `${name}.sql`);
const rollback = read("rollback", `${name}.rollback.sql`);
const original = read(
  "migrations",
  "20261211120000_generation_storage_age_out.sql",
);

test("only the read-only lookup changes: no tables, data or cron", () => {
  const code = migration.replace(/--.*$/gm, "");
  assert.doesNotMatch(
    code,
    /\b(alter|drop|truncate)\s+table\b|\bdelete\s+from\b|\bupdate\s+\w+\.|\binsert\s+into\b|\bcron\./i,
  );
  assert.equal((code.match(/create or replace function/gi) || []).length, 1);
  assert.match(lookup(migration), /\bstable\b/);
  assert.match(lookup(migration), /service_role_required/);
  assert.match(
    migration,
    /revoke all on function public\.generation_storage_supabase_copies\([\s\S]*?from public, anon, authenticated, service_role;/,
  );
});

test("copies of owners on an old, second or unknown iPhone are kept", () => {
  const sql = lookup(migration);
  assert.match(sql, /order by iphone\.seen_at desc nulls last\s+limit 1/);
  assert.match(sql, /registration_platform = 'ios' then 0 else 276 end/);
  assert.match(sql, /\) >= 276/);
  assert.match(sql, /and not exists \([\s\S]*?< 276[\s\S]*?interval '14 days'/);
});

test("everything else in the lookup is the original, rollback restores it", () => {
  assert.equal(lookup(rollback), lookup(original));
  const lines = new Set(lookup(migration).split("\n"));
  const lost = lookup(original).split("\n").filter((line) => !lines.has(line));
  assert.deepEqual(lost, []);
});
