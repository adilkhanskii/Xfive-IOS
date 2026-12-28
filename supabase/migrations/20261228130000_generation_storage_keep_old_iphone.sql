-- Удаление копий голоса и видео из Supabase не трогает людей со старым iPhone.
-- Версии до 1.1.23 (сборка 276) открывают эти файлы только с адреса Supabase,
-- поэтому generation_storage_supabase_copies больше не отдаёт их копии:
-- человек обновится — копия попадёт в список сама. Меняется только функция
-- чтения; таблицы, данные и ночная задача прежние. Само удаление включает
-- отдельный флаг функции GENERATION_STORAGE_DELETE_SUPABASE_COPY.
--
-- Откат: supabase/rollback/20261228130000_generation_storage_keep_old_iphone.rollback.sql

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
        -- Последний вход владельца с iPhone: номер сборки из «…/276 CFNetwork/…».
        left join lateral (
          select iphone.build
            from (
              select pg_catalog.substring(session.user_agent, '/([0-9]{1,6}) CFNetwork')::integer as build,
                     coalesce(session.refreshed_at at time zone 'utc', session.updated_at) as seen_at
                from auth.sessions as session
               where session.user_id = asset.user_id
            ) as iphone
           where iphone.build is not null
           order by iphone.seen_at desc nulls last
           limit 1
        ) as newest on true
        left join public.profiles as profile on profile.id = asset.user_id
       where asset.bucket_id = any (v_aliases)
         -- iPhone до 1.1.23 (276) открывает голос и видео только с адреса Supabase:
         -- его владельцу копию оставляем. Входа с iPhone нет, а аккаунт с iPhone —
         -- версия неизвестна, тоже оставляем.
         and coalesce(
               newest.build,
               case when profile.registration_platform = 'ios' then 0 else 276 end
             ) >= 276
         -- Второй iPhone на старой версии, которым ещё пользуются.
         and not exists (
           select 1
             from auth.sessions as session
            where session.user_id = asset.user_id
              and pg_catalog.substring(session.user_agent, '/([0-9]{1,6}) CFNetwork')::integer < 276
              and coalesce(session.refreshed_at at time zone 'utc', session.updated_at)
                    > pg_catalog.now() - interval '14 days'
         )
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

commit;
