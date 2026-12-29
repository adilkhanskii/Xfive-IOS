-- Откат 20261229090000_account_deletion_files.sql: удаление аккаунта снова стирает
-- только строки базы (тело — с прода на 29.12.2026). Очередь и столбец остаются:
-- по ним видно, чьи файлы ещё не стёрты. Стёртые файлы откат не возвращает.
begin;

do $cron$
begin
  perform cron.unschedule('x5-account-deletion-cleanup');
exception when others then
  null;
end;
$cron$;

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

drop function if exists public.enqueue_account_deletion_cleanup();
drop function if exists public.claim_account_deletion_job(text);
drop function if exists public.list_account_deletion_files(uuid, text, integer);
drop function if exists public.record_account_deletion_cleanup_pass(uuid, text, integer);
drop function if exists public.release_account_deletion_job(uuid, text, text);

commit;
