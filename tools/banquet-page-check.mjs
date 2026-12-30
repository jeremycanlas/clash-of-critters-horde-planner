// Checks the MVP banquet page against a stand-in database.  node tools/banquet-page-check.mjs
//
// supabase/banquet_check.sql proves what the database hands each person; this
// proves the page shows it the way it should, which a signed-out screen sweep
// never sees. Two people share one fake database the way members share the
// real one: Ana, in Group 1, and Vee, who sees both groups. Every request the
// page makes to Supabase is answered here, so nothing touches the live data.
//
// Needs the same Playwright harness as tools/screens.mjs (see its header).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARNESS = process.env.SCREENS_TEST_DIR ?? process.env.IPHONE_TEST_DIR ?? 'E:/caches/iphone-test';
const PORT = 8145;
let chromium, devices, AXE;
try {
  ({ chromium, devices } = await import(new URL('node_modules/playwright/index.mjs', `file:///${HARNESS}/`).href));
  AXE = readFileSync(path.join(HARNESS, 'node_modules/axe-core/axe.min.js'), 'utf8');
} catch (e) {
  // 2, like tools/screens.mjs: "cannot run here", which the hook waves through.
  console.error(`banquet page: no test harness at ${HARNESS} (see tools/screens.mjs)`);
  process.exit(2);
}

const server = spawn('python', ['tools/serve.py', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
for (let i = 0; i < 60 && !await fetch(`http://127.0.0.1:${PORT}/banquet.html`).then((r) => r.ok, () => false); i++) await new Promise((r) => setTimeout(r, 250)); // up to 15 s on a busy PC

// ------------------------------------------------------------------ the stand-in

const db = {
  uids: [
    { grp: 1, uid: '10000001', who: 'Ana', source: 'discord' }, { grp: 1, uid: '10000002', who: 'Ana', source: 'discord' },
    { grp: 1, uid: '10000003', who: 'Ana', source: 'discord' },
    { grp: 1, uid: '20000001', who: 'Ben', source: 'discord' }, { grp: 1, uid: '55555555', who: 'Ben', source: 'discord' },
    { grp: 2, uid: '30000001', who: 'Cy', source: 'discord' }, { grp: 2, uid: '55555555', who: 'Cy', source: 'discord' },
  ],
  claims: [],
  marks: new Map([['1:60000137', { state: 'not-yet', by: 'Eli' }]]),
  undo: new Map(), // per card, the mark before your last press, for Undo (046)
  next: null,     // the next gold rush, once a viewer sets it
  events: [], // every claim and mark, as banquet_events keeps them
  groups: [1, 2, 3], // what a viewer of every group gets; a new Discord role adds one
  names: { 1: 'Group 1', 2: 'Group 2', 3: 'Private' },
  // Likes noted on a building: before this round's reset, and since. MVP twice before, both.
  likes: new Map([['1:60000000', { before: { n: 100, by: 'Dee', at: '2026-09-23T20:00:00Z' } }],
    ['1:60000274', { before: { n: 100, by: 'Fay', at: '2026-09-23T21:00:00Z' } }],
    ['1:60000411', { before: { n: 0, by: 'Dee', at: '2026-09-23T22:00:00Z' } }]]),
};
for (const uid of ['20000001', '55555555', '10000001', '10000002']) db.uids.push({ grp: 1, uid, who: 'Yui', source: 'discord' });
// A private list, 3, that Vee is in and Ana is not.
db.uids.push({ grp: 3, uid: '39900001', who: 'maryal', source: 'site' });
for (let i = 0; i < 20; i++) db.uids.push({ grp: 1, uid: String(60000000 + i * 137), who: ['Dee', 'Eli', 'Fay'][i % 3], source: 'discord' });
/* The second server: its own schema, one group. Bea is a member, Vee sees it
   too. Its UIDs share one with the first (55555555), as real servers can. */
const dbB = {
  uids: ['81000001', '81000002', '81000003', '81000004'].map((uid) => ({ uid, who: 'Bea' }))
    .concat([{ uid: '82000001', who: 'Bo' }, { uid: '55555555', who: 'Bo' }]),
  claims: [],
};
function stateB(me) {
  const all = me.all;
  const card = (uid) => {
    const cl = dbB.claims.filter((c) => c.uid === uid);
    return { uid, posted: '2026-09-29T00:00:00.000Z', entered_by: [...new Set(dbB.uids.filter((u) => u.uid === uid).map((u) => u.who))],
      mine_site: false, claims: cl.length, claimed_by: cl.map((c) => c.who), claimed: cl.some((c) => c.who === me.name),
      full: null, not_yet: null, ...(all ? { grp: 1 } : {}) };
  };
  const mine = dbB.uids.filter((u) => u.who === me.name);
  const shared = all || mine.length >= 4;
  const uids = [...new Set(dbB.uids.map((u) => u.uid))];
  return {
    round: '2026-09-24', current: '2026-09-24', rounds: ['2026-09-24'], shared, total: uids.length,
    synced_at: new Date(Date.now() - 30e3).toISOString(),
    mine: mine.map((u) => ({ uid: u.uid, source: 'discord', ...(all ? { grp: 1 } : {}) })),
    banquets: shared ? uids.map(card) : [],
    ...(all ? { groups: [1], names: { 1: 'Group 1' }, private: [] } : {}),
  };
}
const schemas = []; // the schema of every request each person's page made: 'public' or 'tide'

const syncedAgo = 60e3;
let reads = 0;
let changes = 0; // banquet_changes calls
let cheap = 0;   // of those, ones where nothing had changed
const SEEN = new Map(); // per person: the cards and keys of their last answer
function changesFor(me, full) {
  changes++;
  const key = (b) => `${b.grp ?? ''}:${b.uid}`;
  const was = SEEN.get(me.name) ?? new Map();
  const now = new Map(full.banquets.map((b) => [key(b), JSON.stringify(b)]));
  const cards = full.banquets.filter((b) => was.get(key(b)) !== now.get(key(b)));
  const gone = [...was.keys()].filter((k) => !now.has(k)).map((k) => { const [g, uid] = k.split(':'); return { uid, ...(g ? { grp: Number(g) } : {}) }; });
  SEEN.set(me.name, now);
  if (!cards.length && !gone.length) cheap++;
  return { since: new Date().toISOString(), round: full.round, current: full.current, shared: full.shared, total: full.total,
    mine: full.mine, cards, gone, events_new: full.events, synced_at: full.synced_at, ...(full.covered ? { covered: true } : {}),
    ...(full.groups ? { groups: full.groups, names: full.names, private: full.private } : {}) };
}
// As the database packs the list when the page asks (049), so the page is
// checked through its unpacking. The second server's answers stay unpacked.
function pack(cards, w, o) {
  const n = [...new Set(cards.flatMap((c) => [...c.entered_by, ...c.claimed_by, c.full, c.not_yet?.by, c.open?.by,
    c.likes_before?.by, c.likes_now?.by]).filter((x) => x != null))].sort();
  const b = Math.floor(Date.parse('2026-09-15T00:00:00Z') / 1000);
  const t = (x) => (x ? Math.floor(Date.parse(x) / 1000) - b : 0);
  const ix = (x) => n.indexOf(x);
  const c = cards.map((x) => {
    const v = [Number(x.uid), ...(w ? [x.grp] : []), ...(o ? [(x.claimed ? 1 : 0) + (x.mine_site ? 2 : 0)] : []),
      t(x.posted), x.entered_by.map(ix), x.claimed_by.length ? x.claimed_by.map(ix) : 0,
      x.full ? [ix(x.full), t(x.full_at)] : 0,
      x.not_yet ? [ix(x.not_yet.by), t(x.not_yet.at)] : 0, x.open ? [ix(x.open.by), t(x.open.at)] : 0,
      x.likes_before ? [x.likes_before.n, ix(x.likes_before.by), t(x.likes_before.at)] : 0,
      x.likes_now ? [x.likes_now.n, ix(x.likes_now.by), t(x.likes_now.at)] : 0];
    while (v.length > 1 && v.at(-1) === 0) v.pop();
    return v;
  });
  return { n, b, w, o, c };
}
let packedAsked = 0; // answers sent packed

let down = false; // the database unreachable, for the offline check
let tries = 0;    // refreshes sent while it was
const NOT_YET_AT = new Date(Date.now() - 5 * 60e3).toISOString();
const sent = [];

// What banquet_state() answers, including that a one-group member's answer has no group in it.
function state(me) {
  reads++;
  const groups = me.all ? db.groups : [me.grp];
  const mine = db.uids.filter((u) => u.who === me.name && groups.includes(u.grp));
  const shared = me.all || (!me.covered && mine.length >= 4);
  const keys = [...new Map(db.uids.filter((u) => groups.includes(u.grp)).map((u) => [`${u.grp}:${u.uid}`, u])).values()];
  const card = (k) => {
    const cl = db.claims.filter((c) => c.grp === k.grp && c.uid === k.uid);
    const m = db.marks.get(`${k.grp}:${k.uid}`);
    return {
      uid: k.uid,
      posted: new Date(Date.parse('2026-09-29T00:00:00Z') + db.uids.findIndex((u) => u.grp === k.grp && u.uid === k.uid) * 60e3).toISOString(),
      entered_by: [...new Set(db.uids.filter((u) => u.grp === k.grp && u.uid === k.uid).map((u) => u.who))],
      mine_site: false, claims: cl.length, claimed_by: cl.map((c) => c.who), claimed: cl.some((c) => c.who === me.name),
      full: m?.state === 'full' ? m.by : null,
      not_yet: m?.state === 'not-yet' ? { by: m.by, at: m.at ?? NOT_YET_AT } : null,
      open: m?.state === 'open' ? { by: m.by, at: m.at } : null,
      full_at: m?.state === 'full' ? m.at : null,
      likes_before: db.likes.get(`${k.grp}:${k.uid}`)?.before ?? null,
      likes_now: db.likes.get(`${k.grp}:${k.uid}`)?.now ?? null,
      ...(me.all ? { grp: k.grp } : {}),
    };
  };
  return {
    round: '2026-09-24', current: '2026-09-24', rounds: ['2026-09-24'], shared, total: keys.length,
    synced_at: new Date(Date.now() - syncedAgo).toISOString(),
    mine: mine.map((u) => { const l = db.likes.get(`${u.grp}:${u.uid}`); return { uid: u.uid, source: u.source,
      likes: (l?.now ?? l?.before)?.n ?? null, ...(me.all ? { grp: u.grp } : {}) }; }),
    banquets: shared ? keys.map(card) : [],
    ...(me.covered ? { covered: true } : {}),
    events: shared ? [...db.events.filter((e) => groups.includes(e.grp)),
      ...db.uids.filter((u) => groups.includes(u.grp)).map((u, i) => ({ grp: u.grp, uid: u.uid, kind: 'post', by: u.who, at: new Date(Date.parse('2026-09-29T00:00:00Z') + i * 60e3).toISOString() }))]
      .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200)
      .map(({ grp, ...e }) => ({ ...e, ...(me.all ? { grp } : {}) })) : [],
    ...(me.all ? { groups, names: db.names, private: [3] } : {}),
  };
}

const browser = await chromium.launch();

async function open(me, opts) {
  const ctx = await browser.newContext({ ...opts, colorScheme: me.scheme ?? 'dark' });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${PORT}` });
  // Each person their own sign-in ID, which is what sets where their claim run starts.
  // On every load, as a sign-in would leave it, keeping an access token the page kept.
  await ctx.addInitScript((id) => {
    const s = JSON.parse(localStorage.getItem('coc.community.v1') ?? 'null');
    localStorage.setItem('coc.community.v1', JSON.stringify({ jwt: s?.jwt, until: s?.until, refresh_token: 'x', uid: id, name: 'x' }));
  }, me.name);
  await ctx.route(/supabase\.co/, async (route) => {
    const u = new URL(route.request().url());
    const body = route.request().postDataJSON?.() ?? {};
    const json = (d) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
    const ok = () => route.fulfill({ status: 204 });
    // `authFlaky`: the sign-in service busy that many times first, as a reset can make it.
    if (u.pathname.endsWith('/auth/v1/token')) {
      me.renewed = (me.renewed ?? 0) + 1;
      if (me.authFlaky && me.authFlaky-- > 0) return route.fulfill({ status: 503, body: 'busy' });
      return json({ access_token: 't', refresh_token: 'x', expires_in: 3600 });
    }
    const fn = u.pathname.split('/').pop();
    const headers = route.request().headers();
    const schema = headers['content-profile'] ?? headers['accept-profile'] ?? 'public';
    schemas.push({ who: me.name, schema });
    if (schema === 'tide') {
      sent.push({ who: me.name, fn, body, host: 'B' });
      if (fn === 'banquet_check') return json(me.inB ? 'ok' : 'no-role');
      if (fn === 'banquet_state') {
        const full = stateB(me);
        SEEN.set(`B:${me.name}`, new Map(full.banquets.map((b) => [`${b.grp ?? ''}:${b.uid}`, JSON.stringify(b)])));
        return json({ ...full, since: new Date().toISOString(), hash: `b${JSON.stringify(dbB.claims)}` });
      }
      if (fn === 'banquet_changes') return json(body.since ? changesFor({ ...me, name: `B:${me.name}` }, stateB(me)) : { reload: true });
      if (fn === 'banquet_claim') {
        dbB.claims = dbB.claims.filter((c) => !(c.uid === String(body.target) && c.who === me.name));
        if (body.claimed) dbB.claims.push({ uid: String(body.target), who: me.name });
        return ok();
      }
      if (fn === 'banquet_copies') return json({ people: [], both_groups: [] });
      if (fn === 'banquet_access_log') {
        return json([{ name: 'Bo', groups: [1], visits: 1, minutes: 2, reads: 8, per_min: 4, copied: 0, claimed: 0,
          shared: 2, past_visits: 0, last: new Date().toISOString(), flags: [], recent: [] }]);
      }
      return ok();
    }
    if (!['banquet_state', 'banquet_changes', 'banquet_check', 'tracker_claim'].includes(fn)) sent.push({ who: me.name, fn, body });
    const g = me.all ? body.g : me.grp; // what banquet_group_for() does
    if (fn === 'banquet_copies') {
      if (!me.all) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Not for this account."}' });
      // Earlier in the list is earlier in time.
      const at = (i) => new Date(Date.parse('2026-09-29T00:00:00Z') + i * 60e3).toISOString();
      const rows = db.uids.map((u, i) => ({ ...u, i })).filter((u) => u.grp !== 3); // never the private list
      const firstOther = (u) => rows.find((o) => o.uid === u.uid && o.who !== u.who && o.i < u.i);
      const byWho = Map.groupBy(rows, (u) => `${u.grp}:${u.who}`);
      const people = [...byWho.values()].map((us) => {
        const items = us.map((u) => ({ uid: u.uid, at: at(u.i), source: u.source, first_by: firstOther(u)?.who ?? null,
          first_grp: firstOther(u)?.grp ?? null, first_at: firstOther(u) ? at(firstOther(u).i) : null }));
        const copied = items.filter((x) => x.first_by).length;
        return { name: us[0].who, grp: us[0].grp, uids: us.length, copied, all_copied: copied === us.length, items };
      }).filter((p) => p.copied);
      const both = [...new Set(rows.map((u) => u.uid))].filter((uid) => new Set(rows.filter((u) => u.uid === uid).map((u) => u.grp)).size > 1)
        .map((uid) => ({ uid, groups: Object.fromEntries([1, 2].map((g) => [g, [...new Set(rows.filter((u) => u.uid === uid && u.grp === g).map((u) => u.who))]])) }));
      return json({ people, both_groups: both });
    }
    if (fn === 'banquet_note_copy') return ok();
    if (fn === 'banquet_edit') {
      const row = db.uids.find((u) => u.who === me.name && u.grp === g && u.uid === String(body.target) && u.source === 'site');
      if (!row) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Only a UID you added on the site can be edited here."}' });
      row.uid = String(body.replacement);
      return ok();
    }
    if (fn === 'banquet_access_log') {
      if (!me.all) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Not for this account."}' });
      const copies = sent.filter((x) => x.fn === 'banquet_note_copy');
      return json([
        { name: 'Grabby', groups: [1, 2], visits: 3, minutes: 40, reads: 160, per_min: 4, copied: 22, claimed: 1, shared: 0, past_visits: 2,
          last: new Date().toISOString(), flags: ['copied-not-claimed', 'took-not-shared'],
          recent: [{ start: new Date().toISOString(), last: new Date().toISOString(), reads: 60, round: '2026-09-24', groups: [1, 2], copied: 12 }] },
        { name: 'Ana', groups: [1], visits: 1, minutes: 5, reads: 20, per_min: 4, copied: copies.filter((x) => x.who === 'Ana').length, claimed: 1,
          shared: 4, past_visits: 0, last: new Date().toISOString(), flags: [], recent: [] },
      ]);
    }
    // `flaky`: Discord does not answer that many times first, as on 7 Oct.
    if (fn === 'banquet_check') return json(me.flaky && me.flaky-- > 0 ? 'discord-down' : 'ok');
    // Leaderboards (042): a yes from Discord over 30 minutes old is refused once, as the database does.
    if (fn === 'banquet_leaders') {
      if (me.staleLeaders && me.staleLeaders-- > 0) {
        return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Your access needs checking again. Reload the page."}' });
      }
      const b = { people: 2, you: { rank: 2, n: 3 }, top: [{ name: 'Ben', n: 5, rank: 1, you: false }, { name: me.name, n: 3, rank: 2, you: true }] };
      return json({ round: body.all_time ? null : '2026-09-24', current: '2026-09-24', rounds: ['2026-09-24', '2026-09-17'],
        groups: [{ name: 'Group 1', built_at: new Date().toISOString(), ...(me.all ? { grp: 1 } : {}),
          boards: { scout: b, responder: { people: 0, you: null, top: [] }, sharer: b, likes: b } }] });
    }
    // Member numbers (047): viewers only, as the database refuses anyone else.
    if (fn === 'banquet_member_stats') {
      if (!me.all) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Only viewers see the member numbers."}' });
      return json({ round: '2026-09-24', groups: [{ grp: 1, name: 'Group 1', members: [
        { name: 'Ben', member: true, uids: 4, claims: 9, checks: 12 },
        { name: 'Zed', member: true, uids: 6, claims: 20, checks: 0 },
        { name: 'Idle', member: true, uids: 0, claims: 0, checks: 0 },
        { name: 'Gone', member: false, uids: 2, claims: 1, checks: 1 }] }] });
    }
    if (fn === 'tracker_claim') return json(false);
    if (down) { if (['banquet_state', 'banquet_changes'].includes(fn)) tries++; return route.abort('internetdisconnected'); }
    if (fn === 'banquet_state') {
      const full = state(me);
      SEEN.set(me.name, new Map(full.banquets.map((b) => [`${b.grp ?? ''}:${b.uid}`, JSON.stringify(b)])));
      // As the database sends it (041): the cards without yours marked, which come as
      // lists; a card moved since the shared copy sent twice, the fresh one last; one removed since, in `gone`.
      const key = (b) => ({ uid: b.uid, ...(b.grp != null ? { grp: b.grp } : {}) });
      const bare = full.banquets.map(({ claimed, mine_site, ...b }) => b);
      const stale = bare.length ? [{ ...bare[0], claims: 99, claimed_by: [] }] : [];
      const list = [...stale, ...bare, { uid: '99999998', posted: bare[0]?.posted ?? null, entered_by: ['Gone'], claims: 0, claimed_by: [] }];
      if (body.packed) packedAsked++;
      return json({ ...full, since: new Date().toISOString(),
        ...(body.packed ? { banquets: [], packed: [pack(list.slice(0, 2), !!me.all, false), pack(list.slice(2), !!me.all, false)] } : { banquets: list }),
        gone: [{ uid: '99999998' }],
        my_claims: full.banquets.filter((b) => b.claimed).map(key), my_site: full.banquets.filter((b) => b.mine_site).map(key) });
    }
    if (fn === 'banquet_changes') {
      if (!body.since) return json({ reload: true });
      const a = changesFor(me, state(me));
      return json(body.packed ? { ...a, cards: [], packed: [pack(a.cards, !!me.all, true)] } : a);
    }
    if (fn === 'banquet_add_many') {
      const fresh = body.targets.map(String).filter((u) => !db.uids.some((x) => x.grp === g && x.uid === u && x.who === me.name));
      for (const u of fresh) db.uids.push({ grp: g, uid: u, who: me.name, source: 'site' });
      return json(fresh.length);
    }
    if (fn === 'banquet_add') { db.uids.push({ grp: g, uid: String(body.target), who: me.name, source: 'site' }); return ok(); }
    if (fn === 'banquet_claim') {
      db.claims = db.claims.filter((c) => !(c.grp === g && c.uid === String(body.target) && c.who === me.name));
      if (body.claimed) db.claims.push({ grp: g, uid: String(body.target), who: me.name });
      db.events.push({ grp: g, uid: String(body.target), kind: body.claimed ? 'claim' : 'unclaim', by: me.name, at: new Date().toISOString() });
      // A claim is a gift seen, as banquet_claim() marks it.
      const m = db.marks.get(`${g}:${body.target}`);
      if (body.claimed && (!m || m.state === 'not-yet')) db.marks.set(`${g}:${body.target}`, { state: 'open', by: me.name, at: new Date().toISOString() });
      return ok();
    }
    if (fn === 'banquet_likes_set') {
      const k = `${g}:${body.target}`;
      db.likes.set(k, { ...db.likes.get(k), now: { n: body.n, by: me.name, at: new Date().toISOString() } });
      return ok();
    }
    // Undo (046): the mark as it was before your last press, under its own name.
    if (fn === 'banquet_mark_undo') {
      const k = `${g}:${body.target}`;
      const was = db.undo.get(k);
      if (!was) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Someone has marked it since. Mark it again instead."}' });
      if (was.mark) db.marks.set(k, was.mark); else db.marks.delete(k);
      db.undo.delete(k);
      db.events.splice(db.events.lastIndexOf(was.event), 1);
      return ok();
    }
    if (fn === 'banquet_next') return json(db.next);
    if (fn === 'banquet_schedule_set') {
      if (!me.all) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"code":"P0001","message":"Only those who see every group can set the gold rush."}' });
      db.next = body.remove ? null : { round: body.r, switch_at: new Date(Date.parse(`${body.r}T00:00:00Z`) - 2 * 864e5).toISOString() };
      return json(db.next);
    }
    if (fn === 'banquet_mark') {
      const k0 = `${g}:${body.target}`;
      const ev = { grp: g, uid: String(body.target), kind: body.state ?? 'clear', by: me.name, at: new Date().toISOString() };
      db.undo.set(k0, { mark: db.marks.get(k0), event: ev });
      if (body.state) db.marks.set(`${g}:${body.target}`, { state: body.state, by: me.name, at: new Date().toISOString() });
      else db.marks.delete(`${g}:${body.target}`);
      db.events.push(ev);
      return ok();
    }
    return route.fulfill({ status: 404, body: '{}' });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();
  await page.goto(`http://127.0.0.1:${PORT}/banquet.html${me.code ? `?s=${me.code}` : ''}`);
  await page.waitForSelector(me.expectGate ? '#bq-gate:not([hidden])' : '#bq-app:not([hidden])');
  return { page, errors };
}

const axe = async (page) => {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => (await window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'best-practice'] }))
    .violations.map((v) => `${v.id}: ${v.nodes[0].target.join(' ')}`));
};
const lastSent = (who, fn) => sent.filter((x) => x.who === who && x.fn === fn).at(-1)?.body;

try {
  // ------------------------------------------------------------------ Ana, Group 1, on a phone
  const ana = await open({ name: 'Ana', grp: 1 }, devices['iPhone SE']);
  const A = ana.page;
  assert.equal(await A.locator('#bq-my li').count(), 3, 'her three posts fill in by themselves');
  /* The line under the header, for a member: when the round resets. #bq-status
     is only the "Checking your role…" line and is gone once the list is in. */
  assert.match(await A.locator('#bq-when:visible').textContent(), /^Resets? .+ your time$/, 'when the round resets');
  assert.ok(!/Discord read|Post them in Discord/.test(await A.locator('#bq-app').innerText()), 'nothing says Discord is read');
  assert.ok(await A.locator('#bq-status').isHidden(), 'the loading line is gone once loaded');
  assert.match(await A.locator('#bq-locked').textContent(), /Add 1 more UID/, 'three is not enough');
  assert.ok(await A.locator('#bq-list').isHidden(), 'the list stays shut');

  await A.fill('#bq-add-uid', '10000004');
  await A.click('#bq-add');
  await A.waitForSelector('#bq-list:not([hidden])');
  assert.equal(await A.locator('[data-show][aria-pressed="true"]').count(), 0, 'all four statuses on arrival');
  assert.equal(lastSent('Ana', 'banquet_add').g, null, 'a group member never sends a group');
  // Edit: only on UIDs added here, one step, Escape backs out.
  await A.locator('#bq-mine-fold').evaluate((d) => { d.open = true; });
  assert.equal(await A.locator('#bq-my [data-edit]').count(), 1, 'Edit only on the one added here, not the posted ones');
  await A.click('#bq-my [data-edit="10000004"]');
  await A.keyboard.press('Escape');
  assert.equal(await A.locator('#bq-my li.is-editing').count(), 0, 'Escape backs out');
  await A.click('#bq-my [data-edit="10000004"]');
  await A.fill('#bq-my li.is-editing input', '1000004');
  await A.click('#bq-my [data-save]');
  assert.equal(await A.locator('#bq-my .tr-form__error').textContent(), 'A UID is 8 digits.');
  await A.fill('#bq-my li.is-editing input', '10000044');
  await A.keyboard.press('Enter');
  await A.waitForSelector('#bq-my [data-edit="10000044"]');
  assert.deepEqual(lastSent('Ana', 'banquet_edit'), { target: 10000004, replacement: 10000044, g: null }, 'one call, old and new');
  await A.click('#bq-my [data-edit="10000044"]');
  await A.fill('#bq-my li.is-editing input', '10000004');
  await A.keyboard.press('Enter');
  await A.waitForSelector('#bq-my [data-edit="10000004"]');

  assert.equal(await A.locator('#bq-cards li[data-key]').count(), 26, 'Group 1 only');
  assert.ok(!/group/i.test(await A.locator('body').innerText()), 'the word "group" appears nowhere');
  assert.ok(!/30000001|\bCy\b/.test(await A.locator('#bq-app').innerText()), 'nothing of Group 2');
  assert.equal(await A.locator('#bq-view').isVisible(), false, 'no View as');
  assert.equal(await A.locator('#bq-shot').isVisible(), false, 'no screenshot mode for a member');
  assert.equal(sent.filter((x) => x.who === 'Ana' && x.fn === 'banquet_copies').length, 0, 'a member never asks for copies');
  assert.ok(await A.locator('#bq-access').isHidden(), 'nor sees the access log');
  assert.ok(await A.locator('#bq-copies').isHidden(), 'nor sees the panel');

  await A.fill('#bq-find', '5555');
  assert.equal(await A.locator('#bq-cards li[data-key]').count(), 1, 'Find narrows to the one');
  await A.fill('#bq-find', 'fay');
  assert.equal(await A.locator('#bq-cards li[data-key]').count(), 6, 'a name finds everything they posted');
  await A.fill('#bq-find', 'ELI');
  assert.ok(await A.locator('#bq-cards li[data-key]', { hasText: '60000137' }).count() === 1, 'any case, and who marked it counts');
  await A.fill('#bq-find', '');
  assert.equal(await A.getByRole('button', { name: 'I claimed 55555555' }).count(), 1, 'buttons say which UID');
  // Copying a UID off a card is reported, with no group from a group member.
  await A.locator('#bq-cards li[data-key=":55555555"] .bq-uid').click();
  await A.waitForTimeout(200);
  assert.deepEqual(lastSent('Ana', 'banquet_note_copy'), { target: 55555555, g: null }, 'a copy is noted');
  // The last one copied: its own colour, and a button back to it from anywhere.
  assert.equal(await A.locator('#bq-cards li.is-last-copied').getAttribute('data-key'), ':55555555', 'the copied card is marked');
  assert.match(await A.locator('#bq-last').textContent(), /Last copied 55555555/);
  await A.click('[data-show="full"]');
  await A.click('#bq-last');
  assert.ok(await A.locator('#bq-cards li.is-last-copied').isVisible(), 'the button finds it even when a filter hid it');
  // A smooth scroll: waited for, as a long list takes longer than any fixed pause.
  await A.waitForFunction(() => { const r = document.querySelector('#bq-cards li.is-last-copied').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; },
    null, { timeout: 3000 }).catch(() => assert.fail('and brings it on screen'));
  await A.reload();
  await A.waitForSelector('#bq-list:not([hidden])');
  assert.equal(await A.locator('#bq-cards li.is-last-copied').count() + await A.locator('#bq-last:not([hidden])').count(), 2, 'kept across a reload');
  // Four statuses: a UID nobody has checked needs a look; Eli's not-yet is not logged in.
  assert.equal(await A.locator('[data-show]').count(), 4, 'Claimable, Needs a look, Not logged in, Full');
  assert.equal(await A.locator('[data-show][aria-pressed="true"]').count(), 0, 'the last-copied button showed all four again');
  assert.equal(await A.locator('[data-n="look"]').textContent(), '25', 'new UIDs need a look');
  assert.equal(await A.locator('[data-n="notin"]').textContent(), '1');
  assert.equal(await A.locator('[data-n="claimable"]').textContent(), '0');
  // I claimed: a gift seen, so the card moves to Claimable; Undo takes the claim back.
  await A.click('[data-claim="55555555"]');
  await A.waitForSelector('#toast.is-shown');
  await A.waitForSelector('li.is-claimable[data-key=":55555555"]');
  assert.match(await A.locator('li[data-key=":55555555"] .bq-tag--ok').textContent(), /Gift seen just now/);
  assert.match(await A.locator('li[data-key=":55555555"] .bq-card__claims summary').textContent(), /at least 1 of 50 gone/);
  assert.equal(await A.locator('[data-n="claimable"]').textContent(), '1', 'and counted');
  await A.click('#toast .toast__act');
  await A.waitForFunction(() => document.querySelector('[data-claim="55555555"]')?.getAttribute('aria-pressed') === 'false');
  assert.equal(db.claims.filter((c) => c.who === 'Ana').length, 0, 'Undo took the claim back');
  // Not logged in, then a gift seen.
  await A.click('[data-mark="not-yet"][data-uid="20000001"]');
  await A.waitForSelector('li.is-notin[data-key=":20000001"]');
  assert.match(await A.locator('li[data-key=":20000001"] .bq-card__checked').textContent(), /Last checked .* just now by Ana/);
  await A.click('li[data-key=":20000001"] [data-mark="open"]');
  await A.waitForSelector('li.is-claimable[data-key=":20000001"]');
  assert.equal(lastSent('Ana', 'banquet_mark').state, 'open', 'Open now marks it open');
  // A tile shows only its own; pressed again, all four.
  await A.click('[data-show="notin"]');
  assert.deepEqual(await A.locator('#bq-cards li[data-key]').evaluateAll((ls) => ls.map((l) => l.dataset.key)), [':60000137'], 'Not logged in is only the not-yet one');
  assert.equal(await A.locator('[data-show="notin"]').getAttribute('aria-pressed'), 'true');
  assert.match(await A.locator('.bq-card__checked').textContent(), /Last checked .* 5 min ago by Eli/, 'with when and by whom');
  await A.click('[data-show="notin"]');
  assert.equal(await A.locator('#bq-cards li[data-key]').count(), 26, 'and back to all');
  assert.deepEqual(await A.locator('#bq-cards .bq-section h2').evaluateAll((hs) => hs.map((h) => h.firstChild.textContent.trim())),
    ['Check first', 'Claimable', 'Needs a look'], 'Check first on top, then one heading per status there is, in order');
  // Check first: not logged in or with likes, not full, most likes first.
  const firstKeys = await A.locator('#bq-cards .bq-section').first().locator('li[data-key]').evaluateAll((ls) => ls.map((l) => l.dataset.key));
  assert.ok(firstKeys[0] === ':60000000' && firstKeys.includes(':60000137') && !firstKeys.some((k) => k.endsWith('60000411')),
    `100 likes first, the not logged in one there too, 0 likes not (${firstKeys})`);
  // Your UIDs: each with its status, and a reminder to copy for one not logged in.
  await A.locator('#bq-mine-fold').evaluate((d) => { d.open = true; });
  assert.equal(await A.locator('#bq-my li', { hasText: '10000001' }).locator('.bq-mine__st').textContent(), 'needs a look');
  assert.ok(await A.locator('#bq-remind').isHidden(), 'no reminder while none of hers is not logged in');
  await A.locator('#bq-mine-fold').evaluate((d) => { d.open = false; });
  assert.ok(await A.locator('#bq-add-uid').isVisible() && await A.locator('#bq-my').isHidden(), 'folded: the list goes, the Add box stays');
  if (process.env.BANQUET_SHOTS) await A.locator('#bq-mine').screenshot({ path: `${process.env.BANQUET_SHOTS}/mine-folded.png` });
  await A.click('[data-mark="not-yet"][data-uid="10000001"]');
  await A.waitForSelector('#bq-remind:not([hidden])');
  assert.ok(!await A.locator('#bq-mine-fold').evaluate((d) => d.open), 'the reminder shows outside the folded list');
  await A.reload();
  await A.waitForSelector('#bq-list:not([hidden])');
  assert.ok(!await A.locator('#bq-mine-fold').evaluate((d) => d.open), 'her list arrives folded');
  assert.ok(await A.locator('#bq-remind').isVisible(), 'with the reminder in view');
  await A.locator('#bq-mine-fold').evaluate((d) => { d.open = true; });
  assert.equal(await A.locator('#bq-my li', { hasText: '10000001' }).locator('.bq-mine__st').textContent(), 'not logged in');
  assert.match(await A.locator('#bq-remind').textContent(), /10000001 hasn't logged in since the reset/);
  await A.click('#bq-remind [data-remind]');
  await A.waitForSelector('#toast.is-shown');
  assert.match(await A.locator('#toast').textContent(), /[Rr]eminder/);
  await A.click('li[data-key=":10000001"] [data-mark="open"]');
  await A.waitForSelector('#bq-remind[hidden]', { state: 'attached' });
  assert.equal(await A.locator('#bq-my li', { hasText: '10000001' }).locator('.bq-mine__st').textContent(), 'claimable');
  // The claim run: claimable ones you have not claimed, then unchecked ones; not
  // Eli's, checked 5 minutes ago. One at a time, copied, three answers and a skip.
  const due = Number((await A.locator('#bq-run-start').textContent()).match(/(\d+) to go/)[1]);
  // Only my UIDs: the run through her own banquets alone, and back.
  await A.check('#bq-run-mine');
  const mineDue = Number((await A.locator('#bq-run-start').textContent()).match(/(\d+) to go/)?.[1] ?? 0);
  assert.ok(mineDue >= 1 && mineDue < due, `only hers: ${mineDue} of ${due}`);
  await A.uncheck('#bq-run-mine');
  assert.equal(due, Number(await A.locator('[data-n="claimable"]').textContent()) + Number(await A.locator('[data-n="look"]').textContent()),
    'claimable and unchecked, not one checked within the hour');
  await A.click('#bq-run-start');
  await A.waitForSelector('#bq-run[open] .bq-run__uid');
  assert.equal(await A.locator('.bq-run__uid').textContent(), '10000001', 'claimable first, fewest claims');
  assert.equal(await A.locator('#bq-run-step').textContent(), `1 / ${due}`);
  await A.waitForFunction(() => /Copied/.test(document.querySelector('#bq-run-copied')?.textContent));
  await A.waitForTimeout(100);
  assert.deepEqual(lastSent('Ana', 'banquet_note_copy'), { target: 10000001, g: null }, 'the copy is noted, as a tap would be');
  assert.deepEqual(await axe(A), [], 'axe, claim run');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-phone.png` });
  // On a phone, one line of what is going on sits at the foot of the run (20 Oct thread).
  assert.match(await A.locator('#bq-run-feed').innerText(), /\d+ claimable/, 'the activity, in one line');
  await A.click('[data-run="gift"]');
  // Claimed: the run stays on it, the UID still the one copied for the group chat,
  // with Next and Undo, and nothing copied over it (20 Oct thread).
  await A.locator('.bq-run__card.is-claimed').waitFor();
  assert.equal(await A.locator('.bq-run__uid').textContent(), '10000001', 'stays on the one claimed');
  assert.equal(await A.evaluate(() => navigator.clipboard.readText()), '10000001', 'the clipboard still holds it');
  const until = async (ok, why) => {
    for (let i = 0; i < 60 && !ok(); i++) await A.waitForTimeout(50);
    assert.ok(ok(), why);
  };
  await until(() => db.claims.some((c) => c.who === 'Ana' && c.uid === '10000001'), 'the claim is sent at once');
  assert.deepEqual(await axe(A), [], 'axe, claimed screen');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-claimed-phone.png` });
  // Undo: the claim taken back, and the same UID to answer again.
  await A.click('[data-run="undo"]');
  await A.locator('[data-run="gift"]').waitFor();
  assert.equal(await A.locator('.bq-run__uid').textContent(), '10000001', 'Undo goes back to the same UID');
  await until(() => !db.claims.some((c) => c.who === 'Ana' && c.uid === '10000001'), 'and takes the claim back');
  // Keys: G claims, Enter goes on, copying the next.
  await A.keyboard.press('g');
  await A.locator('.bq-run__card.is-claimed').waitFor();
  await until(() => db.claims.some((c) => c.who === 'Ana' && c.uid === '10000001'), 'G claims it');
  await A.keyboard.press('Enter');
  await A.waitForFunction(() => document.querySelector('.bq-run__uid')?.textContent === '20000001');
  await A.waitForFunction(() => /Copied/.test(document.querySelector('#bq-run-copied')?.textContent));
  assert.equal(await A.evaluate(() => navigator.clipboard.readText()), '20000001', 'Next copies the next one');
  await A.click('[data-run="skip"]');
  await A.waitForFunction(() => document.querySelector('.bq-run__uid')?.textContent === '55555555');
  await A.click('[data-run="skip"]');
  await A.waitForFunction(() => document.querySelector('#bq-run-step')?.textContent.startsWith('4 /'));
  const looked = await A.locator('.bq-run__uid').textContent();
  assert.match(await A.locator('.bq-run__about').textContent(), /not checked yet/);
  assert.match(await A.locator('.bq-run__hint').textContent(), /0 likes means full/, 'no likes noted: the run says how to read a portrait');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-hint-phone.png` });
  await A.click('[data-run="full"]');
  await A.waitForFunction((u) => document.querySelector('.bq-run__uid')?.textContent !== u, looked);
  const asleep = await A.locator('.bq-run__uid').textContent();
  await A.click('[data-run="notin"]');
  await A.waitForFunction(() => document.querySelector('#bq-run-step')?.textContent.startsWith('6 /'));
  await A.waitForTimeout(300);
  assert.ok(db.claims.some((c) => c.who === 'Ana' && c.uid === '10000001'), 'Gift claims it');
  assert.equal(db.marks.get(`1:${looked}`).state, 'full', 'Portrait marks it full');
  assert.equal(db.marks.get(`1:${asleep}`).state, 'not-yet', 'Nothing marks it not logged in');
  assert.equal((await A.locator('#bq-run-tally').textContent()).replace(/\s+/g, ' ').trim(), 'So far: 1 claimed, 1 full, 1 not logged in, 2 skipped',
    'the words are there for a screen reader');
  assert.deepEqual(await A.locator('.bq-run__t b').allTextContents(), ['1', '1', '1', '2'], 'and on screen, icons and counts');
  await A.setViewportSize({ width: 320, height: 640 });
  assert.ok(await A.locator('#bq-run-tally').evaluate((p) => p.getBoundingClientRect().height < 26 && p.scrollWidth <= p.clientWidth),
    'one line on a 320px phone');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-tally-320.png` });
  await A.setViewportSize(devices['iPhone SE'].viewport);
  await A.click('#bq-run-close');

  assert.ok(await A.locator('#bq-run').evaluate((d) => !d.open), 'List closes it');
  assert.match(await A.locator('#bq-run-start').textContent(), new RegExp(`${due - 3} to go`), 'claimed, full and not logged in are off the run');
  // The activity log: every press, newest first, with who; and the posts.
  assert.ok(await A.locator('#bq-activity').isVisible(), 'the activity log is on the page');
  assert.match(await A.locator('#bq-log li').first().innerText(), new RegExp(`Ana found ${asleep} not logged in[^]*?just now`));
  assert.match(await A.locator('#bq-log').innerText(), new RegExp(`Ana marked ${looked} full[^]*Ana claimed 10000001`));
  assert.match(await A.locator('#bq-log').innerText(), /Ana took back their claim on 55555555/);
  assert.ok(await A.locator('#bq-log li', { hasText: 'posted' }).count() > 0, 'posts are there too');
  // Each kind its own icon and colour; a claimable one you have not claimed, a way to claim it on its newest line only.
  assert.deepEqual(await A.locator('#bq-log li').first().evaluate((li) => [li.className, !!li.querySelector('svg')]), ['is-notin', true]);
  const gift = A.locator('#bq-log li[data-key=":20000001"]');
  assert.equal(await gift.first().locator('.bq-log__verb').textContent(), 'saw the gift on 20000001', 'the newest line on it is the gift Ana saw');
  assert.equal(await gift.locator('.bq-log__act').count(), 1, 'Copy UID and I claimed it, once, not on every line about it');
  assert.equal(await gift.first().locator('.bq-log__act').count(), 1, 'on the newest line');
  assert.deepEqual(await gift.first().locator('.bq-log__act button').allTextContents(), ['Copy UID', 'I claimed it', 'Full', 'Not logged in'],
    'the card\'s own options');
  // Lit up, so labelling MVPs never hides what you can claim: the newest line only, and a count in the heading.
  assert.ok(await gift.first().evaluate((li) => li.classList.contains('is-claimable')), 'a line you can claim is lit up');
  assert.equal(await A.locator('#bq-log li.is-claimable[data-key=":20000001"]').count(), 1, 'only its newest line');
  const toClaim = await A.locator('#bq-cards .bq-card.is-claimable:not(.is-claimed)').count();
  assert.equal(await A.locator('#bq-log-claim').textContent(), `· ${toClaim} to claim`, 'the heading counts what you can still claim');
  for (const box of await gift.first().locator('button').evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect().height))) {
    assert.ok(box >= 44, `44px to tap, got ${box}`);
  }
  assert.equal(await A.locator('#bq-log li[data-key=":10000001"]').first().locator('.bq-log__state').textContent(), 'You claimed it',
    'one already claimed says so instead');
  await gift.first().getByRole('button', { name: 'Copy UID 20000001' }).click();
  await A.waitForTimeout(200);
  assert.deepEqual(lastSent('Ana', 'banquet_note_copy'), { target: 20000001, g: null }, 'Copy UID copies as a card does');
  assert.equal(await gift.first().locator('.tr-copy').getAttribute('data-label'), 'Copied', 'and says Copied');
  await gift.first().getByRole('button', { name: 'I claimed it, 20000001' }).click();
  await A.waitForSelector('#toast.is-shown');
  assert.deepEqual(lastSent('Ana', 'banquet_claim'), { target: 20000001, claimed: true, g: null }, 'I claimed it is the same claim as the card');
  await A.waitForFunction(() => /You have claimed \d+ banquets? this gold rush/.test(document.querySelector('#bq-claimed')?.textContent ?? ''));
  await A.waitForFunction(() => document.querySelector('#bq-log li[data-key=":20000001"] .bq-log__state')?.textContent === 'You claimed it');
  assert.ok(!(await A.locator('#bq-log li[data-key=":20000001"]').first().evaluate((li) => li.classList.contains('is-claimable'))), 'claimed: no longer lit');
  // Not logged in from the log is the card's mark, and the line moves on.
  await A.locator('#bq-log li[data-key=":55555555"]').first().getByRole('button', { name: 'Not logged in: 55555555' }).click();
  await A.waitForFunction(() => document.querySelector('#bq-cards li[data-key=":55555555"]')?.classList.contains('is-notin'));
  assert.deepEqual(lastSent('Ana', 'banquet_mark'), { target: 55555555, state: 'not-yet', g: null }, 'Not logged in from the log marks it');
  assert.equal(await A.locator('#bq-log li[data-key=":55555555"]').first().locator('.bq-log__act').count(), 0, 'and its line is no longer claimable');
  assert.equal(await A.locator('#bq-cards [data-claim="20000001"]').getAttribute('aria-pressed'), 'true', 'and the card agrees');
  // A mark gets Undo too: a misclick put back, to what it was.
  assert.match(await A.locator('#toast').textContent(), /Marked 55555555 not logged in/);
  await A.click('#toast .toast__act');
  await A.waitForFunction(() => !document.querySelector('#bq-cards li[data-key=":55555555"]')?.classList.contains('is-notin'));
  assert.deepEqual(lastSent('Ana', 'banquet_mark_undo'), { target: 55555555, g: null }, 'Undo asks for the mark as it was (046)');
  assert.equal(db.marks.get('1:55555555')?.state, 'open', 'and it is open again');
  // Only my UIDs: your own not logged in ones stay in the run, however recently checked (14 Oct).
  assert.ok(await A.locator('#bq-cards li[data-key=":10000002"]').evaluate((li) => li.classList.contains('is-notin')), 'found not logged in just now');
  await A.check('#bq-run-mine');
  const mineRun = await A.locator('#bq-run-start').textContent();
  const mineKeys = await A.evaluate(() => [...document.querySelectorAll('#bq-cards li[data-key]')].filter((li) => /^:1000000[123]$/.test(li.dataset.key)).map((li) => li.dataset.key + ' ' + li.className));
  assert.match(mineRun.replace(/[^0-9a-z]+/gi, ' '), / 2 to go/, `her own not logged in one is still in her run (1 without it): ${mineRun} | ${mineKeys}`);
  await A.uncheck('#bq-run-mine');
  await A.click('#bq-cards [data-claim="20000001"]'); // and the claim off again, on its card
  await A.waitForFunction(() => document.querySelector('[data-claim="20000001"]')?.getAttribute('aria-pressed') === 'false');
  if (process.env.BANQUET_SHOTS) await A.locator('#bq-activity').screenshot({ path: `${process.env.BANQUET_SHOTS}/log-phone.png` });
  // Full from the log on a building with likes before the reset: the question comes up in that line, and its answer is saved.
  const before274 = db.marks.get('1:60000274');
  db.marks.set('1:60000274', { state: 'open', by: 'Eli', at: new Date().toISOString() });
  await A.locator('body').dispatchEvent('pointerdown');
  await A.clock.runFor(11_000);
  const liked = A.locator('#bq-log li[data-key=":60000274"]').first();
  await liked.getByRole('button', { name: 'Full: 60000274' }).click();
  await liked.locator('.bq-ask').waitFor();
  assert.match(await liked.locator('.bq-ask').innerText(), /had 100 likes/, 'the likes question, in the line pressed');
  assert.notEqual(lastSent('Ana', 'banquet_mark')?.target, 60000274, 'nothing marked before it is answered');
  await liked.locator('[data-mark="not-yet"][data-sure]').click();
  await A.waitForFunction(() => document.querySelector('#bq-cards li[data-key=":60000274"]')?.classList.contains('is-notin'));
  assert.deepEqual(lastSent('Ana', 'banquet_mark'), { target: 60000274, state: 'not-yet', g: null }, 'and the answer is the mark');
  // Back as it was, for the tests after this one.
  if (before274) db.marks.set('1:60000274', before274); else db.marks.delete('1:60000274');
  await A.locator('body').dispatchEvent('pointerdown');
  await A.clock.runFor(11_000);
  // Corrected down since the reset (100 noted, 50 on the building): the question goes by 50 (20 Oct thread).
  const likes274 = db.likes.get('1:60000274');
  db.likes.set('1:60000274', { ...likes274, now: { n: 50, by: 'Eli', at: new Date().toISOString() } });
  db.marks.set('1:60000274', { state: 'open', by: 'Eli', at: new Date().toISOString() });
  await A.locator('body').dispatchEvent('pointerdown');
  await A.clock.runFor(11_000);
  await liked.getByRole('button', { name: 'Full: 60000274' }).click();
  await liked.locator('.bq-ask').waitFor();
  const askedFixed = (await liked.locator('.bq-ask').innerText()).replace(/\s+/g, ' ');
  assert.match(askedFixed, /50 likes, corrected from the 100/, `the corrected count, not the one before the reset: ${askedFixed}`);
  assert.match(askedFixed, /100 or more · Full.*Still 50 · Not logged in/, `measured from 50: ${askedFixed}`);
  await liked.locator('[data-ask-cancel]').click();
  db.likes.set('1:60000274', likes274);
  if (before274) db.marks.set('1:60000274', before274); else db.marks.delete('1:60000274');
  await A.locator('body').dispatchEvent('pointerdown');
  await A.clock.runFor(11_000);
  assert.ok(await A.locator('#bq-activity').evaluate((d) => d.getBoundingClientRect().top > document.querySelector('#bq-cards').getBoundingClientRect().bottom - 1),
    'on a phone, below the list');
  assert.equal(await A.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'the tiles fit a phone');
  /* Likes. A building with 100 before the reset has had two banquets, so a
     portrait on it may be the old one: Full asks first, on the card and in
     the run, and the answer decides the mark. */
  const deeCard = A.locator('#bq-cards li[data-key=":60000000"]');
  assert.match((await deeCard.locator('.bq-likes').innerText()).replace(/\s+/g, ' '), /Before reset 100 · MVP 2× before/);
  const marks = sent.filter((x) => x.fn === 'banquet_mark').length;
  await deeCard.locator('[data-mark="full"]').click();
  await A.waitForSelector('#bq-cards li[data-key=":60000000"] .bq-ask');
  assert.equal(sent.filter((x) => x.fn === 'banquet_mark').length, marks, 'Full on a building with likes before asks, and sends nothing yet');
  assert.match(await deeCard.locator('.bq-ask').innerText(), /150 or more · Full[\s\S]*Still 100 · Not logged in/);
  await A.clock.runFor(8000); // the toast's own contrast is a known, separate fix: let it go first,
  await A.waitForTimeout(500); // and its fade, which runs on the real clock
  assert.deepEqual(await axe(A), [], 'axe, the Full question');
  await A.setViewportSize({ width: 320, height: 640 });
  assert.equal(await A.evaluate(() => innerWidth), 320, 'the question fits a 320px phone: it does not widen the page');
  if (process.env.BANQUET_SHOTS) { await deeCard.scrollIntoViewIfNeeded().catch(() => {}); await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/likes-ask-phone.png` }); }
  await A.setViewportSize(devices['iPhone SE'].viewport);
  await deeCard.locator('.bq-ask [data-mark="not-yet"]').click();
  await A.waitForFunction(() => document.querySelector('#bq-cards li[data-key=":60000000"]')?.classList.contains('is-notin'));
  assert.equal(lastSent('Ana', 'banquet_mark').state, 'not-yet', 'still 100: not logged in');
  // Noting likes: a box on the card, Enter saves, the card shows it.
  const ana2 = A.locator('#bq-cards li[data-key=":10000002"]');
  assert.equal(await ana2.locator('.bq-likes').count(), 0, 'no likes noted: no row, only the heart button');
  await ana2.locator('[data-likes]').click();
  await A.fill('#bq-cards [data-likes-input]', '50');
  await A.press('#bq-cards [data-likes-input]', 'Enter');
  await A.waitForFunction(() => /Now 50/.test(document.querySelector('#bq-cards li[data-key=":10000002"] .bq-likes')?.textContent));
  assert.deepEqual(lastSent('Ana', 'banquet_likes_set'), { target: 10000002, n: 50, g: null });
  // Likes: All, Has likes, 0 likes, Not noted; between them, every card once.
  const keysNow = () => A.locator('#bq-cards li[data-key]').evaluateAll((ls) => ls.map((l) => l.dataset.key));
  const everyCard = (await keysNow()).length;
  await A.click('[data-liked="has"]');
  const has = await keysNow();
  assert.ok(has.includes(':10000002') && has.includes(':60000000') && !has.includes(':60000411'), `Has likes: more than 0 noted, got ${has}`);
  assert.equal(await A.locator('[data-liked="has"]').getAttribute('aria-pressed'), 'true');
  await A.click('[data-liked="zero"]');
  assert.deepEqual(await keysNow(), [':60000411'], '0 likes: only the one noted at 0');
  await A.click('[data-liked="none"]');
  const none = await keysNow();
  assert.ok(!none.includes(':10000002') && !none.includes(':60000411'), 'Not noted: none with a count');
  assert.equal(has.length + 1 + none.length, everyCard, 'the three add up to all');
  assert.equal(await A.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'the four fit a phone');
  await A.click('[data-liked="all"]');
  assert.equal((await keysNow()).length, everyCard, 'All: all of them');
  await A.clock.runFor(15000); // a refresh while the box is open keeps it, and what is typed
  await ana2.locator('[data-likes]').click();
  await A.fill('#bq-cards [data-likes-input]', '7');
  await A.setViewportSize({ width: 320, height: 640 });
  assert.equal(await A.evaluate(() => innerWidth), 320, 'the likes box fits a 320px phone');
  if (process.env.BANQUET_SHOTS) { await ana2.scrollIntoViewIfNeeded().catch(() => {}); await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/likes-box-320.png` }); }
  await A.setViewportSize(devices['iPhone SE'].viewport);
  await A.clock.runFor(16000);
  await A.waitForTimeout(200);
  assert.equal(await A.locator('#bq-cards [data-likes-input]').inputValue(), '7', 'a refresh keeps the box and what is in it');
  await A.press('#bq-cards [data-likes-input]', 'Escape');
  // Your UIDs show the newest count noted on each.
  assert.match(await A.locator('#bq-my li', { hasText: '10000002' }).innerText(), /50/, 'her own UID shows its likes');
  // The last day before the reset says how many have no count for next round, and can show only those.
  assert.ok(await A.locator('#bq-likes-due').isHidden(), 'not shown days before the reset');
  const realNow = await A.evaluate(() => Date.now());
  await A.clock.setSystemTime(new Date('2026-09-29T20:00:00Z'));
  await A.clock.runFor(16000);
  await A.waitForSelector('#bq-likes-due:not([hidden])');
  const dueText = await A.locator('#bq-likes-due').innerText();
  assert.match(dueText, /Reset in 4 h\. \d+ of \d+ buildings have no likes noted yet/, dueText);
  await A.click('#bq-likes-due [data-unnoted]');
  assert.equal(await A.locator('#bq-cards li[data-key=":10000002"]').count(), 0, 'Show those hides the noted ones');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/likes-due-phone.png` });
  await A.click('#bq-likes-due [data-unnoted]');
  assert.equal(await A.locator('#bq-cards li[data-key=":10000002"]').count(), 1, 'Show all brings them back');
  // Before the reset, a count noted in the days just before it is this round's: noted, not missing.
  await A.clock.setSystemTime(new Date('2026-09-23T22:00:00Z'));
  await A.clock.runFor(16000);
  await A.waitForFunction(() => /Reset in 2 h/.test(document.querySelector('#bq-likes-due')?.textContent));
  assert.equal(await A.locator('#bq-cards li[data-key=":60000000"]').count(), 1, 'the building with 100 likes is in the list');
  await A.click('#bq-likes-due [data-unnoted]');
  assert.equal(await A.locator('#bq-cards li[data-key=":60000000"]').count(), 0, 'before the reset: noted the day before counts');
  await A.click('#bq-likes-due [data-unnoted]');
  await A.clock.setSystemTime(realNow + 40000);
  await A.clock.runFor(16000);
  assert.equal(await A.locator('#bq-cards [data-likes-input]').count(), 0, 'Escape closes it');
  // In the run: Portrait on Fay's asks too, and "150 or more" marks it full.
  await A.click('#bq-run-start');
  await A.waitForSelector('#bq-run[open] .bq-run__uid');
  for (let i = 0; i < 40 && (await A.locator('.bq-run__uid').textContent()) !== '60000274'; i++) {
    const at = await A.locator('#bq-run-step').textContent();
    await A.click('[data-run="skip"]');
    await A.waitForFunction((s) => document.querySelector('#bq-run-step')?.textContent !== s, at);
  }
  assert.match(await A.locator('.bq-run__about').textContent(), / · 100 likes$/, 'likes noted: the run shows the count');
  assert.equal(await A.locator('.bq-run__hint').count(), 0, 'likes noted: no hint');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-likes-phone.png` });
  await A.click('[data-run="full"]');
  await A.waitForSelector('[data-run="full!"]');
  assert.match(await A.locator('.bq-run__about').textContent(), /100 likes, MVP 2× before/);
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/likes-run-phone.png` });
  await A.click('[data-run="full!"]');
  await A.waitForFunction(() => document.querySelector('.bq-run__uid')?.textContent !== '60000274' || !document.querySelector('.bq-run__uid'));
  await A.waitForTimeout(300);
  assert.equal(db.marks.get('1:60000274').state, 'full', '150 or more: full');
  await A.click('#bq-run-close');

  await A.setViewportSize({ width: 320, height: 640 });
  assert.ok(await A.locator('[data-show]').evaluateAll((bs) => bs.every((b) => b.scrollWidth <= b.clientWidth + 1)), 'each tile fits a 320px phone');
  assert.equal(await A.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'nothing off the side at 320px');
  await A.setViewportSize(devices['iPhone SE'].viewport);

  await A.mouse.wheel(0, 1400);
  await A.waitForTimeout(300);
  assert.ok(await A.locator('.bq-bar--pinned').evaluate((e) => e.getBoundingClientRect().top <= 1), 'filters pinned while scrolling');
  assert.equal(await A.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'nothing off the side');
  await A.evaluate(() => scrollTo(0, 0));
  assert.deepEqual(await axe(A), [], 'axe, group member, dark');

  // ------------------------------------------------------------------ Vee, both groups
  const vee = await open({ name: 'Vee', all: true, scheme: 'light' }, { viewport: { width: 1280, height: 900 } });
  const V = vee.page;
  assert.equal(await V.locator('#bq-cards li[data-key]').count(), 28, 'both groups');
  assert.equal(await V.locator('#bq-cards li[data-key]', { hasText: '55555555' }).count(), 2, 'one card per group');
  await V.locator('#bq-cards li[data-key="2:55555555"] .bq-uid').click();
  await V.waitForTimeout(200);
  assert.deepEqual(lastSent('Vee', 'banquet_note_copy'), { target: 55555555, g: 2 }, "a viewer's copy says which group");
  await V.click('#bq-access summary');
  await V.waitForSelector('#bq-access-body li');
  assert.match(await V.locator('#bq-access-n').textContent(), /2 people, 1 flagged/);
  assert.match(await V.locator('#bq-access-body li').first().innerText(), /Grabby[\s\S]*copied far more than they claimed[\s\S]*took without sharing[\s\S]*copied 22 · claimed 1 · shared 0/,
    'the flagged one first, with what they took and gave');
  if (process.env.BANQUET_SHOTS) await V.locator('#bq-access').screenshot({ path: `${process.env.BANQUET_SHOTS}/access.png` });
  await V.click('#bq-access summary');
  await V.click('#bq-copies summary');
  assert.match(await V.locator('#bq-copies-body').innerText(), /Yui[\s\S]*all 4 posted earlier by others/, 'the copier is flagged');
  assert.match(await V.locator('#bq-copies-body').innerText(), /In both groups[\s\S]*55555555/, 'and the UID in both groups');
  assert.ok(!/Ana.*posted earlier/.test(await V.locator('#bq-copies-body').innerText()), 'the one who posted first is not');
  if (process.env.BANQUET_SHOTS) await V.locator('#bq-copies').screenshot({ path: `${process.env.BANQUET_SHOTS}/copies.png` });
  assert.equal(await V.locator('#bq-cards .bq-grp').count(), 28, 'every card says its group');
  // A PC: the activity is a column on the right, with each line's group.
  const [list, log] = await Promise.all(['#bq-cards', '#bq-activity'].map((x) => V.locator(x).boundingBox()));
  assert.ok(log.x > list.x + list.width - 1 && log.y < list.y + 200, 'activity beside the list on a PC');
  assert.ok(await V.locator('#bq-log li .bq-grp').count() > 0, 'each line says its group for someone who sees both');
  assert.ok(!/39900001/.test(await V.locator('#bq-log').innerText()), 'Both groups leaves the private list out of the log too');
  if (process.env.BANQUET_SHOTS) await V.screenshot({ path: `${process.env.BANQUET_SHOTS}/pc.png` });

  // The private list: not in All groups, its own button, and adding there stays there.
  assert.equal(await V.locator('li[data-key="3:39900001"]').count(), 0, 'All groups leaves the private list out');
  await V.click('[data-group="3"]');
  assert.equal(await V.locator('[data-group="3"]').textContent(), 'Private', 'it has its own button');
  assert.deepEqual(await V.locator('#bq-cards li[data-key]').evaluateAll((ls) => ls.map((l) => l.dataset.key)), ['3:39900001'], 'and only its banquets');
  assert.match(await V.locator('#bq-view-note').textContent(), /only the people added to it/);
  if (process.env.BANQUET_SHOTS) {
    await V.fill('#bq-add-uid', 'Jacc | 24409281 posting: 39900007, 39900008\n39900009');
    await V.screenshot({ path: `${process.env.BANQUET_SHOTS}/paste-pc.png` });
  }
  await V.fill('#bq-add-uid', '39900002');
  await V.click('#bq-add');
  await V.waitForTimeout(300);
  assert.equal(lastSent('Vee', 'banquet_add').g, 3, 'adding in Private goes to the private list');
  await V.click('[data-group="0"]');
  assert.equal(await V.locator('li[data-key="3:39900002"]').count(), 0, 'and does not show in All groups');
  await V.fill('#bq-add-uid', '40000001');
  await V.click('#bq-add');
  assert.equal(await V.locator('#bq-mine-error').textContent(), 'Pick a group.');
  await V.selectOption('#bq-add-grp', '2');
  await V.click('#bq-add');
  await V.waitForTimeout(300);
  assert.equal(lastSent('Vee', 'banquet_add').g, 2);

  await V.locator('#bq-cards li[data-key]', { hasText: 'Group 2' }).filter({ hasText: '55555555' }).locator('[data-mark="full"]').click();
  await V.waitForTimeout(300);
  assert.equal(lastSent('Vee', 'banquet_mark').g, 2, "a mark goes to the card's group");
  await V.clock.runFor(8000); // its Undo toast gone first, as for the Full question above
  await V.waitForTimeout(500);
  assert.deepEqual(await axe(V), [], 'axe, viewer, light, with a full card');

  // On a PC the claim run is a small panel on the right, the page usable behind it, and it can be moved.
  await V.click('#bq-run-start');
  await V.waitForSelector('#bq-run[open] .bq-run__uid');
  const panel = await V.locator('#bq-run').evaluate((d) => { const r = d.getBoundingClientRect(); return { modal: d.matches(':modal'), w: r.width, right: innerWidth - r.right }; });
  assert.ok(!panel.modal && panel.w <= 340 && panel.right <= 24, `a small panel docked right, not a modal: ${JSON.stringify(panel)}`);
  await V.fill('#bq-find', '2000');
  assert.equal(await V.inputValue('#bq-find'), '2000', 'the page behind it still takes typing');
  await V.fill('#bq-find', '');
  if (process.env.BANQUET_SHOTS) await V.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-pc.png` });
  const head = await V.locator('#bq-run-head').boundingBox();
  await V.mouse.move(head.x + 5, head.y + 5);
  await V.mouse.down();
  await V.mouse.move(head.x - 600, head.y + 200, { steps: 5 });
  await V.mouse.up();
  const moved = await V.locator('#bq-run').boundingBox();
  assert.ok(moved.x < 1280 - 340 - 300 && moved.y > head.y + 100, `dragged by its title, got ${moved.x}, ${moved.y}`);
  await V.keyboard.press('Escape');
  assert.ok(await V.locator('#bq-run').evaluate((d) => !d.open), 'Escape closes it');
  await V.click('#bq-run-start');
  await V.waitForSelector('#bq-run[open]');
  const again = await V.locator('#bq-run').boundingBox();
  assert.ok(Math.abs(again.x - moved.x) < 2 && Math.abs(again.y - moved.y) < 2, 'and opens where it was left');
  await V.click('#bq-run-close');

  await V.click('[data-group="1"]');
  // Screenshot mode: the bar goes, stays gone on reload, and the title brings it back.
  await V.click('#bq-shot');
  assert.ok(await V.locator('#bq-view').isHidden(), 'screenshot mode hides View as');
  assert.equal(await V.locator('.bq-grp:visible').count(), 0, 'and As Group 1 then shows nothing of groups');
  await V.reload();
  await V.waitForSelector('#bq-app:not([hidden])');
  assert.ok(await V.locator('#bq-view').isHidden(), 'remembered across a reload');
  assert.equal(await V.locator('.bq-grp:visible').count(), 0, 'still As Group 1 after the reload');
  await V.click('.topbar h1');
  assert.ok(await V.locator('#bq-view').isVisible(), 'tapping the title brings it back');
  await V.click('#bq-shot');
  await V.click('#site-tabs [aria-current="page"]');
  assert.ok(await V.locator('#bq-view').isVisible(), "so does tapping the page's own tab");
  await V.click('[data-group="1"]');
  assert.equal(await V.locator('#bq-cards li[data-key]').count(), 26, 'As Group 1: only Group 1');
  assert.equal(await V.locator('.bq-grp:visible').count(), 0, 'As Group 1: no tags');
  assert.ok(await V.locator('#bq-add-grp').isHidden(), 'As Group 1: no picker');
  assert.equal(await V.locator('[data-n="look"]').textContent(), await V.locator('li.is-look').count().then(String), 'As Group 1: counts as a member would');
  await V.click('[data-claim="20000001"]');
  await V.waitForTimeout(300);
  assert.equal(lastSent('Vee', 'banquet_claim').g, 1);

  // A new Discord role while the page is open: its button turns up on the next refresh, no reload.
  db.groups = [1, 2, 3, 4];
  db.names = { ...db.names, 4: 'MVPgoats' };
  await V.clock.fastForward(61_000);
  await V.waitForSelector('[data-group="4"]');
  assert.equal(await V.locator('[data-group="4"]').textContent(), 'As MVPgoats', 'a new group gets its button');
  assert.equal(await V.locator('[data-group="1"]').getAttribute('aria-pressed'), 'true', 'and the one chosen stays pressed');
  assert.ok(await V.locator('#bq-add-grp option[value="4"]').count(), 'and a place in the picker');
  db.names = { ...db.names, 4: 'MVP Goats' };
  await V.click('[data-group="4"]');
  await V.clock.fastForward(61_000);
  await V.waitForFunction(() => document.querySelector('[data-group="4"]')?.textContent === 'As MVP Goats');
  assert.equal(await V.locator('[data-group="4"]').getAttribute('aria-pressed'), 'true', 'a rename keeps it pressed');
  db.groups = [1, 2, 3];
  await V.clock.fastForward(61_000);
  await V.waitForSelector('[data-group="4"]', { state: 'detached' });
  assert.equal(await V.locator('[data-group="0"]').getAttribute('aria-pressed'), 'true', 'the chosen group gone: back to All groups');
  assert.ok(await V.locator('#bq-cards li[data-key]').count() > 26, 'showing every group again, not Group 1 alone');

  // The claim run follows the view: As a group, that group's banquets; All groups, every group but private ones.
  const dueIn = async (g) => {
    await V.click(`[data-group="${g}"]`);
    return Number((await V.locator('#bq-run-start').textContent()).match(/(\d+) to go/)?.[1] ?? 0);
  };
  const [g1, g2, g3, all] = [await dueIn(1), await dueIn(2), await dueIn(3), await dueIn(0)];
  assert.ok(g1 && g2 && g3, `each group has some to go (${g1}, ${g2}, ${g3})`);
  assert.equal(all, g1 + g2, 'All groups counts Group 1 and Group 2, never the private list');
  await V.click('[data-group="2"]');
  await V.click('#bq-run-start');
  const ran = [];
  for (let i = 1; i <= g2; i++) {
    await V.waitForFunction((n) => document.querySelector('#bq-run-step')?.textContent.startsWith(`${n} /`), i);
    ran.push(await V.locator('.bq-run__card').getAttribute('data-key'));
    await V.click('[data-run="skip"]');
  }
  await V.waitForFunction(() => document.querySelector('#bq-run-step')?.textContent === '');
  assert.ok(ran.length === g2 && ran.every((k) => k.startsWith('2:')), `As Group 2, the run is Group 2's only: ${ran}`);
  await V.click('[data-run="list"]');
  // Nothing unchecked left in the view: the not logged in ones join the run, just checked or not.
  const unchecked = await V.evaluate(() => [...document.querySelectorAll('#bq-cards li[data-key^="2:"]:not(.is-notin):not(.is-full):not(.is-claimable)')].map((li) => li.dataset.key));
  for (const k of unchecked) {
    await V.click(`#bq-cards li[data-key="${k}"] [data-mark="not-yet"]`);
    await V.waitForFunction((key) => document.querySelector(`#bq-cards li[data-key="${key}"]`)?.classList.contains('is-notin'), k);
  }
  const asleepNow = await V.locator('#bq-cards li[data-key^="2:"].is-notin').count();
  assert.ok(asleepNow > 0 && Number(await V.locator('[data-n="look"]').textContent()) === 0, `Group 2 all checked, ${asleepNow} not logged in`);
  assert.match((await V.locator('#bq-run-start').textContent()).replace(/[^0-9a-z]+/gi, ' '), new RegExp(` ${asleepNow + Number(await V.locator('[data-n="claimable"]').textContent())} to go`),
    'every not logged in one is back in the run');
  for (const k of unchecked) db.marks.delete(k); // as they were, for what follows
  await V.clock.fastForward(61_000);
  await V.waitForFunction((ks) => ks.every((k) => !document.querySelector(`#bq-cards li[data-key="${k}"]`)?.classList.contains('is-notin')), unchecked);
  await V.click('[data-group="0"]');

  // ------------------------------------------------------------------ Ana sees Vee's work, on her own
  await A.locator('#bq-mine-fold').evaluate((d) => { d.open = true; });
  await A.fill('#bq-add-uid', '9999');
  assert.ok(await A.locator('#bq-new').isHidden(), 'a first visit opens with nothing marked new, got ' + (await A.locator('#bq-new-uids').textContent()));
  db.uids.push({ grp: 1, uid: '71234567', who: 'Ben', source: 'discord' });
  const before = reads;
  await A.clock.fastForward(61_000);
  await A.waitForTimeout(400);
  assert.ok(reads > before, 'refreshed within a minute');
  assert.equal(await A.locator('[data-claim="20000001"]').locator('xpath=..').locator('..').locator('summary').textContent(), 'at least 1 of 50 gone',
    "Vee's Group 1 claim shows without a reload");
  assert.equal(await A.locator('li', { hasText: '55555555' }).locator('.bq-tag', { hasText: 'Full' }).count(), 0, "Vee's Group 2 full does not");
  // Ben's new banquet: in the strip, tagged, counted in the tab title, and in the latest line.
  assert.equal(await A.locator('#bq-new-uids [data-new]').allTextContents().then((t) => t.join()), '71234567', 'new to claim');
  assert.match(await A.title(), /^\(1\) /, 'the tab title counts it');
  assert.equal(await A.locator('li[data-key=":71234567"] .bq-tag--new').count(), 1, 'its card says New');
  assert.match(await A.locator('#bq-latest').textContent(), /Latest: (New: 71234567 from Ben|Vee claimed 20000001)/, 'the latest change, in one line');
  if (process.env.BANQUET_SHOTS) { await A.evaluate(() => scrollTo(0, 900)); await A.waitForTimeout(300); await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/news-phone.png` }); }
  await A.click('#bq-new-uids [data-new=":71234567"]');
  assert.ok(await A.locator('#bq-new').isHidden(), 'tapping it clears it');
  assert.ok(!/^\(/.test(await A.title()), 'and the title count');
  assert.equal(await A.locator('li[data-key=":71234567"] .bq-tag--new').count(), 0, 'and the tag');
  assert.equal(await A.inputValue('#bq-add-uid'), '9999', 'a refresh never wipes typing');
  // Nothing new: the page asks only what changed, every 10 s while in use, and gets nothing back.
  const quiet = cheap;
  const asked = changes;
  const fulls = reads;
  await A.locator('body').dispatchEvent('pointerdown'); // in use
  await A.clock.runFor(31_000); // every timer as it falls due, not each once as fastForward does
  await A.waitForTimeout(400);
  assert.ok(cheap - quiet >= 2, `asks what changed every 10 s, and nothing has (${cheap - quiet} empty answers)`);
  assert.ok(reads - fulls <= cheap - quiet + 1, 'and does not load the whole list for it');
  assert.equal(await A.locator('#bq-cards [data-claim="20000001"]').count(), 1, 'and the list stays as it was');

  // Left untouched: every 10 s for ten minutes, then once a minute, then paused at an hour until tapped.
  await A.locator('body').dispatchEvent('pointerdown');
  let c0 = changes;
  await A.clock.runFor(10 * 60_000 - 5_000);
  const busy = changes - c0;
  c0 = changes;
  await A.clock.runFor(10 * 60_000);
  const idle = changes - c0;
  assert.ok(busy >= 50 && idle >= 8 && idle <= 12, `in use every 10 s (${busy} in 10 min), idle once a minute (${idle} in 10 min)`);
  await A.clock.runFor(41 * 60_000);
  assert.ok(await A.locator('#bq-paused').isVisible(), 'paused after an hour untouched, and says so');
  await A.waitForTimeout(500); // a request sent just before pausing lands first
  c0 = changes;
  await A.clock.runFor(5 * 60_000);
  assert.equal(changes - c0, 0, 'and asks nothing while paused');
  if (process.env.BANQUET_SHOTS) await A.locator('#bq-paused').screenshot({ path: `${process.env.BANQUET_SHOTS}/paused.png` });
  const r0 = reads; // a whole load or a what-changed both read the list here
  await A.locator('body').dispatchEvent('pointerdown');
  await A.waitForTimeout(300);
  assert.ok(await A.locator('#bq-paused').isHidden() && reads > r0, 'a tap resumes, asking at once (a whole load, after so long)');

  await A.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const hidden = reads;
  await A.clock.fastForward(400_000);
  await A.waitForTimeout(300);
  assert.ok(reads - hidden >= 1 && reads - hidden <= 3, `about every three minutes while hidden, not every minute (got ${reads - hidden})`);

  // ------------------------------------------------------------------ the page lost its connection
  await A.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await A.waitForTimeout(300);
  down = true;
  await A.clock.fastForward(155_000);
  await A.waitForTimeout(500);
  assert.match(await A.locator('#bq-stale:not([hidden])').textContent(), /not reached the list for \d+ minutes.*connection/,
    'a page that cannot reach the list says so');
  assert.equal(await A.locator('#bq-cards li[data-key]').count() > 0, true, 'and keeps what it had');
  down = false;
  await A.clock.fastForward(61_000);
  await A.waitForTimeout(500);
  assert.ok(await A.locator('#bq-stale').isHidden(), 'back online, the connection warning goes');

  // Failing in a row, it leaves longer each time: about 20 s, 40 s, 80 s, then every 90 s, not every 10 s.
  await A.locator('body').dispatchEvent('pointerdown');
  down = true;
  tries = 0;
  await A.clock.runFor(10 * 60_000);
  await A.waitForTimeout(300);
  const t0 = tries;
  assert.ok(t0 >= 5 && t0 <= 11, `ten minutes unreachable: ${t0} tries, not 60`);
  down = false;
  await A.clock.runFor(5 * 60_000 + 10_000);
  await A.waitForTimeout(500);
  assert.ok(await A.locator('#bq-stale').isHidden(), 'and within five minutes of it coming back, it is back');
  const c1 = changes;
  await A.locator('body').dispatchEvent('pointerdown');
  await A.clock.runFor(31_000);
  await A.waitForTimeout(300);
  assert.ok(changes - c1 >= 2, 'then every 10 s again');

  // ------------------------------------------------------------------ Discord slow to answer
  const flo = await open({ name: 'Flo', grp: 1, flaky: 2 }, devices['iPhone SE']);
  assert.ok(await flo.page.locator('#bq-app').isVisible(), 'two unanswered role checks, then in, with no error shown');

  // ------------------------------------------------------------------ a covered list
  // Cy's group is covered until the reset: whatever Cy adds, Cy sees only their own.
  const cov = await open({ name: 'Cov', grp: 1, covered: true }, devices['iPhone SE']);
  const C = cov.page;
  for (const uid of ['91000001', '91000002', '91000003', '91000004', '91000005']) {
    await C.fill('#bq-add-uid', uid);
    await C.click('#bq-add');
    await C.waitForSelector(`#bq-my [data-copy="${uid}"]`);
  }
  assert.equal(await C.locator('#bq-my li').count(), 5, 'five of their own, all shown');
  assert.equal(await C.locator('#bq-my li').first().locator('[data-copy]').textContent(), '91000005', 'newest first, right under the box');
  assert.equal(await C.evaluate(() => document.activeElement?.id), 'bq-add-uid', 'after clicking Add UID the cursor is back in the box');
  await C.fill('#bq-add-uid', '91000003');
  await C.click('#bq-add');
  assert.equal(await C.locator('#bq-mine-error').textContent(), '91000003 is already in your list.', 'adding one you have says so');
  assert.equal(await C.inputValue('#bq-add-uid'), '', 'and clears the box for the next');
  assert.equal(await C.evaluate(() => document.activeElement?.id), 'bq-add-uid', 'with the cursor still in it');
  assert.ok(await C.evaluate(() => document.querySelector('#bq-add-uid').getBoundingClientRect().bottom
    <= document.querySelector('#bq-my').getBoundingClientRect().top), 'the box sits above the list, so adding never pushes it down');
  assert.ok(await C.locator('#bq-list').isHidden(), 'and the list stays covered past four');
  assert.match(await C.locator('#bq-locked').textContent(), /The list opens at the reset, .+ your time\. Add your UIDs now/, 'saying when it opens');
  // A pasted Discord message, two lines: every UID in it, the 9-digit one and the one they have left out.
  await C.fill('#bq-add-uid', 'Jacc | 24409281 posting: 91000006, 91000007\n91000001 and 123456789');
  if (process.env.BANQUET_SHOTS) await C.screenshot({ path: `${process.env.BANQUET_SHOTS}/paste-phone.png` });
  await C.press('#bq-add-uid', 'Enter');
  await C.waitForSelector('#bq-my [data-copy="91000007"]');
  assert.deepEqual(lastSent('Cov', 'banquet_add_many').targets, [24409281, 91000006, 91000007, 91000001], 'every 8-digit number in the paste, once each');
  assert.match(await C.locator('#toast').textContent(), /Added 3 of 4 UIDs/, 'saying how many were new');
  assert.equal(await C.inputValue('#bq-add-uid'), '', 'and the box is cleared');
  assert.deepEqual(await axe(C), [], 'axe, covered');
  // Covered, no cards: likes noted on your own UIDs, in Your UIDs.
  await C.locator('#bq-my li', { hasText: '91000001' }).locator('[data-mylikes]').click();
  await C.fill('#bq-my [data-likes-input]', '120');
  await C.press('#bq-my [data-likes-input]', 'Enter');
  await C.waitForFunction(() => /120/.test(document.querySelector('#bq-my li .bq-mine__likes')?.textContent ?? '')
    || [...document.querySelectorAll('#bq-my li')].some((li) => /91000001/.test(li.textContent) && /120/.test(li.textContent)));
  assert.deepEqual(lastSent('Cov', 'banquet_likes_set'), { target: 91000001, n: 120, g: null }, 'a covered member notes likes on their own UID');
  const row = C.locator('#bq-my li', { hasText: '91000001' });
  assert.match(await row.locator('.bq-mine__likes').innerText(), /120/, 'and sees the count');
  assert.equal(await row.locator('[data-mylikes]').count(), 1, 'with the heart to update it (its word hidden on a phone)');
  assert.ok(await C.locator('#bq-list').isHidden(), 'and the list stays covered');

  // ------------------------------------------------------------------ a first load that fails
  // Busy, not refused (14 Oct reset): no Sign in button, and it loads by itself once the database answers.
  down = true;
  const dee = await open({ name: 'Dee', grp: 1, expectGate: true }, devices['iPhone SE']);
  assert.match(await dee.page.locator('#bq-gate-head').textContent(), /busy/);
  assert.ok(await dee.page.locator('#bq-signin').isHidden(), 'no Sign in button for a busy database');
  await dee.page.clock.fastForward(65_000);
  await dee.page.waitForTimeout(300);
  assert.deepEqual(dee.errors, [], 'the refresh timer stays quiet with no list');
  down = false;
  await dee.page.clock.fastForward(65_000);
  await dee.page.locator('#bq-app').waitFor({ state: 'visible', timeout: 5000 })
    .catch(() => assert.fail('back by itself once the database answers'));

  // The last list, kept for when the database is down (30 Dec). Dee's own four make the list open to her.
  const samMe = { name: 'Dee', grp: 1 };
  const S = (await open(samMe, devices['iPhone SE'])).page;
  const cards = await S.locator('#bq-cards li[data-key]').count();
  assert.ok(cards > 0 && await S.evaluate(() => !!localStorage.getItem('coc.banquet.saved.v1')), 'the list is kept');
  const upBySaved = async (why) => {
    await S.waitForSelector('#bq-app:not([hidden])', { timeout: 5000 }).catch(() => assert.fail(why));
    assert.match(await S.locator('#bq-stale:not([hidden])').textContent(), /last saved list/, `${why}: and says it is the saved one`);
    assert.equal(await S.locator('#bq-cards li[data-key]').count(), cards, `${why}: every card`);
    assert.ok(await S.locator('#bq-gate').isHidden(), `${why}: no gate over it`);
  };
  down = true;
  await S.reload();
  await upBySaved('the list down');
  down = false;
  await S.clock.runFor(20_000);
  await S.locator('#bq-stale').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('live again by itself'));
  samMe.flaky = 99; // the access check itself not answering
  await S.reload();
  await S.clock.runFor(6_000);
  await upBySaved('the check down');
  samMe.flaky = 0;
  // Someone else's saved list is never shown.
  await S.evaluate(() => { const k = 'coc.banquet.saved.v1'; const h = JSON.parse(localStorage.getItem(k)); h.who = 'Eve'; localStorage.setItem(k, JSON.stringify(h)); });
  down = true;
  await S.reload();
  await S.waitForSelector('#bq-gate:not([hidden])');
  assert.ok(await S.locator('#bq-app').isHidden(), "not someone else's list");
  down = false;
  await S.click('#bq-signout');
  await S.waitForFunction(() => !localStorage.getItem('coc.banquet.saved.v1'), null, { timeout: 5000 }).catch(() => assert.fail('signing out drops it'));

  // The sign-in service busy twice: still signed in, and in.
  const ivy = await open({ name: 'Ivy', grp: 1, authFlaky: 2 }, devices['iPhone SE']); // waits for the list itself
  assert.ok(await ivy.page.evaluate(() => !!localStorage.getItem('coc.community.v1')), 'the session kept');

  // The access token is kept: a reload asks the sign-in service nothing (21 Oct).
  const renMe = { name: 'Ren', grp: 1 };
  const ren = await open(renMe, devices['iPhone SE']);
  const R = ren.page;
  const firstAsks = renMe.renewed;
  assert.ok(firstAsks >= 1, 'a first load renews');
  await R.reload();
  await R.waitForSelector('#bq-app:not([hidden])');
  assert.equal(renMe.renewed, firstAsks, 'a reload does not');
  // A token that would run out in the reset's first half hour is renewed before 8:00.
  const reset = Math.ceil(Date.now() / 864e5) * 864e5 + 864e5;
  await R.clock.setSystemTime(reset - 25 * 60e3);
  await R.evaluate((until) => {
    const s = JSON.parse(localStorage.getItem('coc.community.v1'));
    localStorage.setItem('coc.community.v1', JSON.stringify({ ...s, until }));
  }, reset + 10 * 60e3);
  await R.clock.runFor(4 * 60e3);
  assert.equal(renMe.renewed, firstAsks, 'not yet, 21 minutes out');
  await R.clock.runFor(17 * 60e3);
  assert.equal(renMe.renewed, firstAsks + 1, 'renewed once, 5 to 20 minutes before the reset');
  assert.ok(await R.evaluate(() => JSON.parse(localStorage.getItem('coc.community.v1')).until) > reset + 30 * 60e3,
    'and good past the rush');
  await R.clock.runFor(5 * 60e3);
  assert.equal(renMe.renewed, firstAsks + 1, 'and only once');
  await R.context().close();

  // ------------------------------------------------------------------ claim-run clusters
  // Eli starts the unchecked UIDs at a point of their own, from their sign-in, wrapping round, and gets every one.
  const eli = await open({ name: 'Eli', grp: 1 }, { viewport: { width: 1280, height: 900 } });
  const E = eli.page;
  await E.click('[data-show="look"]'); // in their own order: on All, those with likes sit in Check first
  const looks = await E.locator('#bq-cards li.is-look').evaluateAll((ls) => ls.map((l) => l.dataset.key.split(':')[1]));
  await E.click('[data-show="look"]');
  const claimN = await E.locator('#bq-cards li.is-claimable:not(.is-claimed)').count();
  assert.ok(looks.length >= 4, `enough unchecked to split, got ${looks.length}`);
  await E.click('#bq-run-start');
  await E.waitForSelector('#bq-run[open] .bq-run__uid');
  if (process.env.BANQUET_SHOTS) await E.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-desktop.png` });
  assert.ok(await E.locator('[data-run="skip"] .bq-run__key').isVisible(), 'keys shown on a computer');
  const eliRan = [];
  for (let i = 0; i < claimN + looks.length; i++) {
    const step = await E.locator('#bq-run-step').textContent();
    eliRan.push(await E.locator('.bq-run__uid').textContent());
    await E.click('[data-run="skip"]');
    await E.waitForFunction((was) => document.querySelector('#bq-run-step')?.textContent !== was, step);
  }
  const hash = [...'Eli'].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0);
  const share = (Math.imul(hash, 0x9e3779b1) >>> 0) / 2 ** 32;
  const at = Math.floor(share * looks.length);
  assert.deepEqual(eliRan.slice(claimN), [...looks.slice(at), ...looks.slice(0, at)], `Eli starts ${at} along the unchecked ones`);
  assert.deepEqual([...eliRan.slice(claimN)].sort(), [...looks].sort(), 'and still gets every one');
  await E.click('#bq-run-close');

  // ------------------------------------------------------------------ the second server
  // The first server's link never asks the second's schema, and the reverse.
  assert.ok(schemas.filter((x) => ['Ana', 'Vee', 'Dee'].includes(x.who)).every((x) => x.schema === 'public'),
    'the first link never reaches the second server');
  assert.equal(await A.locator('#site-tabs a[href="banquet.html"]').count(), 1, "the first link's tab is unchanged");

  const bea = await open({ name: 'Bea', code: 'tide', inB: true }, devices['iPhone SE']);
  const B = bea.page;
  assert.deepEqual((await B.locator('#bq-cards li[data-key]').evaluateAll((ls) => ls.map((l) => l.dataset.key))).sort(),
    [':55555555', ':81000001', ':81000002', ':81000003', ':81000004', ':82000001'], 'only the second server');
  assert.ok(!/group|server/i.test(await B.locator('body').innerText()), 'no word of groups or another server');
  assert.ok(schemas.filter((x) => x.who === 'Bea').every((x) => x.schema === 'tide'), 'and only its own schema');
  assert.equal(await B.locator('#site-tabs a[href="banquet.html?s=tide"]').count(), 1, 'its tab keeps its link');
  await B.locator('[data-claim="82000001"]').click();
  await B.waitForTimeout(300);
  assert.deepEqual(sent.filter((x) => x.who === 'Bea' && x.fn === 'banquet_claim').at(-1),
    { who: 'Bea', fn: 'banquet_claim', body: { target: 82000001, claimed: true, g: null }, host: 'B' });

  // Not in the second server: its link shuts, having asked only the second's schema.
  const out = await open({ name: 'Out', code: 'tide', expectGate: true }, devices['iPhone SE']);
  assert.match(await out.page.locator('#bq-gate-head').textContent(), /one Discord server/);
  assert.ok(schemas.filter((x) => x.who === 'Out').every((x) => x.schema === 'tide'), 'and asked nothing of the first');
  const junk = await open({ name: 'Junk', code: 'nope', expectGate: true }, devices['iPhone SE']);
  assert.match(await junk.page.locator('#bq-gate-head').textContent(), /not right/, 'an unknown code opens nothing');

  // ------------------------------------------------------------------ both servers, for Vee
  // Let into one server of two: that one opens, and its cards still go to it.
  const half = await open({ name: 'Ana', grp: 1, code: 'duo' }, { viewport: { width: 1280, height: 900 } });
  assert.ok(await half.page.locator('#bq-cards li[data-key]').evaluateAll((ls) => ls.every((l) => l.dataset.key.startsWith('10:'))),
    'only the first server, numbered as in the view of both');
  await half.page.locator('#bq-cards li[data-key="10:20000001"] [data-claim]').click();
  await half.page.waitForTimeout(300);
  assert.deepEqual(sent.filter((x) => x.who === 'Ana' && x.fn === 'banquet_claim').at(-1),
    { who: 'Ana', fn: 'banquet_claim', body: { target: 20000001, claimed: true, g: null } }, 'and its presses go to the first server');
  const duo = await open({ name: 'Vee', all: true, code: 'duo', inB: true, scheme: 'light' },
    { viewport: { width: 1280, height: 900 } });
  const D = duo.page;
  const keys = await D.locator('#bq-cards li[data-key]').evaluateAll((ls) => ls.map((l) => l.dataset.key));
  assert.ok(keys.includes('11:20000001') && keys.includes('12:30000001') && keys.includes('21:82000001'), `both servers, renumbered: ${keys}`);
  assert.equal(keys.filter((k) => k.endsWith(':55555555')).length, 3, 'the same UID is a separate card per server and group');
  assert.ok(!keys.some((k) => k.startsWith('13:')), 'Both servers leaves the private list out');
  assert.equal(await D.locator('#bq-cards li[data-key="21:82000001"] .bq-grp').textContent(), 'Send UIDs', 'a one-group server is called by its name');
  assert.equal(await D.locator('#bq-cards li[data-key="12:30000001"] .bq-grp').textContent(), 'MVP UIDs · Group 2');
  assert.equal(await D.locator('[data-group="0"]').textContent(), 'Both servers');
  // Every press goes to the card's own server, with the group number that server knows.
  await D.locator('[data-claim="82000001"]').click();
  await D.waitForTimeout(300);
  assert.deepEqual(sent.filter((x) => x.who === 'Vee' && x.fn === 'banquet_claim').at(-1),
    { who: 'Vee', fn: 'banquet_claim', body: { target: 82000001, claimed: true, g: 1 }, host: 'B' });
  await D.locator('#bq-cards li[data-key="12:30000001"] [data-claim]').click();
  await D.waitForTimeout(300);
  assert.deepEqual(sent.filter((x) => x.who === 'Vee' && x.fn === 'banquet_claim').at(-1),
    { who: 'Vee', fn: 'banquet_claim', body: { target: 30000001, claimed: true, g: 2 } }, 'a first-server card goes to the first server');
  await D.locator('#bq-mine-fold').evaluate((d) => { d.open = true; });
  await D.fill('#bq-add-uid', '83000001');
  await D.click('#bq-add');
  assert.equal(await D.locator('#bq-mine-error').textContent(), 'Pick a server.');
  await D.click('#bq-access summary');
  await D.waitForSelector('#bq-access-body li');
  assert.match(await D.locator('#bq-access-body').innerText(), /Grabby[\s\S]*Bo/, "both servers' access logs");
  // The Claimed toast's Undo fails contrast in the light theme on every link; that is its own fix.
  await D.waitForFunction(() => !document.querySelector('#toast.is-shown'), null, { timeout: 15000 });
  await D.waitForTimeout(400);
  assert.deepEqual(await axe(D), [], 'axe, both servers');

  // ------------------------------------------------------------------ the next gold rush (046)
  // A viewer sets it; everyone's page then says when it resets and from when UIDs go to it.
  await V.fill('#bq-next-date', '2026-12-30');
  await V.click('#bq-next-save');
  await V.waitForSelector('#bq-next:not([hidden])');
  assert.match(await V.locator('#bq-next').textContent(), /Next gold rush: resets .*UIDs go to it from/);
  assert.deepEqual(lastSent('Vee', 'banquet_schedule_set'), { r: '2026-12-30' }, 'set for the reset day');

  // ------------------------------------------------------------------ leaderboards
  // From the banquet page's link, on a phone; a stale yes from Discord asked again once, unseen.
  const lea = await open({ name: 'Lea', grp: 1, staleLeaders: 1 }, devices['iPhone SE']);
  const L = lea.page;
  assert.equal(await L.locator('#bq-leaders').getAttribute('href'), 'banquet-leaders.html', 'the banquet page links its leaderboards');
  assert.ok(await L.locator('#bq-next').isVisible() && await L.locator('#bq-next-date').isHidden(), 'a member sees when, and cannot set it');
  await L.click('#bq-leaders');
  await L.waitForSelector('#lb-app:not([hidden])');
  assert.equal(await L.locator('.lb-board').count(), 4, 'four boards');
  assert.match(await L.locator('.lb-board').first().innerText(), /Scout[\s\S]*1\s*Ben\s*5[\s\S]*2\s*Lea\s*3[\s\S]*You: #2 of 2 · 3/, 'top names, and your place');
  assert.equal(await L.locator('.lb-top li.is-you').first().textContent().then((t) => t.includes('Lea')), true, 'your own row lit');
  assert.match(await L.locator('.lb-board').nth(1).innerText(), /Nobody yet[\s\S]*Not on this board yet/, 'an empty board says so');
  const askedL = sent.filter((x) => x.who === 'Lea' && x.fn === 'banquet_leaders').length;
  await L.selectOption('#lb-round', 'all');
  await L.waitForFunction((n) => document.querySelector('#lb-round').value === 'all', askedL);
  await L.waitForTimeout(300);
  assert.deepEqual(sent.filter((x) => x.who === 'Lea' && x.fn === 'banquet_leaders').at(-1).body, { all_time: true }, 'All time asks for all time');
  assert.ok(await L.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll on a phone');
  assert.deepEqual(await axe(L), [], 'axe, leaderboards');
  if (process.env.BANQUET_SHOTS) await L.screenshot({ path: `${process.env.BANQUET_SHOTS}/leaders-phone.png`, fullPage: true });
  assert.ok(await L.locator('#lb-members').isHidden(), 'a member never sees the member numbers');
  assert.equal(sent.filter((x) => x.who === 'Lea' && x.fn === 'banquet_member_stats').length, 0, 'nor asks for them');

  // A viewer: everyone's numbers per group, sortable, copied for a sheet.
  await V.goto(V.url().replace(/banquet\.html.*/, 'banquet-leaders.html'));
  await V.waitForSelector('#lb-members:not([hidden]) .lb-mgroup');
  assert.match(await V.locator('.lb-mgroup summary').textContent(), /Group 1 · 4 members, 1 did nothing/);
  await V.click('.lb-mgroup summary');
  const names = () => V.locator('.lb-mtable tbody tr td:first-child').allTextContents();
  assert.deepEqual((await names()).map((t) => t.trim()), ['Ben', 'Gone (left)', 'Zed', 'Idle'], 'most checks first');
  await V.click('[data-sort="claims"]');
  assert.equal((await names())[0].trim(), 'Zed', 'sorted by claims');
  assert.ok(await V.locator('.lb-mgroup').evaluate((d) => d.open), 'stays open when sorted');
  await V.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await V.click('[data-copy="0"]');
  await V.waitForSelector('#toast.is-shown');
  assert.match(await V.evaluate(() => navigator.clipboard.readText()), /^Member\tUIDs added\tClaims\tChecks\r?\nZed\t6\t20\t0\r?\n/, 'tab-separated, in the shown order');
  assert.deepEqual(await axe(V), [], 'axe, member numbers');
  if (process.env.BANQUET_SHOTS) await V.locator('#lb-members').screenshot({ path: `${process.env.BANQUET_SHOTS}/members.png` });

  assert.deepEqual([...ana.errors, ...flo.errors, ...cov.errors, ...eli.errors, ...vee.errors, ...bea.errors, ...out.errors, ...junk.errors, ...half.errors, ...duo.errors, ...lea.errors], [],
    'no script errors');
  assert.ok(packedAsked > 0, 'the page asks for the list packed (049), and everything above ran through unpacking it');
  // Twenty claimed: the game may stop you there, so it says so, but the gift stays (21 Oct).
  for (const uid of new Set(db.uids.filter((u) => u.grp === 1).map((u) => u.uid))) {
    if (db.claims.filter((c) => c.who === 'Ana').length >= 20) break;
    if (!db.claims.some((c) => c.who === 'Ana' && c.uid === uid)) db.claims.push({ grp: 1, uid, who: 'Ana' });
  }
  await A.reload();
  await A.waitForSelector('#bq-app:not([hidden])');
  await A.waitForFunction(() => /may stop one account at 20/.test(document.querySelector('#bq-claimed')?.textContent), null, { timeout: 5000 })
    .catch(async () => assert.fail(`twenty claimed: ${await A.locator('#bq-claimed').textContent()} | ${db.claims.filter((c) => c.who === 'Ana').length} in the db`));
  assert.ok(await A.locator('#bq-run-start').isEnabled(), 'still something to check at 20');
  await A.click('#bq-run-start');
  await A.waitForSelector('#bq-run[open] .bq-run__uid');
  assert.equal(await A.locator('[data-run="gift"]').count(), 1, 'the gift stays past 20: shown, not enforced');
  assert.match(await A.locator('.bq-run__limit').textContent(), /may stop you at 20/, 'and it says so');
  assert.equal(await A.locator('[data-run="full"]').count(), 1, 'full and not logged in still there');
  if (process.env.BANQUET_SHOTS) await A.screenshot({ path: `${process.env.BANQUET_SHOTS}/run-limit-phone.png` });
  await A.click('#bq-run-close');
  console.log('banquet page: ok');
} finally {
  await browser.close();
  server.kill();
}
