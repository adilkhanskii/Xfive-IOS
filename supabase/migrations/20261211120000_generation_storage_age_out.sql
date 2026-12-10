-- Этап 2б (Bunny): голос и видео старше N дней переезжают из Supabase Storage
-- в Bunny Storage ночной задачей. Только две новые функции и задача pg_cron;
-- таблицы и данные миграция не меняет.
--
-- 1) generation_storage_supabase_copies — строки generated_assets с меткой
--    bunny- (голос, видео), у которых копия ещё лежит в Supabase Storage.
--    Нужна migrate-generation-storage (mode "delete_copies"): копию удаляют
--    только после сверки размера и sha256 с Bunny и только при флаге функции
--    GENERATION_STORAGE_DELETE_SUPABASE_COPY. Только чтение, только service_role.
-- 2) enqueue_generation_storage_age_out + pg_cron 'x5-generation-storage-age-out'
--    каждую ночь в 21:30 UTC (02:30 Астана): POST в migrate-generation-storage
--    с секретом из Vault 'x5_generation_storage_cron_secret' (то же значение —
--    секрет функции GENERATION_STORAGE_CRON_SECRET). Пока секрета в Vault нет,
--    задача ничего не отправляет — выключено по умолчанию. Значения секрета в
--    этом файле нет.
--
-- Откат: supabase/rollback/20261211120000_generation_storage_age_out.rollback.sql

begin;

create or replace function public.generation_storage_supabase_copies(
  p_buckets text[],
  p_before timestamptz default null,
  p_after uuid default null,
  p_limit integer default 100
)
returns jsonb
language plpgsql
security definer
set search_path = ''
stable
as $function$
declare
  v_aliases text[];
  v_rows jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'service_role_required';
  end if;
  -- Только голос и видео: картинки и образцы голоса этим путём не удаляем.
  if p_buckets is null
     or pg_catalog.cardinality(p_buckets) = 0
     or not (
       p_buckets <@ array['voice-generation-results', 'video-generation-results']
     )
     or p_limit is null
     or p_limit < 1
     or p_limit > 200 then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select pg_catalog.array_agg('bunny-' || bucket)
    into v_aliases
    from pg_catalog.unnest(p_buckets) as bucket;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id', candidate.id,
               'user_id', candidate.user_id,
               'bucket_id', candidate.bucket_id,
               'object_path', candidate.object_path,
               'size', candidate.size
             )
             order by candidate.id
           ),
           '[]'::jsonb
         )
    into v_rows
    from (
      select asset.id,
             asset.user_id,
             asset.bucket_id,
             asset.object_path,
             (object.metadata ->> 'size')::bigint as size
        from public.generated_assets as asset
        -- Метка 'bunny-<бакет>': копия в Supabase лежит в <бакет> под тем же путём.
        join storage.objects as object
          on object.bucket_id = pg_catalog.substr(asset.bucket_id, 7)
         and object.name = asset.object_path
       where asset.bucket_id = any (v_aliases)
         and (p_before is null or asset.created_at < p_before)
         and (p_after is null or asset.id > p_after)
       order by asset.id
       limit p_limit
    ) as candidate;

  return jsonb_build_object('status', 'ok', 'rows', v_rows);
end;
$function$;

revoke all on function public.generation_storage_supabase_copies(
  text[], timestamptz, uuid, integer
) from public, anon, authenticated, service_role;
grant execute on function public.generation_storage_supabase_copies(
  text[], timestamptz, uuid, integer
) to service_role;

create or replace function public.enqueue_generation_storage_age_out()
returns bigint
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_secret text;
  v_secret_count bigint;
  v_request_id bigint;
begin
  if session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'postgres_required';
  end if;

  select pg_catalog.count(*), pg_catalog.min(secret.decrypted_secret)
    into v_secret_count, v_secret
    from vault.decrypted_secrets as secret
   where secret.name = 'x5_generation_storage_cron_secret';

  -- Нет секрета в Vault — ночной перенос выключен: ничего не отправляем.
  if v_secret_count = 0 then
    return null;
  end if;
  if v_secret_count <> 1
     or v_secret is null
     or pg_catalog.length(pg_catalog.btrim(v_secret)) < 32 then
    raise exception using
      errcode = 'P0001', message = 'generation_storage_cron_secret_invalid';
  end if;

  -- Функция работает до ~100 с (свой таймер), поэтому ждём ответа дольше.
  select net.http_post(
    url :=
      'https://afwznqjpshybmqhlewmy.supabase.co/functions/v1/migrate-generation-storage',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-X5-Reconcile-Secret', v_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000
  ) into v_request_id;
  return v_request_id;
end;
$function$;

revoke execute on function public.enqueue_generation_storage_age_out()
  from public, anon, authenticated, service_role;
grant execute on function public.enqueue_generation_storage_age_out()
  to postgres;

do $cron$
begin
  begin
    perform cron.unschedule('x5-generation-storage-age-out');
  exception when others then
    null;
  end;

  perform cron.schedule(
    'x5-generation-storage-age-out',
    '30 21 * * *',
    'select public.enqueue_generation_storage_age_out();'
  );
end;
$cron$;

commit;
