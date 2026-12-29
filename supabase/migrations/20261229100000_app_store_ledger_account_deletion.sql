-- Подписчик App Store может удалить аккаунт.
--
-- Было: журналы уведомлений Apple запрещают любое удаление строк. При удалении
-- аккаунта база каскадом удаляет и его строки журнала, триггер это запрещает, и
-- удаление падает целиком (app_store_notification_events_append_only).
--
-- Стало: строку журнала можно удалить, только когда аккаунта уже нет в auth.users,
-- то есть каскадом от его удаления. Пока человек есть, удаление запрещено, как и
-- раньше. Изменение строк запрещено всегда.
--
-- Платёжный след для возвратов и сверки остаётся в закрытой таблице
-- app_store_deleted_account_ledger: без user_id и app_account_token.
--
-- Не зависит от 20261229090000_account_deletion_files.sql: ставится и откатывается
-- отдельно, в любом порядке.
-- Откат: supabase/rollback/20261229100000_app_store_ledger_account_deletion.rollback.sql

begin;

create table if not exists public.app_store_deleted_account_ledger (
  id bigint generated always as identity primary key,
  -- из какого журнала: notification, lifecycle, grant_adjustment
  source text not null,
  -- вид уведомления Apple; у grant_adjustment его нет
  notification_type text,
  environment text not null,
  transaction_id text not null,
  original_transaction_id text,
  product_id text not null,
  purchase_date timestamptz,
  expires_date timestamptz,
  revocation_date timestamptz,
  notification_signed_date timestamptz,
  credits_affected integer,
  credits_delta integer,
  recorded_at timestamptz not null,
  archived_at timestamptz not null default now()
);
create index if not exists app_store_deleted_account_ledger_transaction_idx
  on public.app_store_deleted_account_ledger (environment, transaction_id);

alter table public.app_store_deleted_account_ledger enable row level security;
revoke all on table public.app_store_deleted_account_ledger
  from public, anon, authenticated, service_role;
grant select on table public.app_store_deleted_account_ledger to service_role;

-- Одна функция стоит на трёх журналах, столбцы у них разные: берём их через jsonb,
-- отсутствующий столбец даёт null.
create or replace function public.x5_reject_app_store_notification_event_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row jsonb;
begin
  if tg_op = 'DELETE'
     and not exists (
       select 1 from auth.users as account where account.id = old.user_id
     ) then
    v_row := to_jsonb(old);
    insert into public.app_store_deleted_account_ledger (
      source, notification_type, environment, transaction_id,
      original_transaction_id, product_id, purchase_date, expires_date,
      revocation_date, notification_signed_date, credits_affected,
      credits_delta, recorded_at
    )
    values (
      case tg_table_name
        when 'app_store_server_notification_events' then 'notification'
        when 'app_store_verified_lifecycle_events' then 'lifecycle'
        else 'grant_adjustment'
      end,
      v_row ->> 'notification_type',
      v_row ->> 'environment',
      v_row ->> 'transaction_id',
      v_row ->> 'original_transaction_id',
      v_row ->> 'product_id',
      (v_row ->> 'purchase_date')::timestamptz,
      (v_row ->> 'expires_date')::timestamptz,
      (v_row ->> 'revocation_date')::timestamptz,
      (v_row ->> 'notification_signed_date')::timestamptz,
      coalesce(v_row ->> 'credits_affected', v_row ->> 'credits_withheld')::integer,
      (v_row ->> 'credits_delta')::integer,
      (v_row ->> 'created_at')::timestamptz
    );
    return old;
  end if;

  raise exception using errcode = '22023',
    message = 'app_store_notification_events_append_only';
end;
$function$;

commit;
