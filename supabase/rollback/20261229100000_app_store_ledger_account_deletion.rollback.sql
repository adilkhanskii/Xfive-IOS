-- Откат 20261229100000: журналы Apple снова запрещают любое удаление, и подписчик
-- снова не сможет удалить аккаунт. Таблицу app_store_deleted_account_ledger не
-- удаляем: в ней платёжный след уже удалённых аккаунтов.
begin;

create or replace function public.x5_reject_app_store_notification_event_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  raise exception using errcode = '22023',
    message = 'app_store_notification_events_append_only';
end;
$function$;

commit;
