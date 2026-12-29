-- Подписчик с полным набором строк App Store удаляет аккаунт. Запускать на копии
-- базы с применённой 20261229100000. В конце rollback.
begin;

insert into auth.users (id, email) values
  ('aaaaaaaa-0000-4000-8000-000000000011', 'subscriber@test.local'),
  ('bbbbbbbb-0000-4000-8000-000000000012', 'other@test.local');
insert into public.profiles (id, name) values
  ('aaaaaaaa-0000-4000-8000-000000000011', 'Subscriber'),
  ('bbbbbbbb-0000-4000-8000-000000000012', 'Other')
on conflict (id) do nothing;

-- покупки, владение, возврат с удержанием и события подписки у обоих
insert into public.app_store_entitlement_owners (original_transaction_id, user_id)
select 'T-SUB-' || n, id from (values
  (1, 'aaaaaaaa-0000-4000-8000-000000000011'::uuid),
  (2, 'bbbbbbbb-0000-4000-8000-000000000012'::uuid)) as person(n, id);
insert into public.app_store_transactions (
  transaction_id, original_transaction_id, user_id, product_id, environment,
  app_account_token, purchase_date, expires_date, signed_date, credits_granted,
  is_verified_product
)
select 'T-SUB-' || n, 'T-SUB-' || n, id, 'com.x5studio.app.verified.monthly',
       'Production', id, now() - interval '5 days', now() + interval '25 days',
       now() - interval '5 days', 0, true
  from (values
    (1, 'aaaaaaaa-0000-4000-8000-000000000011'::uuid),
    (2, 'bbbbbbbb-0000-4000-8000-000000000012'::uuid)) as person(n, id);
insert into public.app_store_server_notification_events (
  event_id, notification_type, notification_signed_date, transaction_signed_date,
  environment, transaction_id, original_transaction_id, user_id, product_id,
  app_account_token, purchase_date, revocation_date, revocation_percentage,
  quantity, applied, resulting_revocation_percentage, credits_affected,
  pending_credits_affected, credits_delta, legacy_binding_used
)
select ('eeeeeeee-0000-4000-8000-00000000000' || n)::uuid, 'REFUND', now(), now(),
       'Production', 'T-CR-' || n, 'T-CR-' || n, id, 'com.x5studio.app.credits.1000',
       id, now() - interval '5 days', now(), 100000, 1, true, 100000, 1000, 0, -1000,
       false
  from (values
    (1, 'aaaaaaaa-0000-4000-8000-000000000011'::uuid),
    (2, 'bbbbbbbb-0000-4000-8000-000000000012'::uuid)) as person(n, id);
insert into public.app_store_server_notification_state (
  environment, transaction_id, original_transaction_id, user_id, product_id,
  app_account_token, purchase_date, quantity, last_event_id,
  last_notification_type, last_notification_signed_date,
  last_transaction_signed_date, active, revocation_percentage, credits_withheld,
  pending_credits_withheld, legacy_binding_used
)
select environment, transaction_id, original_transaction_id, user_id, product_id,
       app_account_token, purchase_date, 1, event_id, 'REFUND', now(), now(), true,
       100000, 1000, 0, false
  from public.app_store_server_notification_events
 where transaction_id in ('T-CR-1', 'T-CR-2');
insert into public.app_store_server_notification_grant_adjustments (
  environment, transaction_id, event_id, user_id, product_id, credits_withheld,
  credits_delta
)
select environment, transaction_id, event_id, user_id, product_id, 1000, -1000
  from public.app_store_server_notification_events
 where transaction_id in ('T-CR-1', 'T-CR-2');
insert into public.app_store_verified_lifecycle_events (
  event_id, notification_type, notification_signed_date, transaction_signed_date,
  renewal_signed_date, environment, transaction_id, original_transaction_id,
  user_id, product_id, app_account_token, purchase_date, expires_date,
  auto_renew_status, applied, result_status, legacy_binding_used
)
select ('ffffffff-0000-4000-8000-00000000000' || n)::uuid, 'SUBSCRIBED', now(), now(),
       now(), 'Production', 'T-SUB-' || n, 'T-SUB-' || n, id,
       'com.x5studio.app.verified.monthly', id, now() - interval '5 days',
       now() + interval '25 days', 1, true, 'applied', false
  from (values
    (1, 'aaaaaaaa-0000-4000-8000-000000000011'::uuid),
    (2, 'bbbbbbbb-0000-4000-8000-000000000012'::uuid)) as person(n, id);

do $test$
declare
  v_gone constant uuid := 'aaaaaaaa-0000-4000-8000-000000000011';
  v_stays constant uuid := 'bbbbbbbb-0000-4000-8000-000000000012';
  v_table text;
  v_action text;
  v_message text;
  v_before bigint;
begin
  select count(*) into v_before from public.app_store_deleted_account_ledger;

  -- живой человек: ни удалить, ни изменить
  foreach v_table in array array[
    'app_store_server_notification_events',
    'app_store_server_notification_grant_adjustments',
    'app_store_verified_lifecycle_events'
  ] loop
    foreach v_action in array array[
      'delete from public.%I where user_id = $1',
      'update public.%I set created_at = now() where user_id = $1'
    ] loop
      v_message := null;
      begin
        execute format(v_action, v_table) using v_gone;
      exception when others then
        v_message := sqlerrm;
      end;
      if v_message is distinct from 'app_store_notification_events_append_only' then
        raise exception 'living_row_not_protected: % / % / %', v_table, v_action, v_message;
      end if;
    end loop;
  end loop;

  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', v_gone, 'role', 'authenticated')::text, true);
  perform public.delete_own_account();
  perform set_config('request.jwt.claims', '', true);

  if exists (select 1 from auth.users where id = v_gone) then
    raise exception 'account_not_deleted';
  end if;
  foreach v_table in array array[
    'app_store_server_notification_events',
    'app_store_server_notification_grant_adjustments',
    'app_store_verified_lifecycle_events',
    'app_store_server_notification_state',
    'app_store_transactions',
    'app_store_entitlement_owners'
  ] loop
    execute format('select count(*)::text from public.%I where user_id = $1', v_table)
      into v_message using v_gone;
    if v_message <> '0' then raise exception 'rows_left: %', v_table; end if;
    execute format('select count(*)::text from public.%I where user_id = $1', v_table)
      into v_message using v_stays;
    if v_message <> '1' then raise exception 'other_person_touched: %', v_table; end if;
  end loop;

  -- след: по строке из каждого журнала, с кредитами, без привязки к человеку
  if (select count(*) from public.app_store_deleted_account_ledger) <> v_before + 3
     or not exists (
       select 1 from public.app_store_deleted_account_ledger
        where source = 'notification' and notification_type = 'REFUND'
          and transaction_id = 'T-CR-1' and original_transaction_id = 'T-CR-1'
          and product_id = 'com.x5studio.app.credits.1000'
          and purchase_date is not null and revocation_date is not null
          and credits_affected = 1000 and credits_delta = -1000)
     or not exists (
       select 1 from public.app_store_deleted_account_ledger
        where source = 'grant_adjustment' and transaction_id = 'T-CR-1'
          and credits_affected = 1000 and credits_delta = -1000)
     or not exists (
       select 1 from public.app_store_deleted_account_ledger
        where source = 'lifecycle' and notification_type = 'SUBSCRIBED'
          and transaction_id = 'T-SUB-1' and expires_date is not null) then
    raise exception 'trace_wrong';
  end if;
  if exists (
    select 1 from public.app_store_deleted_account_ledger as trace
     where strpos(row_to_json(trace)::text, v_gone::text) > 0
  ) then
    raise exception 'trace_has_identity';
  end if;
end;
$test$;

-- закрыто для вошедших и гостей; служебной роли — только чтение
do $acl$
declare
  v_right text;
begin
  foreach v_right in array array['select', 'insert', 'update', 'delete', 'truncate'] loop
    if has_table_privilege('anon', 'public.app_store_deleted_account_ledger', v_right)
       or has_table_privilege('authenticated', 'public.app_store_deleted_account_ledger', v_right)
       or has_table_privilege('service_role', 'public.app_store_deleted_account_ledger', v_right)
          <> (v_right = 'select') then
      raise exception 'ledger_acl: %', v_right;
    end if;
  end loop;
end;
$acl$;

rollback;
