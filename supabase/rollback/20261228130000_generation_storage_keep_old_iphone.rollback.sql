-- Откат 20261228130000: прежний список копий, без исключения старых iPhone.
-- ⚠️ Сначала выключить GENERATION_STORAGE_DELETE_SUPABASE_COPY, иначе ночью
-- удалятся и копии людей на старых версиях.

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

commit;
