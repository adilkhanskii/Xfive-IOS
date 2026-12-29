// Договор миграции 20261229100000. Поведение проверяет SQL-тест на копии базы:
// 20261229_app_store_ledger_account_deletion_test.sql.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (file) =>
  fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
    .replace(/^\s*--.*$/gm, "");
const migration = read(
  "migrations/20261229100000_app_store_ledger_account_deletion.sql",
);
const rollback = read(
  "rollback/20261229100000_app_store_ledger_account_deletion.rollback.sql",
);

test("ledger rows go only after the account itself is gone", () => {
  assert.match(
    migration,
    /tg_op = 'DELETE'\s+and not exists \(\s*select 1 from auth\.users as account where account\.id = old\.user_id/,
  );
  assert.match(migration, /app_store_notification_events_append_only/);
  assert.doesNotMatch(migration, /tg_op = 'UPDATE'|disable trigger/i);
});

test("the payment trace has no identity and is closed", () => {
  const table = migration.match(/create table[\s\S]*?\n\);/)?.[0] || "";
  assert.match(table, /original_transaction_id/);
  assert.doesNotMatch(table, /user_id|app_account_token|email/);
  assert.match(
    migration,
    /revoke all on table public\.app_store_deleted_account_ledger\s+from public, anon, authenticated, service_role;\s+grant select on table public\.app_store_deleted_account_ledger to service_role;/,
  );
});

test("the migration stands alone and rollback only restores the function", () => {
  assert.doesNotMatch(migration, /delete_own_account|account_deletion_jobs/);
  assert.match(
    rollback.trim(),
    /^begin;\s+create or replace function public\.x5_reject_app_store_notification_event_mutation\(\)[\s\S]*?\$function\$;\s+commit;$/,
  );
  assert.match(rollback, /app_store_notification_events_append_only/);
});
