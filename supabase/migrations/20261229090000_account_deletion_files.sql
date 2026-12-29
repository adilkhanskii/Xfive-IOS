-- Удаление аккаунта стирает и файлы человека: Supabase Storage, Bunny Storage,
-- ролики портфолио в Bunny Stream. Раньше delete_own_account() стирала только строки базы.
--
-- Как работает: аккаунт удаляется сразу, как и раньше, а запись о нём ложится в
-- account_deletion_jobs. Ночью (02:00–02:55 Астана) функция account-deletion-cleanup
-- стирает файлы. Сбой хранилища оставляет запись в очереди: повтор через 5 минут,
-- потом следующей ночью. Готово = два прохода подряд, когда стирать уже нечего.
--
-- Видео курсов здесь нет: их через 7 дней после курса стирает course-video-status.
--
-- Чужое не трогаем: файл берётся, только если его загрузил этот человек (или файл
-- лежит в его личной папке и загрузивший не указан) и имени файла нет ни в одной
-- рабочей таблице. Пока аккаунт есть в auth.users, список не выдаётся вовсе.
--
-- Замещает 20260726224500_account_deletion_voice_cleanup.sql: на проде она не
-- применялась, там удаление всего аккаунта ждало очереди и чистился только голос.
--
-- Выключено, пока в Vault нет секрета x5_account_deletion_cleanup_secret: очередь
-- копится, наружу ничего не уходит. Значения секрета в этом файле нет.
-- Откат: supabase/rollback/20261229090000_account_deletion_files.rollback.sql

begin;

alter table public.account_deletion_jobs
  add column if not exists stream_video_ids uuid[] not null default '{}';

-- Тело — ровно то, что стоит на проде 29.12.2026, плюс блок «Очередь».
CREATE OR REPLACE FUNCTION public.delete_own_account()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth'
AS $function$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not authenticated';
  end if;

  -- Очередь на стирание файлов. Само хранилище здесь не вызывается, поэтому его
  -- сбой не мешает удалить аккаунт. Номера роликов Bunny запоминаем сейчас:
  -- строки с ними исчезнут вместе с аккаунтом.
  begin
    insert into public.account_deletion_jobs as job (
      user_id, status, requested_at, not_before, stream_video_ids
    )
    values (
      uid,
      'post_cleanup',
      now(),
      -- Старый вход живёт до часа, генерация — минуты: ждём, пока всё закончится.
      now() + interval '2 hours',
      array(
        select asset.video_id
          from public.portfolio_video_assets as asset
         where asset.user_id = uid and asset.status <> 'deleted'
      )
    )
    on conflict (user_id) do update
       set status = 'post_cleanup',
           not_before = excluded.not_before,
           stream_video_ids = excluded.stream_video_ids,
           empty_passes = 0,
           completed_at = null;
  exception when others then
    raise warning 'account_deletion_enqueue_failed: %', sqlerrm;
  end;

  perform public.x5_delete_eq_if_exists('messages', 'sender_id', uid);
  perform public.x5_delete_eq_if_exists('task_responses', 'specialist_id', uid);
  perform public.x5_delete_eq_if_exists('task_responses', 'client_id', uid);
  perform public.x5_delete_eq_if_exists('tasks', 'author_id', uid);
  perform public.x5_delete_eq_if_exists('portfolio_items', 'user_id', uid);
  perform public.x5_delete_eq_if_exists('specialists', 'user_id', uid);
  perform public.x5_delete_eq_if_exists('push_tokens', 'user_id', uid);
  perform public.x5_delete_eq_if_exists('notification_queue', 'to_user_id', uid);
  perform public.x5_delete_eq_if_exists('notification_queue', 'user_id', uid);
  perform public.x5_delete_eq_if_exists('course_submissions', 'authorId', uid);
  perform public.x5_delete_eq_if_exists('courses', 'author_id', uid);
  perform public.x5_delete_eq_if_exists('courses', 'user_id', uid);
  perform public.x5_delete_eq_if_exists('generation_history', 'user_id', uid);

  begin
    delete from public.followers
    where follower_id = uid or following_id = uid;
  exception
    when undefined_table or undefined_column or undefined_function
      or datatype_mismatch or invalid_text_representation
      or foreign_key_violation then null;
  end;

  begin
    delete from public.chats
    where uid = any(participants);
  exception
    when undefined_table or undefined_column or undefined_function
      or datatype_mismatch or invalid_text_representation
      or foreign_key_violation then
        begin
          delete from public.chats
          where uid::text = any(participants);
        exception
          when undefined_table or undefined_column or undefined_function
            or datatype_mismatch or invalid_text_representation
            or foreign_key_violation then null;
        end;
  end;

  perform public.x5_delete_eq_if_exists('profiles', 'id', uid);

  delete from auth.users where id = uid;
end;
$function$;

revoke all on function public.delete_own_account()
  from public, anon, authenticated, service_role;
grant execute on function public.delete_own_account() to authenticated, service_role;

-- Старые помощники из 20260726224500 (если её применяли на другой базе).
drop function if exists public.finalize_queued_account_deletion(uuid, text);
drop function if exists public.list_account_deletion_voice_paths(uuid, text, integer);

create or replace function public.claim_account_deletion_job(p_lease_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  job public.account_deletion_jobs%rowtype;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'service_role_required';
  end if;
  if p_lease_token is null
     or p_lease_token !~ '^[A-Za-z0-9_-]{32,200}$' then
    return jsonb_build_object('status', 'invalid_lease');
  end if;

  -- По not_before, а не по дате: сбойная запись не заслоняет остальные.
  select queued.*
    into job
    from public.account_deletion_jobs as queued
   where queued.status = 'post_cleanup'
     and queued.not_before <= now()
     and (queued.lease_until is null or queued.lease_until <= now())
   order by queued.not_before
   for update skip locked
   limit 1;
  if not found then
    return jsonb_build_object('status', 'empty');
  end if;

  update public.account_deletion_jobs as queued
     set lease_token_hash = pg_catalog.encode(
           pg_catalog.sha256(pg_catalog.convert_to(p_lease_token, 'UTF8')), 'hex'
         ),
         lease_until = now() + interval '3 minutes',
         attempts = queued.attempts + 1
   where queued.user_id = job.user_id;

  return jsonb_build_object(
    'status', 'claimed',
    'user_id', job.user_id,
    'attempts', job.attempts + 1
  );
end;
$function$;

-- Что стереть у удалённого человека. Страницами по имени: p_after — последний
-- просмотренный файл прошлой страницы. kept — файлы, которые ещё кому-то нужны.
create or replace function public.list_account_deletion_files(
  p_user_id uuid,
  p_after text default null,
  p_limit integer default 20
)
returns jsonb
language plpgsql
security definer
set search_path = ''
stable
as $function$
declare
  -- Папки, где первый uuid в пути — всегда хозяин файла.
  v_personal constant text[] := array[
    'avatars', 'portfolio', 'ai-studio-inputs', 'image-generation-results',
    'lipsync-generation-results', 'video-generation-inputs',
    'video-generation-results', 'voice-generation-results', 'voice-samples'
  ];
  v_files jsonb;      -- кандидаты: bucket, name, key (по чему искать ссылку)
  v_streams jsonb;    -- ролики Bunny Stream, только на первой странице
  v_keys text[];
  v_used text[] := '{}';
  v_hit text[];
  v_table record;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'service_role_required';
  end if;
  if p_user_id is null or p_limit is null or p_limit < 1 or p_limit > 50 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- Главный предохранитель: живого человека не трогаем никогда.
  if exists (select 1 from auth.users as account where account.id = p_user_id)
     or exists (select 1 from public.profiles as profile where profile.id = p_user_id) then
    return jsonb_build_object('status', 'account_exists');
  end if;
  if not exists (
    select 1 from public.account_deletion_jobs as job where job.user_id = p_user_id
  ) then
    return jsonb_build_object('status', 'not_queued');
  end if;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'bucket', page.bucket_id, 'name', page.name, 'key', page.ref_key
             )
             order by page.cursor
           ),
           '[]'::jsonb
         )
    into v_files
    from (
      select object.bucket_id,
             object.name,
             (object.bucket_id || '/' || object.name) collate "C" as cursor,
             -- Имя файла уникально (в нём время или uuid). Общие имена вроде
             -- audio.mp3 ищем полным путём. Необычные знаки в ссылках кодируются,
             -- поэтому берём первый обычный кусок имени; нет такого — файл оставим.
             case
               when object.name ~ '^[A-Za-z0-9._/-]+$'
                    and length(regexp_replace(object.name, '^.*/', '')) <= 14
                 then object.name
               else substring(
                 regexp_replace(object.name, '^.*/', '') from '[A-Za-z0-9._-]{10,}'
               )
             end as ref_key
        from storage.objects as object
       cross join lateral (
         select substring(
                  object.name from
                  '^(?:avatars/|portfolio/)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/'
                ) as path_user
       ) as owner_folder
       where case
               when object.bucket_id = any (v_personal) then
                 coalesce(owner_folder.path_user, object.owner_id) = p_user_id::text
                 and coalesce(object.owner_id, owner_folder.path_user) = p_user_id::text
               else object.owner_id = p_user_id::text
             end
         and (object.bucket_id || '/' || object.name) collate "C"
             > coalesce(p_after, '') collate "C"
       order by cursor
       limit p_limit
    ) as page;

  select case when p_after is null
              then coalesce(jsonb_agg(video.id), '[]'::jsonb)
              else '[]'::jsonb
         end
    into v_streams
    from public.account_deletion_jobs as job
   cross join lateral pg_catalog.unnest(job.stream_video_ids) as video(id)
   where job.user_id = p_user_id;

  select array(
           select file ->> 'key'
             from jsonb_array_elements(v_files) as file
            where file ->> 'key' is not null
           union
           select jsonb_array_elements_text(v_streams)
         )
    into v_keys;

  -- Ссылку ищем во всех таблицах, а не по списку колонок: новая таблица не должна
  -- привести к потере чужого файла. Копии backup_* — не живые данные.
  if pg_catalog.cardinality(v_keys) > 0 then
    for v_table in
      select space.nspname as schema_name, class.relname as table_name
        from pg_catalog.pg_class as class
        join pg_catalog.pg_namespace as space on space.oid = class.relnamespace
       where space.nspname in ('public', 'private')
         and class.relkind in ('r', 'm')
         and class.relname not like 'backup\_%'
         and class.relname <> 'account_deletion_jobs'
    loop
      execute pg_catalog.format(
        'select array_agg(distinct needle.key)
           from (select row_to_json(entry)::text as body from %I.%I as entry offset 0) as line
           join pg_catalog.unnest($1) as needle(key)
             on pg_catalog.strpos(line.body, needle.key) > 0',
        v_table.schema_name, v_table.table_name
      ) into v_hit using v_keys;
      v_used := v_used || coalesce(v_hit, '{}');
    end loop;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'files', (
      select coalesce(
               jsonb_agg(jsonb_build_object('bucket', file ->> 'bucket', 'name', file ->> 'name')),
               '[]'::jsonb
             )
        from jsonb_array_elements(v_files) as file
       where file ->> 'key' is not null and file ->> 'key' <> all (v_used)
    ),
    'kept', (
      select count(*)
        from jsonb_array_elements(v_files) as file
       where file ->> 'key' is null or file ->> 'key' = any (v_used)
    ),
    'stream_video_ids', (
      select coalesce(jsonb_agg(video.id), '[]'::jsonb)
        from jsonb_array_elements_text(v_streams) as video(id)
       where video.id <> all (v_used)
    ),
    'next', case
      when jsonb_array_length(v_files) = p_limit
        then (v_files -> -1 ->> 'bucket') || '/' || (v_files -> -1 ->> 'name')
    end
  );
end;
$function$;

create or replace function public.record_account_deletion_cleanup_pass(
  p_user_id uuid,
  p_lease_token text,
  p_deleted_count integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_job public.account_deletion_jobs%rowtype;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'service_role_required';
  end if;
  if p_user_id is null
     or p_lease_token is null
     or p_deleted_count is null
     or p_deleted_count < 0 then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  update public.account_deletion_jobs as queued
     set empty_passes = case when p_deleted_count = 0 then queued.empty_passes + 1 else 0 end,
         status = case
           when p_deleted_count = 0 and queued.empty_passes >= 1 then 'completed'
           else 'post_cleanup'
         end,
         completed_at = case
           when p_deleted_count = 0 and queued.empty_passes >= 1 then now()
         end,
         not_before = now() + interval '4 minutes',
         lease_token_hash = null,
         lease_until = null,
         last_error = null
   where queued.user_id = p_user_id
     and queued.status = 'post_cleanup'
     and queued.lease_until > now()
     and queued.lease_token_hash = pg_catalog.encode(
           pg_catalog.sha256(pg_catalog.convert_to(p_lease_token, 'UTF8')), 'hex'
         )
  returning queued.* into v_job;
  if not found then
    return jsonb_build_object('status', 'lease_mismatch');
  end if;
  return jsonb_build_object(
    'status', case when v_job.status = 'completed' then 'completed' else 'scheduled' end
  );
end;
$function$;

create or replace function public.release_account_deletion_job(
  p_user_id uuid,
  p_lease_token text,
  p_error_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     and session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'service_role_required';
  end if;
  update public.account_deletion_jobs as queued
     set not_before = now() + interval '4 minutes',
         empty_passes = 0,
         lease_token_hash = null,
         lease_until = null,
         last_error = left(coalesce(nullif(btrim(p_error_code), ''), 'worker_failed'), 120)
   where queued.user_id = p_user_id
     and queued.status = 'post_cleanup'
     and queued.lease_token_hash = pg_catalog.encode(
           pg_catalog.sha256(pg_catalog.convert_to(p_lease_token, 'UTF8')), 'hex'
         );
  return jsonb_build_object(
    'status', case when found then 'released' else 'lease_mismatch' end
  );
end;
$function$;

create or replace function public.enqueue_account_deletion_cleanup()
returns bigint
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_secret text;
  v_request_id bigint;
begin
  if session_user <> 'postgres' then
    raise exception using errcode = '42501', message = 'postgres_required';
  end if;
  -- Очередь пуста — функцию не будим.
  if not exists (
    select 1
      from public.account_deletion_jobs as queued
     where queued.status = 'post_cleanup' and queued.not_before <= now()
  ) then
    return null;
  end if;
  select secret.decrypted_secret
    into v_secret
    from vault.decrypted_secrets as secret
   where secret.name = 'x5_account_deletion_cleanup_secret';
  -- Нет секрета — выключено.
  if v_secret is null then
    return null;
  end if;
  if length(btrim(v_secret)) < 32 then
    raise exception using
      errcode = 'P0001', message = 'account_deletion_cleanup_secret_invalid';
  end if;

  select net.http_post(
    url :=
      'https://afwznqjpshybmqhlewmy.supabase.co/functions/v1/account-deletion-cleanup',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Account-Deletion-Secret', v_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  ) into v_request_id;
  return v_request_id;
end;
$function$;

revoke all on function public.claim_account_deletion_job(text)
  from public, anon, authenticated, service_role;
revoke all on function public.list_account_deletion_files(uuid, text, integer)
  from public, anon, authenticated, service_role;
revoke all on function public.record_account_deletion_cleanup_pass(uuid, text, integer)
  from public, anon, authenticated, service_role;
revoke all on function public.release_account_deletion_job(uuid, text, text)
  from public, anon, authenticated, service_role;
revoke all on function public.enqueue_account_deletion_cleanup()
  from public, anon, authenticated, service_role;

grant execute on function public.claim_account_deletion_job(text) to service_role;
grant execute on function public.list_account_deletion_files(uuid, text, integer)
  to service_role;
grant execute on function public.record_account_deletion_cleanup_pass(uuid, text, integer)
  to service_role;
grant execute on function public.release_account_deletion_job(uuid, text, text)
  to service_role;
grant execute on function public.enqueue_account_deletion_cleanup() to postgres;

do $cron$
begin
  begin
    perform cron.unschedule('x5-account-deletion-cleanup');
  exception when others then
    null;
  end;
  perform cron.schedule(
    'x5-account-deletion-cleanup',
    '*/5 21 * * *',
    'select public.enqueue_account_deletion_cleanup();'
  );
end;
$cron$;

commit;
