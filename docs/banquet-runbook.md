# When the banquet page is slow or down

First: `node tools/health-check.mjs`. Then the row that fits.

| What you see | Likely | Do |
|---|---|---|
| Database 401, under 1 s | It is up | The trouble is the person's connection or sign-in |
| Slow, over 5 s, for a minute | Server short of memory | Wait 2 minutes: in the 30 Dec load test it came back by itself |
| No answer for 3 minutes | Stuck | Supabase, Settings, General, Restart project. A few minutes offline |
| Down again after a restart | Too many people for the free server | Bigger compute size (costs money), or wait for the crowd to go |
| Sign-in fails, database 401 | Supabase sign-in | status.supabase.com. People already in can carry on |
| "Could not reach Discord" | Discord | discordstatus.com. The page tries again by itself |

While it is down, anyone who opened the list that day sees their last saved copy.

**Big gold rush** (every fourth, next likely 27 Jan 2027): from 7:45, `python tools/banquet-incident.py record 60`.

**After an incident**, within 2 days: `python tools/banquet-incident.py archive 2026-12-30`, then fill in its README.

**How many it holds** (30 Dec, test project, lists over twice the live size): 120 people, no failures. 400 people twice: once
about a minute of stalling as memory ran out (the first run on a server idle for weeks), once no failures at all. So 400 usually fits,
without much to spare. The database itself was idle; the server's memory is the limit. If it stalls again, have pages ask less often in
a crowd (`every` in banquet_changes: 20, 30, 40 s from 80, 150, 250 pages): 400 people passed twice with that, at a third of the
requests, but updates show up to 40 s late.

**Before changing the database**: run `sh tools/local-db.sh`, keep the old function, and compare timings before and after.
A function in a `where` runs once per row unless it is inside `(select ...)`: that was 30 Dec (059).
