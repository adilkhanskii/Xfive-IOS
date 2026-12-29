// Договор миграции 20261229090000: поведение проверяет SQL-тест на копии базы
// (20261229_account_deletion_files_test.sql), здесь — то, что нельзя потерять правкой.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (file) =>
  fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const migration = read("migrations/20261229090000_account_deletion_files.sql");
const rollback = read(
  "rollback/20261229090000_account_deletion_files.rollback.sql",
);
const body = (sql, name) =>
  sql.match(
    new RegExp(`function public\\.${name}\\([\\s\\S]*?\\$function\\$;`, "i"),
  )?.[0] || "";

test("account rows go at once and storage is never called inside the deletion", () => {
  const sql = body(migration, "delete_own_account");
  assert.match(sql, /delete from auth\.users where id = uid/);
  assert.match(sql, /insert into public\.account_deletion_jobs/);
  assert.doesNotMatch(sql, /net\.http|storage\.objects/);
  // запись в очередь стоит до удаления строк: потом номера роликов уже не узнать
  assert.ok(
    sql.indexOf("insert into public.account_deletion_jobs") <
      sql.indexOf("x5_delete_eq_if_exists"),
  );
});

test("the list refuses living accounts and files that are still used", () => {
  const sql = body(migration, "list_account_deletion_files");
  assert.match(sql, /auth\.users[\s\S]*account_exists/);
  assert.match(sql, /file ->> 'key' <> all \(v_used\)/);
  assert.doesNotMatch(migration, /delete\s+from\s+storage\./i);
});

test("service functions are closed and the schedule is nightly", () => {
  for (
    const name of [
      "claim_account_deletion_job",
      "list_account_deletion_files",
      "record_account_deletion_cleanup_pass",
      "release_account_deletion_job",
      "enqueue_account_deletion_cleanup",
    ]
  ) {
    assert.match(
      migration,
      new RegExp(
        `revoke all on function public\\.${name}\\([^)]*\\)\\s+from public, anon, authenticated`,
      ),
    );
    assert.match(rollback, new RegExp(`drop function if exists public\\.${name}`));
  }
  assert.match(migration, /'\*\/5 21 \* \* \*'/);
  assert.match(rollback, /cron\.unschedule\('x5-account-deletion-cleanup'\)/);
});
