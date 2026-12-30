-- The access check worked out "near the reset?" once per member, on every request:
-- 118 ms with 221 members, 1.2 ms worked out once (30 Dec). Run after 056 and 058.

CREATE OR REPLACE FUNCTION public.banquet_you()
 RETURNS TABLE(discord_id text, display text, groups smallint[], sees_all boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'auth'
AS $function$
  select m.discord_id, m.display, m.groups, m.sees_all
    from public.banquet_members m
    join public.tracker_caller() c on c.discord_id = m.discord_id
   where m.ok and m.checked_at > now() - (select case when public.banquet_near_reset(interval '45 minutes', interval '90 minutes')
                                 then interval '7 days' else interval '30 minutes' end);
$function$;
