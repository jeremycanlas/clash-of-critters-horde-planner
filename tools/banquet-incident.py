"""Records a gold rush, and archives an incident. Read-only on the live database.

  python tools/banquet-incident.py record 60        one line a minute, for 60 minutes
  python tools/banquet-incident.py archive 2026-12-30   that day's activity and recordings, in one folder

Goes to E:/caches/banquet-logs (BANQUET_LOGS to change it). Run archive within
2 days: the database deletes its activity log after that. Discord IDs and UIDs
are scrambled and no names are kept. Needs SUPABASE_DB_URL in .env (ENV_FILE to
change it); with SUPABASE_ACCESS_TOKEN too, server memory is recorded as well.
The key that reads memory is held in memory only, never printed or saved.
"""
import base64, datetime as D, glob, json, os, re, secrets, shutil, subprocess, sys, time, urllib.error, urllib.request

REF = 'bjcumuhpblevbiqzzmli'
SITE = f'https://{REF}.supabase.co'
KEY = 'sb_publishable_oT6efCRk05pz6vICkJUjAA_QKbtp902'  # the public key the site ships
LOGS = os.environ.get('BANQUET_LOGS', 'E:/caches/banquet-logs')
now = lambda: D.datetime.now(D.timezone.utc)

SAMPLE = """select jsonb_build_object('started', pg_postmaster_start_time(),
 'connections', (select jsonb_object_agg(coalesce(state, 'other'), n) from (select state, count(*) n from pg_stat_activity where backend_type = 'client backend' group by 1) t),
 'slowest_s', (select round(max(extract(epoch from now() - query_start))::numeric, 1) from pg_stat_activity where state = 'active' and pid <> pg_backend_pid()),
 'locks_waiting', (select count(*) from pg_locks where not granted),
 'pages', (select count(*) from public.banquet_access where last_at > now() - interval '1 minute'),
 'calls', (select jsonb_object_agg(fn, jsonb_build_array(c, ms)) from (
    select substring(query from '"((?:public|tide)"\\."banquet_[a-z_]+)"') fn, sum(calls) c, round(sum(total_exec_time)) ms
      from pg_stat_statements where query like 'WITH pgrst_source%' group by 1) t where fn is not null))"""


def env():
    out = {}
    for line in open(os.environ.get('ENV_FILE', '.env'), encoding='utf-8'):
        k, _, v = line.strip().partition('=')
        out[k] = v.strip('"\'')
    return out


def psql(url, sql, timeout=20):
    e = dict(os.environ, PGCONNECT_TIMEOUT='8', PGCLIENTENCODING='UTF8',
             PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1000')
    p = subprocess.run(['psql', url, '-XAtq', '-v', 'ON_ERROR_STOP=1'], input=sql, env=e, capture_output=True, text=True, encoding='utf-8', timeout=timeout)
    if p.returncode:
        raise RuntimeError(p.stderr.replace(url, '<url>')[-300:])
    return p.stdout


def web(url, headers=None, body=None):
    t = time.time()
    text = ''
    try:
        r = urllib.request.urlopen(urllib.request.Request(url, data=body, headers={'User-Agent': 'banquet-incident', **(headers or {})}), timeout=15)
        status, text = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        status = e.code
    except Exception as e:
        status = type(e).__name__
    return {'status': status, 'ms': round((time.time() - t) * 1000)}, text


def memory(text):
    """Memory, swap, load and CPU seconds by kind, from the server's metrics page."""
    v = {'cpu_s': {}}
    want = {'node_memory_MemAvailable_bytes': 'free_mb', 'node_memory_SwapFree_bytes': 'swap_free_mb', 'node_memory_SwapTotal_bytes': 'swap_mb',
            'node_load1': 'load1', 'node_vmstat_pswpin': 'swapped_in'}
    for line in text.splitlines():
        if line.startswith('#') or ' ' not in line:
            continue
        name, x = line.rsplit(' ', 1)
        base = name.split('{')[0]
        if base in want:
            v[want[base]] = round(float(x) / 1048576) if base.endswith('_bytes') else float(x)
        m = re.match(r'node_cpu_seconds_total\{.*mode="(\w+)"', name)
        if m:
            v['cpu_s'][m[1]] = round(v['cpu_s'].get(m[1], 0) + float(x), 1)
    return v


def failing(r):
    return r['api']['status'] != 401 or r['auth']['status'] != 200  # 401: up, and refusing someone signed out


def record(minutes):
    e = env()
    auth = None
    if e.get('SUPABASE_ACCESS_TOKEN'):
        _, text = web(f'https://api.supabase.com/v1/projects/{REF}/api-keys?reveal=true', {'Authorization': 'Bearer ' + e['SUPABASE_ACCESS_TOKEN']})
        key = next((k.get('api_key') for k in json.loads(text or '[]') if k.get('name') == 'service_role'), None)
        auth = key and {'Authorization': 'Basic ' + base64.b64encode(f'service_role:{key}'.encode()).decode()}
    print('memory: recorded' if auth else 'memory: not recorded (no working SUPABASE_ACCESS_TOKEN)', flush=True)
    os.makedirs(LOGS, exist_ok=True)
    path = f'{LOGS}/record-{now():%Y-%m-%dT%H%M}Z.jsonl'
    end = time.time() + minutes * 60
    with open(path, 'a', encoding='utf-8') as out:
        while True:
            t = time.time()
            r = {'at': now().isoformat(timespec='seconds')}
            r['api'], _ = web(SITE + '/rest/v1/rpc/banquet_check', {'apikey': KEY, 'Content-Type': 'application/json'}, b'{}')
            r['auth'], _ = web(SITE + '/auth/v1/health', {'apikey': KEY})
            if auth:
                got, text = web(SITE + '/customer/v1/privileged/metrics', auth)
                r['server'] = memory(text) if text else got
            try:
                r['db'] = json.loads(psql(e['SUPABASE_DB_URL'], SAMPLE))
            except Exception as x:
                r['db'] = {'error': str(x)[:300] if isinstance(x, RuntimeError) else type(x).__name__}
            out.write(json.dumps(r) + '\n')
            out.flush()
            if failing(r):
                print(r['at'], 'FAILING', r['api'], r['auth'], flush=True)
            if time.time() + 60 > end:
                break
            time.sleep(max(1, 60 - (time.time() - t)))
    print(path)


def archive(day):
    D.date.fromisoformat(day)
    to = f'{LOGS}/incidents/{day}'
    os.makedirs(to, exist_ok=True)
    salt = secrets.token_hex(16)  # not kept: the scrambled IDs match across these files only
    h = lambda col: f"left(md5('{salt}' || {col}::text), 10)"
    span = f"between timestamptz '{day}' - interval '12 hours' and timestamptz '{day}' + interval '36 hours'"
    both = lambda q: ' union all '.join(q.replace('SRV', s) for s in ('public', 'tide'))
    for name, q in {
        'feed': both(f"select 'SRV' srv, grp, {h('uid')} uid, at from SRV.banquet_feed where at {span}"),
        'events': both(f"select 'SRV' srv, grp, {h('uid')} uid, kind, {h('discord_id')} who, at from SRV.banquet_events where at {span}"),
        'visits': both(f"select 'SRV' srv, {h('discord_id')} who, groups, started_at, last_at, reads, cardinality(copied) copied from SRV.banquet_access where last_at {span}"),
        'jobs': f"select j.jobname, d.status, d.start_time, d.end_time from cron.job_run_details d join cron.job j using (jobid) where d.start_time {span}",
    }.items():
        text = psql(env()['SUPABASE_DB_URL'], f'copy ({q}) to stdout csv header', 60)
        open(f'{to}/{name}.csv', 'w', encoding='utf-8', newline='').write(text)
        print(f'{name}: {len(text.splitlines()) - 1} rows')
    before = (D.date.fromisoformat(day) - D.timedelta(days=1)).isoformat()
    for f in [f for d in (before, day) for f in glob.glob(f'{LOGS}/*{d}*.jsonl')]:
        shutil.copy(f, to)
    if not os.path.exists(f'{to}/README.md'):
        open(f'{to}/README.md', 'w', encoding='utf-8').write(f'# {day}\n\n- When:\n- What members saw:\n- Cause (proven or likely):\n- Fix:\n- How to undo it:\n')
    print(to)


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('record', 'archive'):
        raise SystemExit(__doc__)
    record(float(sys.argv[2])) if sys.argv[1] == 'record' else archive(sys.argv[2])
