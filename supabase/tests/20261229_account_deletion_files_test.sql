-- Два человека, удаляем одного: стираются только его файлы, и ровно те, что никому
-- не нужны. Запускать на копии базы с применённой 20261229090000. В конце rollback.
begin;

insert into auth.users (id, email) values
  ('aaaaaaaa-0000-4000-8000-000000000001', 'gone@test.local'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'stays@test.local');
insert into public.profiles (id, name) values
  ('aaaaaaaa-0000-4000-8000-000000000001', 'Gone'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'Stays')
on conflict (id) do nothing;
insert into public.portfolio_video_assets
  (video_id, library_id, user_id, upload_key, request_fingerprint) values
  ('cccccccc-0000-4000-8000-000000000001', '1', 'aaaaaaaa-0000-4000-8000-000000000001', 'k', 'f'),
  ('cccccccc-0000-4000-8000-000000000002', '1', 'bbbbbbbb-0000-4000-8000-000000000002', 'k', 'f');

insert into storage.objects (bucket_id, name, owner_id) values
  -- стереть
  ('avatars',   'aaaaaaaa-0000-4000-8000-000000000001/1700000001.jpg', 'aaaaaaaa-0000-4000-8000-000000000001'),
  ('avatars',   'avatars/aaaaaaaa-0000-4000-8000-000000000001/1700000000001_Моё фото 2.jpg', 'aaaaaaaa-0000-4000-8000-000000000001'),
  ('portfolio', 'aaaaaaaa-0000-4000-8000-000000000001/1700000002.jpg', null),
  ('voice-generation-results', 'aaaaaaaa-0000-4000-8000-000000000001/explicit/x/1/audio.mp3', null),
  ('chat-media', 'aaaaaaaa-0000-4000-8000-000000000001_bbbbbbbb-0000-4000-8000-000000000002/1700000003-GONE01.jpg', 'aaaaaaaa-0000-4000-8000-000000000001'),
  -- оставить: файл удалённого, но он стоит у живого человека
  ('chat-media', 'aaaaaaaa-0000-4000-8000-000000000001_bbbbbbbb-0000-4000-8000-000000000002/1700000004-USED01.jpg', 'aaaaaaaa-0000-4000-8000-000000000001'),
  -- оставить: всё живого человека, в том числе из общего чата
  ('avatars',   'bbbbbbbb-0000-4000-8000-000000000002/1700000001.jpg', 'bbbbbbbb-0000-4000-8000-000000000002'),
  ('portfolio', 'bbbbbbbb-0000-4000-8000-000000000002/1700000002.jpg', null),
  ('chat-media', 'aaaaaaaa-0000-4000-8000-000000000001_bbbbbbbb-0000-4000-8000-000000000002/1700000005-LIVE01.jpg', 'bbbbbbbb-0000-4000-8000-000000000002'),
  -- оставить: чужая личная папка, хотя загрузил удалённый; хозяин неизвестен
  ('avatars',   'bbbbbbbb-0000-4000-8000-000000000002/1700000009.jpg', 'aaaaaaaa-0000-4000-8000-000000000001'),
  ('chat-media', 'aaaaaaaa-0000-4000-8000-000000000001_bbbbbbbb-0000-4000-8000-000000000002/1700000006-NOBODY.jpg', null);
update public.profiles
   set avatar = 'https://x/storage/v1/object/public/chat-media/1700000004-USED01.jpg'
 where id = 'bbbbbbbb-0000-4000-8000-000000000002';

do $test$
declare
  v_gone constant uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
  v_stays constant uuid := 'bbbbbbbb-0000-4000-8000-000000000002';
  v_lease constant text := repeat('a', 40);
  v jsonb;
  v_names text[];
  v_job public.account_deletion_jobs%rowtype;
begin
  -- живого человека список не отдаёт, даже если запись о нём попала в очередь
  insert into public.account_deletion_jobs (user_id, status) values (v_stays, 'post_cleanup');
  if public.list_account_deletion_files(v_stays) ->> 'status' <> 'account_exists' then
    raise exception 'live_account_listed';
  end if;
  delete from public.account_deletion_jobs where user_id = v_stays;

  -- человек удаляет себя
  perform set_config('request.jwt.claims', jsonb_build_object('sub', v_gone, 'role', 'authenticated')::text, true);
  perform public.delete_own_account();
  perform set_config('request.jwt.claims', '', true);
  if exists (select 1 from auth.users where id = v_gone)
     or exists (select 1 from public.profiles where id = v_gone) then
    raise exception 'account_not_deleted';
  end if;
  if not exists (select 1 from auth.users where id = v_stays)
     or not exists (select 1 from public.profiles where id = v_stays) then
    raise exception 'other_account_touched';
  end if;
  select * into v_job from public.account_deletion_jobs where user_id = v_gone;
  if v_job.status <> 'post_cleanup'
     or v_job.stream_video_ids <> array['cccccccc-0000-4000-8000-000000000001'::uuid]
     or v_job.not_before < now() + interval '1 hour' then
    raise exception 'job_wrong: %', v_job;
  end if;
  if (select count(*) from storage.objects where name like '%aaaaaaaa-0000-4000-8000-000000000001%') <> 8 then
    raise exception 'files_touched_inside_the_deletion';
  end if;

  -- раньше срока запись не берётся
  if public.claim_account_deletion_job(v_lease) ->> 'user_id' = v_gone::text then
    raise exception 'claimed_too_early';
  end if;
  update public.account_deletion_jobs set not_before = now() where user_id = v_gone;
  v := public.claim_account_deletion_job(v_lease);
  if v ->> 'user_id' <> v_gone::text then raise exception 'not_claimed: %', v; end if;

  v := public.list_account_deletion_files(v_gone);
  select array_agg(file ->> 'name' order by file ->> 'name')
    into v_names from jsonb_array_elements(v -> 'files') as file;
  if v_names is distinct from array(
       select name from (values
         ('aaaaaaaa-0000-4000-8000-000000000001/1700000001.jpg'),
         ('aaaaaaaa-0000-4000-8000-000000000001/1700000002.jpg'),
         ('aaaaaaaa-0000-4000-8000-000000000001/explicit/x/1/audio.mp3'),
         ('aaaaaaaa-0000-4000-8000-000000000001_bbbbbbbb-0000-4000-8000-000000000002/1700000003-GONE01.jpg'),
         ('avatars/aaaaaaaa-0000-4000-8000-000000000001/1700000000001_Моё фото 2.jpg')
       ) as expected(name) order by name) then
    raise exception 'wrong_files: %', v;
  end if;
  if (v ->> 'kept')::integer <> 1 or v ->> 'next' is not null then
    raise exception 'used_file_not_kept: %', v;
  end if;
  if v -> 'stream_video_ids' <> '["cccccccc-0000-4000-8000-000000000001"]'::jsonb then
    raise exception 'wrong_videos: %', v;
  end if;

  -- постранично по одному набирается тот же список
  v_names := '{}'; v := '{"next": null}'::jsonb;
  for i in 1..20 loop
    v := public.list_account_deletion_files(v_gone, v ->> 'next', 1);
    v_names := v_names || array(select file ->> 'name' from jsonb_array_elements(v -> 'files') as file);
    exit when v ->> 'next' is null;
  end loop;
  if pg_catalog.cardinality(v_names) <> 5 then raise exception 'paging_wrong: %', v_names; end if;

  -- сбой хранилища: запись остаётся, повтор позже
  if public.release_account_deletion_job(v_gone, v_lease, 'storage_500') ->> 'status' <> 'released' then
    raise exception 'not_released';
  end if;
  select * into v_job from public.account_deletion_jobs where user_id = v_gone;
  if v_job.status <> 'post_cleanup' or v_job.last_error <> 'storage_500' or v_job.not_before <= now() then
    raise exception 'retry_lost: %', v_job;
  end if;

  -- готово только после двух пустых проходов подряд
  for i in 1..3 loop
    update public.account_deletion_jobs set not_before = now() where user_id = v_gone;
    perform public.claim_account_deletion_job(v_lease);
    v := public.record_account_deletion_cleanup_pass(v_gone, v_lease, case when i = 1 then 5 else 0 end);
    if v ->> 'status' <> (case when i = 3 then 'completed' else 'scheduled' end) then
      raise exception 'pass_%_wrong: %', i, v;
    end if;
  end loop;
  -- чужая метка аренды ничего не меняет
  if public.record_account_deletion_cleanup_pass(v_gone, repeat('b', 40), 0) ->> 'status' <> 'lease_mismatch' then
    raise exception 'foreign_lease_accepted';
  end if;
end;
$test$;

-- вошедший человек и гость служебные функции вызвать не могут
do $acl$
declare
  v_name text;
begin
  foreach v_name in array array[
    'public.claim_account_deletion_job(text)',
    'public.list_account_deletion_files(uuid,text,integer)',
    'public.record_account_deletion_cleanup_pass(uuid,text,integer)',
    'public.release_account_deletion_job(uuid,text,text)',
    'public.enqueue_account_deletion_cleanup()'
  ] loop
    if has_function_privilege('authenticated', v_name, 'execute')
       or has_function_privilege('anon', v_name, 'execute') then
      raise exception 'exposed: %', v_name;
    end if;
  end loop;
  if has_function_privilege('anon', 'public.delete_own_account()', 'execute')
     or not has_function_privilege('authenticated', 'public.delete_own_account()', 'execute') then
    raise exception 'delete_own_account_acl';
  end if;
end;
$acl$;

rollback;
