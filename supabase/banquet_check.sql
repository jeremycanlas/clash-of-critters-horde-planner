-- Proves the MVP banquet rules, then undoes everything it did.
--
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/banquet_check.sql
--
-- Loads 013 to 028 inside the transaction too, so it can run before a
-- migration is applied. Discord is not asked: members are written straight
-- into banquet_members, which is what Discord's yes leaves behind, and channel
-- posts go through banquet_apply(), which is what banquet_sync() hands them
-- to. A clean run prints "banquet: ok"; it ends in ROLLBACK.

begin;
-- The live sync runs every minute and touches these tables. Taking them first,
-- in one order, makes it wait the second or two this takes instead of
-- deadlocking with the migrations below.
do $$
declare t text;
begin
  foreach t in array array['banquet_settings', 'banquet_groups', 'banquet_members', 'banquet_uids', 'banquet_claims', 'banquet_marks', 'banquet_events', 'banquet_likes'] loop
    if to_regclass('public.' || t) is not null then execute format('lock table public.%I in access exclusive mode', t); end if;
  end loop;
end $$;
\i supabase/migrations/013_banquet.sql
\i supabase/migrations/014_banquet_not_yet.sql
\i supabase/migrations/015_banquet_extras.sql
\i supabase/migrations/016_banquet_groups.sql
\i supabase/migrations/017_banquet_synced_at.sql
\i supabase/migrations/018_banquet_sync_window.sql
\i supabase/migrations/019_banquet_add_limit.sql
\i supabase/migrations/020_banquet_state_same.sql
\i supabase/migrations/021_banquet_copies.sql
\i supabase/migrations/022_banquet_posted.sql
\i supabase/migrations/023_banquet_no_role_minute.sql
\i supabase/migrations/025_banquet_private.sql
\i supabase/migrations/026_banquet_access_log.sql
\i supabase/migrations/027_banquet_edit.sql
\i supabase/migrations/028_banquet_add_no_limit.sql
\i supabase/migrations/029_banquet_viewer_ids.sql
\i supabase/migrations/031_banquet_statuses.sql
\i supabase/migrations/032_banquet_likes.sql
\i supabase/migrations/033_banquet_site_only.sql
\i supabase/migrations/034_banquet_channel_again.sql
\i supabase/migrations/035_banquet_bot_answers.sql
\i supabase/migrations/036_banquet_check_fallback.sql
\i supabase/migrations/037_banquet_state_one_pass.sql
\i supabase/migrations/038_banquet_state_unchanged.sql
\i supabase/migrations/039_banquet_feed.sql
\i supabase/migrations/040_banquet_mine_likes.sql
\i supabase/migrations/041_banquet_lighter_load.sql
\i supabase/migrations/042_banquet_leaders.sql
\i supabase/migrations/043_banquet_nicknames.sql
\i supabase/migrations/044_banquet_leaders_no_private.sql
\i supabase/migrations/045_banquet_follow_group.sql
\i supabase/migrations/046_banquet_review_fixes.sql
\i supabase/migrations/047_banquet_member_stats.sql
\i supabase/migrations/048_banquet_reads_from_switch.sql
\i supabase/migrations/049_banquet_packed.sql
\i supabase/migrations/050_banquet_add_many_likes_round.sql
\i supabase/migrations/052_banquet_leaders_everyone.sql
\i supabase/migrations/054_banquet_check_grace_week.sql
\i supabase/migrations/055_banquet_likes_from_discord.sql
\i supabase/migrations/056_banquet_reset_rush.sql
\i supabase/migrations/059_banquet_you_once.sql

-- Real entries would skew the counts. Gone for this transaction only.
delete from public.banquet_claims; delete from public.banquet_marks; delete from public.banquet_uids; delete from public.banquet_access; delete from public.banquet_events;
delete from public.banquet_likes;
delete from public.banquet_group_members; delete from public.banquet_groups; delete from public.banquet_members;
insert into public.banquet_groups (grp, role_id, channel_id, synced_at) values
  (1, 'r1', 'c1', now() - interval '2 minutes'), (2, 'r2', 'c2', now() - interval '9 minutes');
insert into public.banquet_groups (grp, private, name, synced_at) values (3, true, 'Private', now());
insert into public.banquet_group_members (grp, discord_id) values (3, '990000000000000304');

-- A and B are Group 1, C is Group 2, V sees both and is in the private list,
-- W sees both and is not, X was refused.
insert into auth.users (id, aud, role, email)
select ('00000000-0000-4000-8000-0000000000d' || n)::uuid, 'authenticated', 'authenticated', 'bq' || n || '@example.invalid'
  from generate_series(1, 6) n;
insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
select gen_random_uuid(), '99000000000000030' || n, ('00000000-0000-4000-8000-0000000000d' || n)::uuid,
       jsonb_build_object('name', nm, 'full_name', nm), 'discord', now(), now(), now()
  from (values (1, 'zz_a'), (2, 'zz_b'), (3, 'zz_c'), (4, 'zz_v'), (5, 'zz_x'), (6, 'zz_w')) v(n, nm);
insert into public.banquet_members (discord_id, display, ok, groups, sees_all) values
  ('990000000000000301', 'zz_a', true, '{1}', false),
  ('990000000000000302', 'zz_b', true, '{1}', false),
  ('990000000000000303', 'zz_c', true, '{2}', false),
  ('990000000000000304', 'zz_v', true, '{1,2,3}', true),
  ('990000000000000306', 'zz_w', true, '{1,2}', true),
  ('990000000000000305', 'zz_x', false, '{}', false);

create function pg_temp.as_(n int) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-4000-8000-0000000000d' || n, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.msg(id text, author text, content text, bot boolean default false) returns jsonb language sql as $$
  select jsonb_build_object('id', id, 'content', content, 'timestamp', now(),
         'author', jsonb_build_object('id', author, 'username', 'u' || right(author, 3), 'bot', bot));
$$;
-- The cards as the page reads them (041): the later of one sent twice, less those
-- gone since, with yours marked on them.
create function pg_temp.settled(s jsonb) returns jsonb language sql as $$
  select coalesce(jsonb_agg(x || case when s ? 'my_claims' then jsonb_build_object(
           'claimed', s -> 'my_claims' @> jsonb_build_array(k), 'mine_site', s -> 'my_site' @> jsonb_build_array(k)) else '{}' end), '[]')
    from (select distinct on (k) x, k
            from (select x, n, jsonb_build_object('uid', x -> 'uid') || case when x ? 'grp' then jsonb_build_object('grp', x -> 'grp') else '{}' end as k
                    from jsonb_array_elements(s -> 'banquets') with ordinality t(x, n)) a
           order by k, n desc) b
   where not coalesce(s -> 'gone' @> jsonb_build_array(k), false);
$$;
create function pg_temp.card(s jsonb, uid text) returns jsonb language sql as $$
  select x from jsonb_array_elements(pg_temp.settled(s)) x where x ->> 'uid' = uid limit 1;
$$;

-- ---------------------------------------------------------------- pure parts
do $$
begin
  assert array(select public.banquet_parse('`13579246` / ‘87654321’ 135792469 1234567 x11112222y 13579246') order by 1)
         = '{11112222,13579246,87654321}'::bigint[], 'eight digits, any quoting, no longer or shorter';
  assert public.banquet_round('2026-09-30 07:59+08') = '2026-09-24', 'a minute before the end is the previous round';
  assert public.banquet_round('2026-09-30 08:00+08') = '2026-09-30', 'the end starts the round';
  assert public.banquet_round('2026-10-04 23:59+00') = '2026-09-30', 'lasts until Duneside';
  assert public.banquet_round('2026-10-05 00:00+00') = '2026-10-07', 'Duneside is named by its reset, and its UIDs come before it';
  assert public.banquet_round('2026-10-20 00:00+00') = '2026-10-07', 'and it stays current until the next is set up';
  -- 035: the example UID is never one, and what the bot makes of a post.
  assert array(select public.banquet_parse('12345678 | 23456789 |')) = '{23456789}'::bigint[], '12345678 is the example, not a UID';
  assert public.banquet_ack_read(E'1st
14289205 | 10795976 | 22734148
2nd
16777530/17349955') = '{"uids": 5, "bad": []}', 'a clean post: five, nothing wrong';
  assert public.banquet_ack_read('5th 257614831 / 28200817 / 1234567') = '{"uids": 1, "bad": ["1234567", "257614831"]}', 'nine and seven digits are flagged';
  assert public.banquet_ack_read('<@606863557094539286> drop them here, format: 12345678 | 12345678') = '{"uids": 0, "bad": []}', 'the announcement: nothing';
  assert public.banquet_ack_read('see https://discord.com/channels/151888059987866/155412215474697 <:vUp:1535202996252581909> <#1554122154746978> ok') = '{"uids": 0, "bad": []}', 'links, emoji and channels are not typos';
  assert public.banquet_ack_read('the mvp keeps changing every hour') = '{"uids": 0, "bad": []}', 'chat: nothing';
  assert public.banquet_ack_text('{"uids": 1, "bad": ["257614831"]}') = '⚠️ Not recorded: `257614831` has 9 digits. A UID is 8 digits. Edit your message to fix it and I''ll pick it up.', 'the warning';
  assert public.banquet_ack_text('{"uids": 24, "bad": []}') = '✅ Fixed, all 24 UIDs recorded.', 'and once fixed';
  assert public.banquet_ack(1::smallint, 'c', 't', '[{"id": "1", "content": "257614831", "author": {"id": "2"}, "timestamp": "2026-10-06T00:00:00Z"}]', true, now()) = 0
         or exists (select 1 from public.banquet_settings where ack_up is not null), 'with no emojis set, nothing is answered and Discord is not asked';
  assert public.banquet_reads_from('2026-10-07') = '2026-10-06 00:00+08' and public.banquet_reads_from('2026-09-30') = '2026-09-30 00:00+00', 'a channel is read from Duneside''s switch, older rounds from their reset';
  insert into public.banquet_schedule values ('2026-10-15', '2026-10-13 00:00+00') on conflict (round) do update set switch_at = excluded.switch_at;
  assert public.banquet_reads_from('2026-10-15') = '2026-10-13 00:00+00', 'a scheduled gold rush is read from its switch, not its reset';
  delete from public.banquet_schedule where round = '2026-10-15';
end $$;

-- ---------------------------------------------------------------- the channels
-- A posts two UIDs, then one more; B posts four at once; a bot posts one; C
-- posts four in the other channel. 55555555 is in both channels.
select public.banquet_apply(public.banquet_round(), 1::smallint, jsonb_build_array(
  pg_temp.msg('m1', '990000000000000301', E'`10000001`\n`10000002`'),
  pg_temp.msg('m2', '990000000000000301', '‘10000003’'),
  pg_temp.msg('m3', '990000000000000302', E'`20000001`\n`20000002`\n`20000003`\n`55555555`'),
  pg_temp.msg('m4', '990000000000000399', '`99999999`', true),
  pg_temp.msg('m5', '990000000000000301', '`10000001` again')));
select public.banquet_apply(public.banquet_round(), 2::smallint, jsonb_build_array(
  pg_temp.msg('w1', '990000000000000303', E'30000001 30000002 30000003 55555555')));

-- Likes posted with a UID (055): one UID and "N likes" on a line. A line with
-- two UIDs, or a UID this group never posted, is left alone; read twice, noted once.
select public.banquet_likes_read(1::smallint, jsonb_build_array(
  pg_temp.msg('l1', '990000000000000301', E'10000001 100 likes
10000002 | 20000001 50 likes
10000003 50likes'),
  pg_temp.msg('l2', '990000000000000302', '88888888 50 likes'),
  pg_temp.msg('l3', '990000000000000399', '20000002 0 likes', true)));
select public.banquet_likes_read(1::smallint, jsonb_build_array(
  pg_temp.msg('l1', '990000000000000301', E'10000001 100 likes
10000002 | 20000001 50 likes
10000003 50likes')));
do $$
begin
  assert (select array_agg(uid || ':' || likes order by uid) from public.banquet_likes
           where grp = 1 and discord_id = '990000000000000301') = array['10000001:100', '10000003:50'],
    'likes read from a post: one UID per line, once';
  assert not exists (select 1 from public.banquet_likes where uid in (10000002, 20000001, 88888888, 20000002)),
    'no count for two UIDs on a line, an unposted UID, or a bot';
  assert pg_get_functiondef('public.banquet_sync()'::regprocedure) like '%banquet_likes_read(g.grp, msgs)%',
    'the reader reads likes';
  assert pg_get_functiondef('public.banquet_check()'::regprocedure) not like '%24 hours%', 'a week of grace (054)';
end $$;
delete from public.banquet_likes; -- the likes checks further down start from none

set local role authenticated;

-- ---------------------------------------------------------------- X, refused
select pg_temp.as_(5);
do $$
begin
  begin perform public.banquet_state(); raise exception 'X read the state';
  exception when raise_exception then if sqlerrm = 'X read the state' then raise; end if; end;
  begin perform count(*) from public.banquet_uids; raise exception 'X read the table';
  exception when insufficient_privilege then null; end;
end $$;

-- ---------------------------------------------------------------- A, three posted
select pg_temp.as_(1);
do $$
declare s jsonb;
begin
  begin perform count(*) from public.banquet_claims; raise exception 'A read a table';
  exception when insufficient_privilege then null; end;

  s := public.banquet_state();
  assert jsonb_array_length(s -> 'mine') = 3, 'A''s posts, in two goes, filled in: 3';
  assert not (s ->> 'shared')::boolean and jsonb_array_length(pg_temp.settled(s)) = 0, 'three is not enough';
  assert (s ->> 'total')::int = 7, 'Group 1 only, bots ignored';

  begin perform public.banquet_claim(20000001, true); raise exception 'claimed early';
  exception when raise_exception then if sqlerrm = 'claimed early' then raise; end if; end;

  -- The fourth on the site. Sent for Group 2, it still lands in Group 1.
  perform public.banquet_add(10000004, 2::smallint);
  s := public.banquet_state();
  assert (s ->> 'shared')::boolean and jsonb_array_length(pg_temp.settled(s)) = 8, 'four unlocks Group 1''s eight';
  assert s::text not like '%grp%' and s::text not like '%groups%', 'nothing says there are groups';
  assert (select bool_and(x ? 'posted' and (x ->> 'posted')::timestamptz is not null) from jsonb_array_elements(pg_temp.settled(s)) x), 'every banquet says when it was first posted';
  assert s::text not like '%3000000%' and s::text not like '%zz_c%' and s::text not like '%u303%', 'nothing of Group 2';
  assert (s ->> 'synced_at')::timestamptz = now() - interval '2 minutes', 'A gets Group 1''s last read only';

  -- No cap: thirty more on the site go in, and come out again.
  perform public.banquet_add(70000000 + i) from generate_series(1, 30) i;
  assert (select count(*) from jsonb_array_elements(public.banquet_state() -> 'mine')) = 34, 'thirty-one added on the site, no limit';
  perform public.banquet_remove(70000000 + i) from generate_series(1, 30) i;
  s := public.banquet_state();
  assert jsonb_array_length(pg_temp.settled(s)) = 8, 'and removing them leaves the eight';

  -- A pasted list: in one go, the example and short ones left out, twice is once.
  assert public.banquet_add_many(array[70000001, 70000002, 70000002, 12345678, 1234567]) = 2, 'two of the pasted list are real UIDs';
  assert public.banquet_add_many(array[70000001, 70000003]) = 1, 'one already yours: one added';
  assert (select count(*) from jsonb_array_elements(public.banquet_state() -> 'mine')) = 7, 'and they are yours';
  perform public.banquet_remove(70000000 + i) from generate_series(1, 3) i;
  begin perform public.banquet_add_many(array(select 70000000 + i from generate_series(1, 301) i)::bigint[]); raise exception '301 added';
  exception when raise_exception then if sqlerrm = '301 added' then raise; end if; end;

  begin perform public.banquet_add(12345678); raise exception 'the example added';
  exception when raise_exception then if sqlerrm = 'the example added' then raise; end if; end;
  begin perform public.banquet_add(1234567); raise exception 'seven digits added';
  exception when raise_exception then if sqlerrm = 'seven digits added' then raise; end if; end;

  perform public.banquet_claim(55555555, true);
  perform public.banquet_mark(20000002, 'full');
  -- A posted one cannot be removed on the site.
  perform public.banquet_remove(10000001);
  assert pg_temp.card(public.banquet_state(), '10000001') is not null, 'posted stays';
end $$;

-- ---------------------------------------------------------------- yours, apart from the shared cards (041)
do $$
declare s jsonb;
begin
  perform public.banquet_claim(20000003, true);
  s := public.banquet_state();
  assert s -> 'my_claims' @> '[{"uid":"20000003"}]', 'your claims come as a list';
  assert (pg_temp.card(s, '20000003') ->> 'claimed')::boolean, 'and read onto the card';
  assert not (s ? 'hash'), 'and no fingerprint of it all';
  perform public.banquet_claim(20000003, false);
  assert not (public.banquet_state() -> 'my_claims' @> '[{"uid":"20000003"}]'), 'taken back';
end $$;

-- ---------------------------------------------------------------- four statuses, and the log
do $$
declare s jsonb; c jsonb; e jsonb;
begin
  -- 10000002: nobody has looked, so no mark at all: Needs a look.
  c := pg_temp.card(public.banquet_state(), '10000002');
  assert c -> 'open' = 'null' and c -> 'not_yet' = 'null' and c -> 'full' = 'null', 'unmarked: needs a look';

  -- Seen with no icon, then claimed: a claim is a gift seen, so it is open.
  perform public.banquet_mark(10000002, 'not-yet');
  assert pg_temp.card(public.banquet_state(), '10000002') -> 'not_yet' ->> 'by' = 'zz_a', 'not logged in';
  perform public.banquet_claim(10000002, true);
  c := pg_temp.card(public.banquet_state(), '10000002');
  assert c -> 'not_yet' = 'null' and c -> 'open' ->> 'by' = 'zz_a', 'claimed: claimable, not waiting';

  -- A claim never reopens a full one.
  perform public.banquet_claim(20000002, true);
  c := pg_temp.card(public.banquet_state(), '20000002');
  assert c ->> 'full' = 'zz_a' and c ->> 'full_at' is not null and c -> 'open' = 'null', 'full stays full';

  -- Open set by hand, then cleared.
  perform public.banquet_mark(10000003, 'open');
  assert pg_temp.card(public.banquet_state(), '10000003') -> 'open' ->> 'by' = 'zz_a', 'gift seen';
  perform public.banquet_mark(10000003, null);
  assert pg_temp.card(public.banquet_state(), '10000003') -> 'open' = 'null', 'and cleared';

  -- Every press, and every post, newest first.
  s := public.banquet_state();
  e := s -> 'events';
  assert e -> 0 ->> 'kind' = 'clear' and e -> 0 ->> 'uid' = '10000003' and e -> 0 ->> 'by' = 'zz_a', 'the clear is newest';
  assert (select count(*) from jsonb_array_elements(e) x where x ->> 'kind' = 'claim' and x ->> 'uid' = '10000002') = 1, 'the claim is there';
  assert (select count(*) from jsonb_array_elements(e) x where x ->> 'kind' = 'unclaim' and x ->> 'uid' = '20000003') = 1, 'so is a take-back';
  assert (select count(*) from jsonb_array_elements(e) x where x ->> 'kind' = 'post' and x ->> 'uid' = '20000001' and x ->> 'by' = 'zz_b') = 1, 'posts from Discord, by who posted, under their name in the server (043)';
  assert (select count(*) from jsonb_array_elements(e) x where x ->> 'kind' = 'claim' and x ->> 'uid' = '20000002') = 1, 'a claim on a full one still counts';
  assert s::text not like '%grp%', 'still nothing says there are groups';

  begin perform public.banquet_mark(10000003, 'gone'); raise exception 'odd state';
  exception when raise_exception then if sqlerrm = 'odd state' then raise; end if; end;
end $$;

-- ---------------------------------------------------------------- C, the other group
select pg_temp.as_(3);
do $$
declare s jsonb;
begin
  s := public.banquet_state();
  assert (s ->> 'shared')::boolean and jsonb_array_length(pg_temp.settled(s)) = 4, 'C sees Group 2''s four';
  assert (pg_temp.card(s, '55555555') ->> 'claims')::int = 0, 'A''s claim on the shared UID is Group 1''s';
  assert s::text not like '%grp%' and s::text not like '%1000000%' and s::text not like '%zz_a%', 'nothing of Group 1';
  perform public.banquet_mark(55555555, 'not-yet');
end $$;

-- ---------------------------------------------------------------- V, both
select pg_temp.as_(4);
do $$
declare s jsonb;
begin
  s := public.banquet_state();
  assert s -> 'groups' = '[1, 2, 3]'::jsonb, 'V is told there are two, and the private list V is in';
  assert (s ->> 'synced_at')::timestamptz = now() - interval '9 minutes', 'V gets the staler of the two';
  assert jsonb_array_length(pg_temp.settled(s)) = 12, 'eight and four, 55555555 once per group';
  assert (select count(*) from jsonb_array_elements(pg_temp.settled(s)) x where x ->> 'uid' = '55555555') = 2, 'one card per group';
  assert (select bool_and(x ? 'grp') from jsonb_array_elements(pg_temp.settled(s)) x), 'every card says its group';
  assert (select x -> 'not_yet' ->> 'by' from jsonb_array_elements(pg_temp.settled(s)) x where x ->> 'uid' = '55555555' and x ->> 'grp' = '2') = 'zz_c',
         'C''s mark is on Group 2''s card';
  assert (select (x ->> 'claims')::int from jsonb_array_elements(pg_temp.settled(s)) x where x ->> 'uid' = '55555555' and x ->> 'grp' = '1') = 1,
         'A''s claim is on Group 1''s card';

  begin perform public.banquet_add(40000001); raise exception 'no group picked';
  exception when raise_exception then if sqlerrm = 'no group picked' then raise; end if; end;
  perform public.banquet_add(40000001, 2::smallint);
  perform public.banquet_claim(20000001, true, 1::smallint);
end $$;

select pg_temp.as_(1);
do $$ begin
  assert pg_temp.card(public.banquet_state(), '40000001') is null, 'V''s Group 2 add is not in Group 1';
  assert (pg_temp.card(public.banquet_state(), '20000001') ->> 'claims')::int = 1, 'V''s Group 1 claim is';
end $$;

-- ---------------------------------------------------------------- an edit in Discord
-- B edits 55555555 out of their post. A's claim on it goes with it, in Group 1
-- only: C's mark in Group 2 stays.
reset role;
select public.banquet_apply(public.banquet_round(), 1::smallint, jsonb_build_array(
  pg_temp.msg('m1', '990000000000000301', E'`10000001`\n`10000002`'),
  pg_temp.msg('m2', '990000000000000301', '‘10000003’'),
  pg_temp.msg('m3', '990000000000000302', E'`20000001`\n`20000002`\n`20000003`\n`20000004`')));
set local role authenticated;
select pg_temp.as_(1);
do $$ begin
  assert pg_temp.card(public.banquet_state(), '55555555') is null, 'edited out of Group 1';
  assert jsonb_array_length(public.banquet_state() -> 'mine') = 4, 'A''s site add survived the sync';
end $$;
select pg_temp.as_(3);
do $$ begin
  assert pg_temp.card(public.banquet_state(), '55555555') -> 'not_yet' ->> 'by' = 'zz_c', 'Group 2 untouched';
end $$;

-- ---------------------------------------------------------------- a half-hour read
-- Only posts from the window are replaced. B's 20000004 was posted "now" in the
-- edit above, inside the window, and is edited out; A's older posts are outside
-- it and untouched even though this read does not include them.
reset role;
update public.banquet_uids set added_at = now() - interval '2 hours' where grp = 1 and discord_id = '990000000000000301';
select public.banquet_apply(public.banquet_round(), 1::smallint, jsonb_build_array(
  pg_temp.msg('m3', '990000000000000302', E'`20000001`
`20000002`
`20000003`')), now() - interval '30 minutes');
set local role authenticated;
select pg_temp.as_(1);
do $$ begin
  assert pg_temp.card(public.banquet_state(), '20000004') is null, 'edited out inside the window';
  assert pg_temp.card(public.banquet_state(), '10000002') is not null, 'older posts outside the window stay';
  assert jsonb_array_length(public.banquet_state() -> 'mine') = 4, 'A still has four';
end $$;

-- ---------------------------------------------------------------- possible copies
-- A newcomer posts three of B's UIDs and one of A's, all after them.
reset role;
insert into public.banquet_uids (round, grp, uid, discord_id, by_name, source, added_at)
select public.banquet_round(), 1, u, '990000000000000399', 'zz_copier', 'discord', now() + interval '1 minute'
  from unnest('{20000001,20000002,20000003,10000001}'::bigint[]) u;
set local role authenticated;
select pg_temp.as_(1);
do $$ begin
  begin perform public.banquet_copies(); raise exception 'a member saw copies';
  exception when raise_exception then if sqlerrm = 'a member saw copies' then raise; end if; end;
end $$;
select pg_temp.as_(4);
do $$
declare c jsonb; p jsonb;
begin
  c := public.banquet_copies();
  p := c -> 'people' -> 0;
  assert p ->> 'name' = 'zz_copier' and (p ->> 'all_copied')::boolean and (p ->> 'copied')::int = 4, 'the copier is first, all four copied';
  assert (select array_agg(distinct x ->> 'first_by' order by x ->> 'first_by') from jsonb_array_elements(p -> 'items') x) = '{zz_a,zz_b}',
         'and whose they were, under their names in the server (043)';
  assert not exists (select 1 from jsonb_array_elements(c -> 'people') x where x ->> 'name' = 'zz_b'), 'the one who posted first is not flagged';
  assert (select count(*) from jsonb_array_elements(c -> 'both_groups') x where x ->> 'uid' = '55555555') = 0,
         '55555555 left Group 1 in the edit above, so it is in one group now';
end $$;

-- ---------------------------------------------------------------- editing your own
select pg_temp.as_(1);
do $$
declare b jsonb;
begin
  perform public.banquet_add(10000777);
  perform public.banquet_claim(10000777, true);
  perform public.banquet_edit(10000777, 10000778);
  assert pg_temp.card(public.banquet_state(), '10000777') is null, 'the old UID is gone';
  b := pg_temp.card(public.banquet_state(), '10000778');
  assert b is not null and (b ->> 'claims')::int = 0, 'the new one is there, and the old claim did not follow it';
  begin perform public.banquet_edit(10000001, 10000009); raise exception 'edited a Discord post';
  exception when raise_exception then if sqlerrm = 'edited a Discord post' then raise; end if; end;
  begin perform public.banquet_edit(10000778, 1234567); raise exception 'seven digits';
  exception when raise_exception then if sqlerrm = 'seven digits' then raise; end if; end;
  perform public.banquet_remove(10000778);
end $$;
select pg_temp.as_(2);
do $$ begin
  begin perform public.banquet_edit(10000004, 10000005); raise exception 'B edited A''s';
  exception when raise_exception then if sqlerrm = 'B edited A''s' then raise; end if; end;
end $$;

-- ---------------------------------------------------------------- the private list
reset role;
set local role authenticated;
select pg_temp.as_(4);
do $$
declare s jsonb;
begin
  s := public.banquet_state();
  assert s -> 'private' = '[3]'::jsonb and s -> 'names' ->> '3' = 'Private', 'V is told the private list is private';
  perform public.banquet_add(33300001, 3::smallint);
  perform public.banquet_claim(33300001, true, 3::smallint);
  s := public.banquet_state();
  assert (select count(*) from jsonb_array_elements(pg_temp.settled(s)) x where x ->> 'grp' = '3') = 1, 'V has a private banquet, claimed';
end $$;
select pg_temp.as_(6);
do $$
declare s jsonb; c jsonb;
begin
  s := public.banquet_state();
  assert s::text not like '%33300001%' and s -> 'groups' = '[1, 2]'::jsonb, 'W sees both groups, and nothing private';
  c := public.banquet_copies();
  assert c::text not like '%33300001%', 'nor in Possible copies';
  begin perform public.banquet_add(33300002, 3::smallint); raise exception 'W added to private';
  exception when raise_exception then if sqlerrm = 'W added to private' then raise; end if; end;
end $$;
-- One transaction is one now(): V's private add is put a minute earlier, so A's is after it.
reset role;
update public.banquet_uids set added_at = now() - interval '1 minute' where uid = 33300001 and grp = 3;
set local role authenticated;
select pg_temp.as_(1);
do $$ declare b jsonb; begin
  -- A adds the private list's UID, after V, sending group 3: it lands in Group 1 as A's own.
  perform public.banquet_add(33300001, 3::smallint);
  b := pg_temp.card(public.banquet_state(), '33300001');
  assert b -> 'entered_by' = '["zz_a"]'::jsonb and (b ->> 'claims')::int = 0, 'A sees only their own, not V''s private one';
end $$;
select pg_temp.as_(6);
do $$ begin
  assert public.banquet_copies()::text not like '%zz_v%', 'W''s Possible copies do not say V had it first, privately';
end $$;
select pg_temp.as_(4);
do $$ begin
  assert (select count(*) from jsonb_array_elements(pg_temp.settled(public.banquet_state())) x where x ->> 'grp' = '3') = 1,
         'and nothing A sends reaches the private list';
end $$;

-- ---------------------------------------------------------------- likes
-- 10000001 showed 100 likes before the reset and 150 since: MVP twice before,
-- and this round's banquet full. Only its group can write them down.
reset role;
insert into public.banquet_likes (grp, uid, likes, discord_id, by_name, at) values
  (1, 10000001, 50, '990000000000000302', 'zz_b', public.banquet_opens(public.banquet_round()) - interval '7 days'),
  (1, 10000001, 100, '990000000000000302', 'zz_b', least(public.banquet_opens(public.banquet_round()), now()) - interval '1 hour');
set local role authenticated;
select pg_temp.as_(1);
select public.banquet_likes_set(10000001, 150);
do $$
declare c jsonb;
begin
  c := pg_temp.card(public.banquet_state(), '10000001');
  if now() >= public.banquet_round()::timestamp at time zone 'UTC' + interval '6 days' then -- no next gold rush set: past the round's window
    assert (c -> 'likes_before' ->> 'n')::int = 100 and c -> 'likes_now' = 'null'::jsonb, 'past the round''s six days, a new count belongs to neither';
  elsif now() >= public.banquet_round()::timestamp at time zone 'UTC' then
    assert (c -> 'likes_before' ->> 'n')::int = 100 and c -> 'likes_before' ->> 'by' = 'zz_b', 'the last count before the reset, not the one before it';
    assert (c -> 'likes_now' ->> 'n')::int = 150 and c -> 'likes_now' ->> 'by' = 'zz_a', 'and the last since';
  else -- before this round's reset, a count noted now is its "before"
    assert (c -> 'likes_before' ->> 'n')::int = 150 and c -> 'likes_before' ->> 'by' = 'zz_a', 'before the reset, the newest count is "before"';
    assert c -> 'likes_now' = 'null'::jsonb, 'and nothing is "now" yet';
  end if;
  assert pg_temp.card(public.banquet_state(), '10000002') -> 'likes_before' = 'null'::jsonb, 'none written down: null';
  begin perform public.banquet_likes_set(10000001, -1); raise exception 'negative likes';
  exception when raise_exception then if sqlerrm = 'negative likes' then raise; end if; end;
end $$;
select pg_temp.as_(3);
do $$ begin
  begin perform public.banquet_likes_set(10000001, 999); raise exception 'C wrote Group 1''s likes';
  exception when raise_exception then if sqlerrm = 'C wrote Group 1''s likes' then raise; end if; end;
end $$;
reset role;
do $$ begin
  assert (select count(*) from public.banquet_likes) = 3, 'nothing written by the refused calls';
  assert public.banquet_opens('2026-09-30') = '2026-09-30 08:00+08', 'a round opens at its reset';
end $$;

-- ---------------------------------------------------------------- the access log
-- By now A, C, V and W have each opened the list, many times over: one visit each.
-- W copies ten of Group 1's UIDs, claims none and shares none; V copies one
-- from the private list; A copies one not in any list it was sent.
set local role authenticated;
select pg_temp.as_(6);
select public.banquet_note_copy(u, 1::smallint) from unnest('{10000001,10000002,10000003,10000101,10000102,10000103,20000001,20000002,20000003,10000114}'::bigint[]) u;
select public.banquet_note_copy(10000001, 1::smallint);   -- twice is once
select pg_temp.as_(4);
select public.banquet_note_copy(33300001, 3::smallint);
select pg_temp.as_(1);
select public.banquet_note_copy(30000001, 2::smallint);   -- Group 2's, which A was never sent: ignored
do $$ begin
  begin perform public.banquet_access_log(); raise exception 'a member read the log';
  exception when raise_exception then if sqlerrm = 'a member read the log' then raise; end if; end;
end $$;
reset role;
do $$ begin
  assert (select count(*) from public.banquet_access where discord_id = '990000000000000301') = 1, 'many refreshes, one visit';
  assert (select reads from public.banquet_access where discord_id = '990000000000000301') > 5, 'counted';
  assert (select cardinality(copied) from public.banquet_access where discord_id = '990000000000000301') = 0, 'a UID A was never sent is not counted';
end $$;
set local role authenticated;
select pg_temp.as_(4);
do $$
declare l jsonb; w jsonb;
begin
  l := public.banquet_access_log();
  w := (select x from jsonb_array_elements(l) x where x ->> 'name' = 'zz_w');
  assert l -> 0 ->> 'name' = 'zz_w', 'the one who took most comes first';
  assert (w ->> 'copied')::int = 10 and (w ->> 'claimed')::int = 0 and (w ->> 'shared')::int = 0, 'W: copied 10, claimed 0, shared 0';
  assert w -> 'flags' @> '["copied-not-claimed", "took-not-shared"]'::jsonb, 'and flagged for both';
  assert (select (x ->> 'copied')::int from jsonb_array_elements(l) x where x ->> 'name' = 'zz_v') = 1, 'V, a member, sees V''s private copy';
end $$;
select pg_temp.as_(6);
do $$
declare l jsonb;
begin
  l := public.banquet_access_log();
  assert (select (x ->> 'copied')::int from jsonb_array_elements(l) x where x ->> 'name' = 'zz_v') = 0, 'W does not: it was from the private list';
  assert not exists (select 1 from jsonb_array_elements(l) x, jsonb_array_elements(x -> 'groups') g where g::int = 3), 'nor any private group';
end $$;

-- ---------------------------------------------------------------- 039: snapshots and what changed
-- A second load reuses the group's snapshot rather than building another.
select pg_temp.as_(1);
select public.banquet_state() is not null;
reset role;
create temp table snap1 as select since from public.banquet_snap where round = public.banquet_round() and grp = 1 and not with_grp;
set local role authenticated;
select pg_temp.as_(1);
select public.banquet_state() is not null;
reset role;
do $$ begin
  assert (select count(*) from snap1) = 1, 'group 1 has one snapshot';
  assert (select since from public.banquet_snap where round = public.banquet_round() and grp = 1 and not with_grp) = (select since from snap1), 'and a second load reuses it';
end $$;
set local role authenticated;
select pg_temp.as_(1);
do $$
declare s jsonb; d jsonb; since_ timestamptz; c jsonb;
begin
  s := public.banquet_state();
  since_ := (s ->> 'since')::timestamptz;
  assert since_ is not null, 'a full load says when to ask from';

  -- A mark: the next "what changed" has that card, whole and current, with A's own bits.
  perform public.banquet_mark(10000004, 'full');
  d := public.banquet_changes(since_);
  c := (select x from jsonb_array_elements(d -> 'cards') x where x ->> 'uid' = '10000004');
  assert c ->> 'full' = 'zz_a' and c ? 'claimed' and c ? 'mine_site', 'the changed card, current, with A''s own bits';
  assert d::text not like '%grp%', 'a member''s changes say nothing of groups';
  assert (d ->> 'since')::timestamptz >= since_ and d ? 'events_new' and d ? 'mine' and d ? 'shared', 'and when to ask from next, the new log lines, yours, shared';
  -- The full list agrees at once, snapshot or not.
  assert pg_temp.card(public.banquet_state(), '10000004') ->> 'full' = 'zz_a', 'a full load straight after shows the mark';
  perform public.banquet_mark(10000004, null);

  -- Gone: a UID removed is in "gone", not in "cards".
  perform public.banquet_add(10000066);
  perform public.banquet_remove(10000066);
  d := public.banquet_changes(since_);
  assert d -> 'gone' @> '[{"uid": "10000066"}]' and not exists (select 1 from jsonb_array_elements(d -> 'cards') x where x ->> 'uid' = '10000066'), 'removed: gone';

  assert public.banquet_changes(null) = '{"reload": true}' and public.banquet_changes(now() - interval '2 hours') = '{"reload": true}', 'too far behind: load again';
end $$;
select pg_temp.as_(4);
do $$
declare d jsonb;
begin
  d := public.banquet_changes(now() - interval '1 minute');
  assert (select bool_and(x ? 'grp') from jsonb_array_elements(d -> 'cards') x), 'a viewer''s changed cards say their group';
end $$;
select pg_temp.as_(5);
do $$ begin
  begin perform public.banquet_changes(now()); raise exception 'X asked for changes';
  exception when raise_exception then if sqlerrm = 'X asked for changes' then raise; end if; end;
end $$;

-- ---------------------------------------------------------------- a covered list

-- 040: likes noted on your own UID come with it in "Your UIDs", cards or no cards.
select pg_temp.as_(1);
do $$ begin
  perform public.banquet_likes_set(10000003, 150);
  assert (select (x ->> 'likes')::int from jsonb_array_elements(public.banquet_state() -> 'mine') x where x ->> 'uid' = '10000003') = 150, 'your own UID shows its likes';
  assert (select (x ->> 'likes')::int from jsonb_array_elements(public.banquet_changes(now() - interval '1 minute') -> 'mine') x where x ->> 'uid' = '10000003') = 150, 'in what changed too';
  assert (select x -> 'likes' from jsonb_array_elements(public.banquet_state() -> 'mine') x where x ->> 'uid' = '10000004') = 'null'::jsonb, 'and null where none is noted';
end $$;

-- Group 1 covered until the reset: A, with four of their own, sees only them.
-- V, who sees every group, sees all; Group 2 is not covered.
reset role;
update public.banquet_groups set covered = true where grp = 1;
set local role authenticated;
select pg_temp.as_(1);
do $$
declare s jsonb;
begin
  if now() < public.banquet_round()::timestamp at time zone 'UTC' then
    s := public.banquet_state();
    assert (s ->> 'covered')::boolean, 'A is told the list is covered';
    assert not (s ->> 'shared')::boolean and jsonb_array_length(pg_temp.settled(s)) = 0 and jsonb_array_length(s -> 'events') = 0, 'and sees none of it';
    assert jsonb_array_length(s -> 'mine') >= 4, 'but sees their own';
    perform public.banquet_add(10000099);
    assert (select count(*) from jsonb_array_elements(public.banquet_state() -> 'mine') x where x ->> 'uid' = '10000099') = 1, 'and can add more';
    begin perform public.banquet_claim(10000001, true); raise exception 'claimed while covered';
    exception when raise_exception then if sqlerrm = 'claimed while covered' then raise; end if; end;
  end if;
end $$;
select pg_temp.as_(4);
do $$ begin
  assert not (public.banquet_state() ? 'covered') and jsonb_array_length(pg_temp.settled(public.banquet_state())) > 0, 'V sees every group, covered or not';
end $$;
select pg_temp.as_(3);
do $$ begin
  assert not (public.banquet_state() ? 'covered'), 'Group 2 is not covered';
end $$;
-- A UID from the last round can be added again: each round has its own.
reset role;
insert into public.banquet_uids (round, grp, uid, discord_id, by_name, source)
values ('2026-09-30', 1, 10000077, '990000000000000301', 'zz_a', 'site');
update public.banquet_groups set covered = false where grp = 1;
set local role authenticated;
select pg_temp.as_(1);
select public.banquet_add(10000077);
do $$ begin
  assert (select count(*) from jsonb_array_elements(public.banquet_state() -> 'mine') x where x ->> 'uid' = '10000077') = 1, 'last round''s UID added again';
end $$;

-- ---------------------------------------------------------------- how long an answer is remembered
-- With no server set, anything not answered from memory comes back
-- not-set-up, so this never asks Discord.
reset role;
update public.banquet_settings set guild_id = null;
update public.banquet_members set checked_at = now() - interval '30 seconds' where discord_id = '990000000000000305';
set local role authenticated;
select pg_temp.as_(5);
do $$ begin assert public.banquet_check() = 'no-role', 'a no from 30 seconds ago is remembered'; end $$;
reset role;
update public.banquet_members set checked_at = now() - interval '2 minutes' where discord_id = '990000000000000305';
update public.banquet_members set checked_at = now() - interval '5 minutes' where discord_id = '990000000000000301';
set local role authenticated;
do $$ begin assert public.banquet_check() = 'not-set-up', 'a no from 2 minutes ago is asked again'; end $$;
select pg_temp.as_(1);
do $$ begin assert public.banquet_check() = 'ok', 'a yes from 5 minutes ago is remembered'; end $$;

-- ---------------------------------------------------------------- leaderboards (042)
-- A past gold rush of its own, reset at 2020-01-02 00:00 UTC, in Group 1: A is zz_a, B is zz_b.
reset role;
update public.banquet_members set checked_at = now() where discord_id in ('990000000000000301', '990000000000000304');
insert into public.banquet_uids (round, grp, uid, discord_id, by_name, source, added_at) values
  ('2020-01-02', 1, 20200001, '990000000000000301', 'zz_a', 'site', '2019-12-30'),
  ('2020-01-02', 1, 20200001, '990000000000000302', 'zz_b', 'site', '2019-12-31'),  -- posted again later: A's
  ('2020-01-02', 1, 20200002, '990000000000000302', 'zz_b', 'site', '2019-12-31'),
  ('2020-01-02', 1, 20200003, '990000000000000302', 'zz_b', 'site', '2019-12-31');
insert into public.banquet_claims (round, grp, uid, discord_id, by_name) values
  ('2020-01-02', 1, 20200001, '990000000000000302', 'zz_b'),   -- B claims A's: A shared one
  ('2020-01-02', 1, 20200002, '990000000000000302', 'zz_b'),   -- B claims B's own: nobody
  ('2020-01-02', 1, 20200003, '990000000000000301', 'zz_a');   -- A claims B's: B shared one
insert into public.banquet_events (round, grp, uid, kind, discord_id, by_name, at) values
  ('2020-01-02', 1, 20200001, 'open', '990000000000000301', 'zz_a', '2020-01-02 00:10+00'),
  ('2020-01-02', 1, 20200001, 'full', '990000000000000302', 'zz_b', '2020-01-02 00:20+00'),
  ('2020-01-02', 1, 20200002, 'not-yet', '990000000000000301', 'zz_a', '2020-01-02 00:05+00'),
  ('2020-01-02', 1, 20200002, 'clear', '990000000000000301', 'zz_a', '2020-01-02 00:07+00'),   -- Undo: A's does not count
  ('2020-01-02', 1, 20200002, 'open', '990000000000000302', 'zz_b', '2020-01-02 00:30+00'),
  ('2020-01-02', 1, 20200003, 'open', '990000000000000302', 'zz_b', '2020-01-02 02:00+00'),    -- after the first hour
  ('2020-01-02', 2, 30200001, 'open', '990000000000000303', 'zz_c', '2020-01-02 00:01+00');    -- Group 2's
insert into public.banquet_likes (grp, uid, likes, discord_id, by_name, at) values
  (1, 20200001, 100, '990000000000000302', 'zz_b', '2019-12-31'),   -- B first
  (1, 20200001, 150, '990000000000000301', 'zz_a', '2020-01-01'),
  (1, 20200002, 0, '990000000000000301', 'zz_a', '2020-01-01 23:00+00'),
  (1, 20200003, 50, '990000000000000302', 'zz_b', '2020-01-01 21:00+00'),
  (1, 20200003, 50, '990000000000000302', 'zz_b', '2020-01-02 03:00+00'),   -- after the reset: B was first anyway
  (1, 20200004, 10, '990000000000000301', 'zz_a', '2020-01-03'),            -- during the gold rush: its own (050)
  (1, 20200005, 10, '990000000000000301', 'zz_a', '2020-01-09');            -- past its six days: the next one's
set local role authenticated;
select pg_temp.as_(1);
do $$
declare l jsonb; b jsonb;
begin
  l := public.banquet_leaders('2020-01-02');
  assert jsonb_array_length(l -> 'groups') = 1 and not (l -> 'groups' -> 0 ? 'grp'), 'a member: their own group, unnamed by number';
  b := l -> 'groups' -> 0 -> 'boards';
  assert b -> 'scout' -> 'top' -> 0 ->> 'name' = 'zz_b' and (b -> 'scout' -> 'top' -> 0 ->> 'n')::int = 2,
         'scout: B first to check two (A''s undone one is not A''s), got ' || (b -> 'scout')::text;
  assert b -> 'scout' -> 'you' = '{"rank": 2, "n": 1}', 'and A sees their own place';
  assert (b -> 'responder' -> 'people')::int = 2 and (select bool_and((x ->> 'rank')::int = 1 and (x ->> 'n')::int = 1)
           from jsonb_array_elements(b -> 'responder' -> 'top') x), 'responder: one each in the first hour, tied first';
  assert (select jsonb_object_agg(x ->> 'name', (x ->> 'n')::int) from jsonb_array_elements(b -> 'sharer' -> 'top') x) = '{"zz_a": 1, "zz_b": 1}',
         'sharer: a UID first posted and claimed by someone else, got ' || (b -> 'sharer')::text;
  assert (select jsonb_object_agg(x ->> 'name', (x ->> 'n')::int) from jsonb_array_elements(b -> 'likes' -> 'top') x) = '{"zz_a": 2, "zz_b": 2}',
         'likes: the first to note each building in this gold rush, got ' || (b -> 'likes')::text;
  assert position('99000000000000030' in l::text) = 0, 'no Discord ids in the answer';
  assert (select bool_or((x ->> 'you')::boolean) from jsonb_array_elements(b -> 'scout' -> 'top') x), 'your own row says so';
  assert (public.banquet_leaders(all_time => true) ->> 'round') is null, 'all time';
end $$;
-- Built once per 5 minutes: a new check shows only once the last build is that old.
reset role;
insert into public.banquet_events (round, grp, uid, kind, discord_id, by_name, at) values
  ('2020-01-02', 1, 20200099, 'open', '990000000000000301', 'zz_a', '2020-01-02 00:40+00');
set local role authenticated;
select pg_temp.as_(1);
do $$ begin
  assert public.banquet_leaders('2020-01-02') -> 'groups' -> 0 -> 'boards' -> 'scout' -> 'you' ->> 'n' = '1', 'within 5 minutes: the last build';
end $$;
reset role;
update public.banquet_leaders_cache set built_at = now() - interval '6 minutes';
set local role authenticated;
select pg_temp.as_(1);
do $$ begin
  assert public.banquet_leaders('2020-01-02') -> 'groups' -> 0 -> 'boards' -> 'scout' -> 'you' ->> 'n' = '2', 'older: built again';
end $$;
select pg_temp.as_(4);
do $$ declare l jsonb; begin
  l := public.banquet_leaders('2020-01-02');
  assert jsonb_array_length(l -> 'groups') = 2 and (l -> 'groups' -> 1 ->> 'grp')::int = 2, 'a viewer: every group, numbered, but no private list (044), got ' || (select string_agg(coalesce(x ->> 'grp', '?'), ',') from jsonb_array_elements(l -> 'groups') x);
  assert l -> 'groups' -> 1 -> 'boards' -> 'scout' -> 'top' -> 0 ->> 'name' = 'zz_c', 'Group 2''s own boards';
end $$;

-- Every name on a board, not ten (052). Undone after, so the numbers below are unchanged.
reset role;
do $$ begin
  begin
    insert into public.banquet_events (round, grp, uid, kind, discord_id, by_name, at)
    select '2020-01-02', 2, 30200100 + i, 'open', (990000000000000400 + i)::text, 'zz_' || i, '2020-01-02 00:01+00'
      from generate_series(1, 12) i;
    assert jsonb_array_length(public.banquet_leaders_build('2020-01-02', 2::smallint) -> 'scout' -> 'top') = 13, 'all 13 scouts listed';
    raise exception 'undo';
  exception when raise_exception then if sqlerrm <> 'undo' then raise; end if;
  end;
end $$;
set local role authenticated;
select pg_temp.as_(4);

-- ---------------------------------------------------------------- member numbers (047)
-- Viewers only: every member of each group, zeros too, no private list.
do $$ declare s jsonb; one jsonb; begin
  s := public.banquet_member_stats('2020-01-02');
  assert (select array_agg((x ->> 'grp')::int order by 1) from jsonb_array_elements(s -> 'groups') x) = '{1,2}', 'groups 1 and 2, not the private list';
  one := (select jsonb_object_agg(x ->> 'name', jsonb_build_array((x ->> 'uids')::int, (x ->> 'claims')::int, (x ->> 'checks')::int))
            from jsonb_array_elements(s -> 'groups' -> 0 -> 'members') x);
  assert one = '{"zz_a": [1, 1, 3], "zz_b": [3, 2, 3], "zz_v": [0, 0, 0], "zz_w": [0, 0, 0]}', 'Group 1: uids, claims, checks; got ' || one::text;
  assert s -> 'groups' -> 0 -> 'members' -> 0 ->> 'name' = 'zz_b', 'busiest first';
  assert (select x ->> 'checks' from jsonb_array_elements(s -> 'groups' -> 1 -> 'members') x where x ->> 'name' = 'zz_c') = '1', 'Group 2''s own';
  assert position('99000000000000030' in s::text) = 0, 'no Discord ids in the answer';
  assert (public.banquet_member_stats(all_time => true) ->> 'round') is null, 'all time';
end $$;
select pg_temp.as_(1);
do $$ begin
  begin perform public.banquet_member_stats(); raise exception 'member saw it';
  exception when raise_exception then if sqlerrm = 'member saw it' then raise; end if; end;
end $$;
select pg_temp.as_(4);

-- ---------------------------------------------------------------- server nicknames (043)
-- Discord answers A's check with a nickname in this server: it becomes A's name
-- everywhere, every round, and nobody else's of the same old name.
reset role;
update public.banquet_settings set guild_id = 'g1';
insert into vault.secrets (name, secret) values ('banquet_bot_token', 't') on conflict (name) do nothing;
create or replace function extensions.http(req extensions.http_request) returns extensions.http_response language sql as $$
  select row(200, 'application/json', '{}'::extensions.http_header[],
             jsonb_build_object('nick', 'Nyu', 'user', jsonb_build_object('global_name', 'vale'), 'roles', jsonb_build_array('r1'))::text)::extensions.http_response
$$;
update public.banquet_members set checked_at = now() - interval '11 minutes' where discord_id = '990000000000000301';
insert into public.banquet_marks (round, grp, uid, state, by_name, discord_id)
  values ('2020-01-02', 1, 20200003, 'full', 'zz_a', '990000000000000302');   -- B's mark, under A's old name
set local role authenticated;
select pg_temp.as_(1);
do $$ begin assert public.banquet_check() = 'ok', 'checked'; end $$;
reset role;
do $$ begin
  assert (select display from public.banquet_members where discord_id = '990000000000000301') = 'Nyu', 'the server nickname is the name';
  assert not exists (select 1 from public.banquet_uids where discord_id = '990000000000000301' and by_name <> 'Nyu'), 'on their UIDs, every round';
  assert not exists (select 1 from public.banquet_claims where discord_id = '990000000000000301' and by_name <> 'Nyu'), 'claims';
  assert not exists (select 1 from public.banquet_events where discord_id = '990000000000000301' and by_name <> 'Nyu'), 'the activity log';
  assert not exists (select 1 from public.banquet_likes where discord_id = '990000000000000301' and by_name <> 'Nyu'), 'likes';
  assert exists (select 1 from public.banquet_marks where discord_id = '990000000000000301' and by_name = 'Nyu'), 'and their marks';
  assert (select by_name from public.banquet_marks where round = '2020-01-02' and uid = 20200003) = 'zz_a', 'but not a mark of someone else''s by the same old name';
end $$;
-- Moved from Group 2 to Group 1 (045): their site UIDs this round go with them
-- at the role check, one already there by hand is not doubled, and a Discord-read one stays.
reset role;
update public.banquet_members set groups = '{2}', checked_at = now() - interval '11 minutes' where discord_id = '990000000000000301';
insert into public.banquet_uids (round, grp, uid, discord_id, by_name, source) values
  (public.banquet_round(), 2, 45000001, '990000000000000301', 'Nyu', 'site'),
  (public.banquet_round(), 2, 45000002, '990000000000000301', 'Nyu', 'site'),
  (public.banquet_round(), 1, 45000002, '990000000000000301', 'Nyu', 'site'),
  (public.banquet_round(), 2, 45000003, '990000000000000301', 'Nyu', 'discord');
set local role authenticated;
select pg_temp.as_(1);
do $$ begin assert public.banquet_check() = 'ok', 'checked into Group 1'; end $$;
reset role;
do $$ begin
  assert (select groups from public.banquet_members where discord_id = '990000000000000301') = '{1}', 'now Group 1';
  assert (select count(*) from public.banquet_uids where round = public.banquet_round() and discord_id = '990000000000000301'
            and uid in (45000001, 45000002) and grp = 1) = 2, 'site UIDs in the new group, the one there already once';
  assert exists (select 1 from public.banquet_uids where uid = 45000003 and grp = 2) and not exists (select 1 from public.banquet_uids where uid = 45000003 and grp = 1),
         'a Discord-read one stays';
end $$;
delete from public.banquet_uids where uid between 45000001 and 45000003;
-- During Duneside (7 Oct) a copy, the old group keeps its cards; after it, a move.
insert into public.banquet_uids (round, grp, uid, discord_id, by_name, source) values
  ('2026-10-07', 2, 45000011, '990000000000000301', 'Nyu', 'site'),
  ('2026-10-14', 2, 45000012, '990000000000000301', 'Nyu', 'site');
do $$ begin
  perform public.banquet_follow('990000000000000301', '{1}', '2026-10-07');
  assert (select array_agg(grp order by grp) from public.banquet_uids where uid = 45000011) = '{1,2}', 'Duneside: copied';
  perform public.banquet_follow('990000000000000301', '{1}', '2026-10-14');
  assert (select array_agg(grp order by grp) from public.banquet_uids where uid = 45000012) = '{1}', 'after: moved';
  assert public.banquet_follow('990000000000000301', '{1}', '2026-10-14') = 0, 'and a second time, nothing';
  assert public.banquet_follow('990000000000000301', '{}', '2026-10-14') = 0, 'a role removed: their UIDs stay where they are';
end $$;
delete from public.banquet_uids where uid in (45000011, 45000012);

-- No nickname in the server: their Discord display name.
create or replace function extensions.http(req extensions.http_request) returns extensions.http_response language sql as $$
  select row(200, 'application/json', '{}'::extensions.http_header[],
             jsonb_build_object('nick', null, 'user', jsonb_build_object('global_name', 'vale'), 'roles', jsonb_build_array('r1'))::text)::extensions.http_response
$$;
update public.banquet_members set checked_at = now() - interval '11 minutes' where discord_id = '990000000000000301';
set local role authenticated;
select pg_temp.as_(1);
do $$ begin perform public.banquet_check(); end $$;
reset role;
do $$ begin
  assert (select display from public.banquet_members where discord_id = '990000000000000301') = 'vale', 'no nickname: the Discord name';
end $$;
-- Back as the rest of the checks expect it: no server set, Discord out of reach, A as zz_a.
create or replace function extensions.http(req extensions.http_request) returns extensions.http_response
  language sql as $$ select row(503, 'text/plain', '{}'::extensions.http_header[], 'local stand-in: no network')::extensions.http_response $$;
update public.banquet_settings set guild_id = null;
select public.banquet_rename('990000000000000301', 'zz_a');
update public.banquet_members set display = 'zz_a', checked_at = now() where discord_id = '990000000000000301';
set local role authenticated;

-- ---------------------------------------------------------------- review fixes (046)
-- The schedule: the site switches to a gold rush two days before its reset.
reset role;
insert into public.banquet_schedule (round, switch_at) values ('2030-01-10', '2030-01-08 00:00+00');
do $$ begin
  assert public.banquet_round('2030-01-08 00:00+00') = '2030-01-10', 'switched two days ahead';
  assert public.banquet_round('2030-01-07 23:59+00') < '2030-01-10', 'not before';
end $$;
delete from public.banquet_schedule where round = '2030-01-10';
update public.banquet_members set checked_at = now() where discord_id in ('990000000000000301', '990000000000000304');
set local role authenticated;
select pg_temp.as_(1);
do $$ begin
  begin perform public.banquet_schedule_set(current_date + 10); raise exception 'a member set it';
  exception when raise_exception then if sqlerrm = 'a member set it' then raise; end if; end;
  -- A past round's list follows the four-UID rule: A posted one UID in the 2020 round.
  assert not (public.banquet_state('2020-01-02') ->> 'shared')::boolean
     and jsonb_array_length(public.banquet_state('2020-01-02') -> 'banquets') = 0, 'a past round is closed without four of your own';
end $$;
select pg_temp.as_(4);
do $$ declare nx jsonb; begin
  nx := public.banquet_schedule_set(current_date + 10);
  assert nx ->> 'round' = (current_date + 10)::text, 'a viewer sets the next gold rush, got ' || nx::text;
  assert (public.banquet_next() ->> 'switch_at')::timestamptz = ((current_date + 10)::timestamp at time zone 'UTC') - interval '2 days', 'two days before';
  begin perform public.banquet_schedule_set(current_date + 1); raise exception 'too soon allowed';
  exception when raise_exception then if sqlerrm = 'too soon allowed' then raise; end if; end;
  assert public.banquet_schedule_set(current_date + 10, true) = 'null', 'and takes it back';
end $$;
-- Undo of a mark: the mark as it was, the press gone from the log.
select pg_temp.as_(1);
do $$ declare before_ int; c jsonb; begin
  perform public.banquet_mark(10000004, 'open');
  before_ := (select count(*) from jsonb_array_elements(public.banquet_state() -> 'events') x where x ->> 'uid' = '10000004');
  perform public.banquet_mark(10000004, 'full');
  perform public.banquet_mark_undo(10000004);
  c := pg_temp.card(public.banquet_state(), '10000004');
  assert c ->> 'full' is null and c -> 'open' ->> 'by' = 'zz_a', 'back to open, got ' || c::text;
  assert (select count(*) from jsonb_array_elements(public.banquet_state() -> 'events') x where x ->> 'uid' = '10000004') = before_, 'the undone press is gone from the log';
  -- What changed leaves the count out once the list is open to you.
  assert public.banquet_changes(now() - interval '1 minute') -> 'total' = 'null', 'no recount when shared';
end $$;

-- ---------------------------------------------------------------- a stale yes expires
reset role;
update public.banquet_members set checked_at = now() - interval '31 minutes' where discord_id = '990000000000000301';
set local role authenticated;
select pg_temp.as_(1);
do $$
begin
  begin perform public.banquet_state(); raise exception 'stale read';
  exception when raise_exception then if sqlerrm = 'stale read' then raise; end if; end;
end $$;

-- ---------------------------------------------------------------- what a user can reach at all
-- The twelve calls the page makes, nothing else: not the sync (it would let
-- anyone hammer Discord as the bot), not the unfiltered list, not a table, not
-- the vault the bot token is in. Anonymous visitors reach none of it.
reset role;
do $$
declare got text[];
begin
  got := array(select p.proname::text from pg_proc p
                where p.pronamespace = 'public'::regnamespace and p.proname like 'banquet%'
                  and has_function_privilege('authenticated', p.oid, 'execute') order by 1);
  assert got = '{banquet_access_log,banquet_add,banquet_add_many,banquet_changes,banquet_check,banquet_claim,banquet_copies,banquet_edit,banquet_leaders,banquet_likes_set,banquet_mark,banquet_mark_undo,banquet_member_stats,banquet_next,banquet_note_copy,banquet_remove,banquet_round,banquet_schedule_set,banquet_state}',
         'signed-in users can call exactly the page''s functions, got ' || got::text;
  assert not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'banquet%'
                      and has_function_privilege('anon', p.oid, 'execute')), 'anonymous visitors can call nothing';
  assert not exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'banquet%' and c.relkind = 'r'
                      and (has_table_privilege('authenticated', c.oid, 'select') or has_table_privilege('anon', c.oid, 'select')
                           or not c.relrowsecurity)), 'every table closed, with row security on';
  assert not has_table_privilege('authenticated', 'vault.decrypted_secrets', 'select'), 'the bot token stays in the vault';
end $$;

-- The reset rush (056). A gold rush that resets 2030-01-10 00:00 UTC.
reset role;
insert into public.banquet_schedule (round, switch_at) values ('2030-01-10', '2030-01-08 00:00+00');
do $$
begin
  assert public.banquet_near_reset(interval '10 minutes', interval '45 minutes', '2030-01-09 23:55+00'), '5 min before: near';
  assert not public.banquet_near_reset(interval '10 minutes', interval '45 minutes', '2030-01-09 23:45+00'), '15 min before: not';
  assert public.banquet_near_reset(interval '10 minutes', interval '45 minutes', '2030-01-10 00:44+00'), '44 min after: near';
  assert not public.banquet_near_reset(interval '10 minutes', interval '45 minutes', '2030-01-10 00:46+00'), '46 min after: not';
  delete from public.banquet_snap;
  perform public.banquet_warm();
  assert (select count(*) from public.banquet_snap where round = public.banquet_round() and packed is not null)
       = 2 * (select count(*) from public.banquet_groups), 'warmed: every group, both copies';
  assert pg_get_functiondef('public.banquet_check()'::regprocedure) like '%banquet_near_reset(interval ''45 minutes''%',
    'no Discord recheck for a member let in, around a reset';
  assert pg_get_functiondef('public.banquet_sync()'::regprocedure) like '%paused for the reset%', 'the reader rests at the reset';
  assert exists (select 1 from cron.job where jobname = 'banquet-warm'), 'warmed every minute around the reset';
  assert pg_get_functiondef('public.banquet_leaders(date, boolean)'::regprocedure) like '%None built yet%', 'leaderboards: one build (056)';
end $$;
delete from public.banquet_schedule where round = '2030-01-10';

\echo banquet: ok
rollback;
