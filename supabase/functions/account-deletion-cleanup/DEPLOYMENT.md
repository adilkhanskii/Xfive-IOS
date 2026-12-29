# Файлы удалённых аккаунтов: выкладка

Аккаунт удаляется сразу (`delete_own_account()`), запись о нём ложится в
`account_deletion_jobs`. Ночью, 02:00–02:55 Астана, `pg_cron` зовёт эту функцию.
Она стирает файлы человека в Supabase Storage, его папки в Bunny Storage и ролики
портфолио в Bunny Stream. Сбой хранилища оставляет запись в очереди.

Секреты функции: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
`ACCOUNT_DELETION_CLEANUP_SECRET` (от 32 знаков), ключи Bunny — те же, что у
генерации и видео портфолио.

Порядок:

1. Придумать секрет от 32 знаков, записать в секреты функций как
   `ACCOUNT_DELETION_CLEANUP_SECRET`. В код и SQL его не писать.
2. `supabase functions deploy account-deletion-cleanup --no-verify-jwt`
3. POST `/functions/v1/account-deletion-cleanup?health=1` с заголовком
   `X-Account-Deletion-Secret` → `{"ok":true,"healthy":true}`.
4. Применить `20261229090000_account_deletion_files.sql`. С этой минуты очередь
   копится, но наружу ничего не уходит.
5. Включение: тот же секрет в Vault под именем
   `x5_account_deletion_cleanup_secret`.
6. Проверка: удалить тестовый аккаунт с аватаром. Через 2 часа и ближайшую ночь
   запись получает `completed`, аватар не открывается.

Выключить: убрать секрет из Vault. Откатить совсем:
`supabase/rollback/20261229090000_account_deletion_files.rollback.sql`. Стёртые
файлы откат не возвращает.

Застрявшие записи: `status = 'post_cleanup'` старше двух суток, причина в
`last_error`.

`20260726224500_account_deletion_voice_cleanup.sql` не применять: её заменяет
`20261229090000`.
