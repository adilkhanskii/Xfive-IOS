-- Откат 20261211120000_generation_storage_age_out.sql: снять ночную задачу и
-- удалить обе функции. Данные не трогает: метки bunny- остаются (читатели
-- подписывают такие файлы из Bunny, пока заданы секреты Bunny). Удалённые
-- копии в Supabase этим не вернуть — поэтому удаление идёт только после
-- сверки размера и sha256 и только по флагу GENERATION_STORAGE_DELETE_SUPABASE_COPY.

begin;

do $cron$
begin
  perform cron.unschedule('x5-generation-storage-age-out');
exception when others then
  null;
end;
$cron$;

drop function if exists public.enqueue_generation_storage_age_out();
drop function if exists public.generation_storage_supabase_copies(
  text[], timestamptz, uuid, integer
);

commit;

-- По желанию, вручную:
-- 1) секрет Vault больше не нужен (значение не печатать):
--      delete from vault.secrets where name = 'x5_generation_storage_cron_secret';
-- 2) вернуть голос/видео на ссылки Supabase — только там, где копия ещё есть:
--      update public.generated_assets as asset
--         set bucket_id = substr(asset.bucket_id, 7), updated_at = now()
--       where asset.bucket_id in (
--               'bunny-voice-generation-results', 'bunny-video-generation-results'
--             )
--         and exists (
--               select 1 from storage.objects as object
--                where object.bucket_id = substr(asset.bucket_id, 7)
--                  and object.name = asset.object_path
--             )
--         and not exists (
--               select 1 from public.generated_assets as twin
--                where twin.bucket_id = substr(asset.bucket_id, 7)
--                  and twin.object_path = asset.object_path
--             );
