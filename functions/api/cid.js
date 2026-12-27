// POST /api/cid  { action, session, ... }
// Who someone is comes from the MDT sign-in and the CID roster, never from what the browser claims.
const STATUSES = ['Open', 'Active Investigation', 'Pending Warrant', 'Pending DA Review', 'Ready to close', 'Cold Case', 'Closed'];
const PRIS = ['Low', 'Medium', 'High', 'Critical'], UNITS = ['Major Crimes', 'Gang Task Force'];
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
class Stop extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const text = (v, max, what) => { const t = String(v ?? '').trim(); if (!t && what) throw new Stop(what); if (t.length > max) throw new Stop('That is too long. The limit is ' + max + ' characters.'); return t; };
const key = (n) => String(n).toUpperCase().replace(/[^A-Z0-9]/g, ''), uid = () => crypto.randomUUID();
const postal = (v) => { if (v === '' || v == null) return null; const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 946) throw new Stop('Postals go from 1 to 946.'); return n; };

// CID roster title -> what they can do. Anyone not on the CID roster is patrol.
export function roleFor(title) {
  const t = String(title || '').split('\u00b7').pop().trim().toLowerCase();
  if (!/CID/i.test(title || '')) return 'officer';
  if (t === 'director' || t === 'deputy director') return 'command';
  if (t === 'honorary detective') return 'high';
  if (t === 'lead detective') return 'sup';
  if (t === 'detective' || t === 'probationary detective') return 'det';
  return 'officer';
}
// "View the MDT as..." sessions start with PV once decoded. The portal has already checked the signature.
export function isPreview(session) { try { return atob(session.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')).startsWith('PV|'); } catch (_) { return true; } }
// Callsigns get handed to someone else after promotions, so cases are tied to the person's account ID.
let rosterAt = 0, rosterNow = null;
async function roster(env, request) {
  if (rosterNow && rosterAt > Date.now() - 60000) return rosterNow;
  const d = await (await env.ASSETS.fetch(new URL('/data/portal.json', request.url))).json(), byId = new Map(), byCs = new Map();
  for (const x of d.config.roster) { const [cs, ...n] = String(x.name || '').split('|'), o = { id: String(x.id || ''), cs: n.length ? cs.trim().toUpperCase() : '', name: (n.length ? n.join('|') : cs).trim(), extra: x.extra || '' }; if (!o.id) continue; byId.set(o.id, o); if (o.cs) byCs.set(o.cs, o); }
  rosterAt = Date.now(); return (rosterNow = { byId, byCs });
}
const tag = (o) => (o.cs + ' ' + o.name).trim();
const shown = (me, id) => { const o = id && me.R.byId.get(id); return o ? tag(o) : id ? 'Former member' : ''; };
const crewOf = (me, cs) => me.R.byCs.get(String(cs).trim().toUpperCase());
function leadId(me, v) { const cs = text(v, 12).toUpperCase(); if (!cs) return ''; const o = crewOf(me, cs); if (!o || roleFor(o.extra) === 'officer') throw new Stop(cs + ' is not on the CID roster.'); return o.id; }
const seen = new Map();
async function whoIs(env, request, session) {
  if (!session || typeof session !== 'string' || session.length > 2000) throw new Stop('Sign on again.', 401);
  const hit = seen.get(session); if (hit && hit.until > Date.now()) return hit.me;
  const r = await fetch(env.PORTAL_ENDPOINT, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ action: 'acctMe', session }) });
  const a = await r.json().catch(() => null); if (!a || !a.ok || !a.profile || !a.profile.discordId) throw new Stop('Sign on again.', 401);
  const p = a.profile, R = await roster(env, request), row = R.byId.get(String(p.discordId));
  const me = { id: String(p.discordId), cs: (row && row.cs) || p.callsign || '', name: (row && row.name) || p.name || '', R, role: roleFor(row && row.extra), readOnly: !!p.preview || isPreview(session) };
  if (!me.cs) throw new Stop('Your account has no callsign on the roster yet.', 403);
  // While testing, only the callsigns in CID_TESTERS get in. If it is empty, nobody does. Set it to "everyone" to open up.
  const list = String(env.CID_TESTERS || '').toUpperCase().split(/[\s,]+/).filter(Boolean); if (!list.includes('EVERYONE') && !list.includes(me.cs.toUpperCase())) throw new Stop('The new CID pages are still being tested.', 403);
  me.tag = tag(me);
  if (seen.size > 500) seen.clear(); seen.set(session, { me, until: Date.now() + 60000 }); return me;
}
const isCid = (me) => me.role !== 'officer', isSup = (me) => ['sup', 'command', 'high'].includes(me.role);
const needCid = (me) => { if (!isCid(me)) throw new Stop('This is for CID only.', 403); }, needSup = (me) => { if (!isSup(me)) throw new Stop('A Lead Detective or CID command has to do this.', 403); };
const all = async (q) => (await q.all()).results;

export const api = {
  async me(db, me) { return { me: { cs: me.cs, name: me.name, role: me.role } }; },
  async referSend(db, me, d, now) {
    const body = text(d.text, 20000, 'Paste the whole report first.'); if (body.length < 40) throw new Stop('Paste the whole report first.');
    const id = uid(), n = await db.prepare('SELECT COUNT(*) c FROM referrals WHERE by_id = ? AND at > ?').bind(me.id, now - 3600e3).first(); if (n.c >= 15) throw new Stop('That is a lot of reports in an hour. Try again later.', 429);
    await db.prepare('INSERT INTO referrals (id, title, type, why, body, note, by_id, by_cs, at) VALUES (?,?,?,?,?,?,?,?,?)').bind(id, text(d.title, 120, 'Add a title.'), text(d.type, 60, 'Pick a type.'), text(d.why, 120, 'Pick a reason.'), body, text(d.note, 1000), me.id, me.tag, now).run();
    return { id };
  },
  async referMine(db, me) { return { list: await all(db.prepare('SELECT id, title, type, why, body, note, status, reply, no, at FROM referrals WHERE by_id = ? ORDER BY at DESC LIMIT 50').bind(me.id)) }; },
  async referInbox(db, me) { needSup(me); return { list: await all(db.prepare("SELECT id, title, type, why, body, note, by_cs, status, reply, no, at FROM referrals ORDER BY status = 'Waiting' DESC, at DESC LIMIT 100")) }; },
  async referReturn(db, me, d) {
    needSup(me); const r = await db.prepare("UPDATE referrals SET status = 'Sent back', reply = ? WHERE id = ? AND status = 'Waiting'").bind(me.tag + ': ' + text(d.reason, 500, 'Tell the officer what is missing.'), text(d.id, 60)).run();
    if (!r.meta.changes) throw new Stop('Someone already handled that report.', 409); return {};
  },
  // Claiming the report first means two supervisors can never open it twice.
  async referAccept(db, me, d, now) {
    needSup(me); const id = text(d.id, 60), r = await db.prepare('SELECT * FROM referrals WHERE id = ?').bind(id).first(); if (!r) throw new Stop('That report is gone.', 404);
    let no = text(d.no, 20); const join = !!no; if (join) { const c = await db.prepare('SELECT status FROM cases WHERE no = ?').bind(no).first(); if (!c) throw new Stop('That case is not on file.', 404); if (c.status === 'Closed') throw new Stop('That case is closed.'); }
    else no = await newNo(db, now);
    const unit = UNITS.includes(d.unit) ? d.unit : 'Major Crimes', place = join ? null : postal(d.postal), names = [...new Set((Array.isArray(d.people) ? d.people : []).map((n) => text(n, 80)).filter((n) => key(n)))].slice(0, 20);
    const took = await db.prepare("UPDATE referrals SET status = 'Accepted', no = ?, reply = ? WHERE id = ? AND status = 'Waiting'").bind(no, (join ? 'Added to ' : 'Opened as ') + no + '.', id).run();
    if (!took.meta.changes) throw new Stop('Someone already handled that report.', 409);
    const q = [], crew = [...new Set([r.by_id, ...(Array.isArray(d.officers) ? d.officers : []).slice(0, 12).map((x) => (crewOf(me, x) || {}).id).filter(Boolean)])];
    crew.forEach((x) => q.push(db.prepare('INSERT OR IGNORE INTO case_crew VALUES (?,?)').bind(no, x)));
    if (!join) q.push(db.prepare('INSERT INTO cases (no, title, type, unit, postal, summary, opened_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').bind(no, r.title, r.type, unit, place, r.why + '.', now, now));
    else q.push(db.prepare('UPDATE cases SET updated_at = ?, ver = ver + 1 WHERE no = ?').bind(now, no));
    q.push(db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,1,?)').bind(uid(), no, r.by_cs, r.body, now));
    names.forEach((n) => { const k = key(n); q.push(db.prepare('INSERT OR IGNORE INTO people (id, name, name_key, updated_at) VALUES (?,?,?,?)').bind(uid(), n, k, now), db.prepare('INSERT OR IGNORE INTO case_people (no, person_id) SELECT ?, id FROM people WHERE name_key = ?').bind(no, k), db.prepare("INSERT INTO person_log SELECT ?, id, 'Report', ?, ?, 0, ? FROM people WHERE name_key = ?").bind(uid(), 'Named in a patrol report: ' + r.type.toLowerCase(), r.by_cs, now, k)); });
    try { await db.batch(q); } catch (e) { await db.prepare("UPDATE referrals SET status = 'Waiting', no = '', reply = '' WHERE id = ?").bind(id).run(); throw e; }
    return { no };
  },
  async cases(db, me) {
    if (isCid(me)) return { list: (await all(db.prepare('SELECT no, title, type, unit, lead, status, pri, postal, opened_at, updated_at, ver FROM cases ORDER BY updated_at DESC LIMIT 500'))).map((c) => ({ ...c, lead: shown(me, c.lead) })) };
    return { list: (await all(db.prepare('SELECT c.no, c.title, c.type, c.unit, c.lead, c.status, c.updated_at FROM cases c JOIN case_crew o ON o.no = c.no WHERE o.officer_id = ? ORDER BY c.updated_at DESC LIMIT 200').bind(me.id))).map((c) => ({ ...c, lead: shown(me, c.lead) })) };
  },
  async caseOpen(db, me, d) {
    const no = text(d.no, 20, 'Pick a case.'), c = await db.prepare('SELECT * FROM cases WHERE no = ?').bind(no).first(), on = await db.prepare('SELECT 1 x FROM case_crew WHERE no = ? AND officer_id = ?').bind(no, me.id).first();
    if (!c || (!isCid(me) && !on)) throw new Stop('That case is not on file.', 404);
    c.lead_cs = ((c.lead && me.R.byId.get(c.lead)) || {}).cs || ''; c.lead = shown(me, c.lead);
    if (!isCid(me)) return { kase: { no: c.no, title: c.title, type: c.type, unit: c.unit, lead: c.lead, status: c.status }, notes: await all(db.prepare('SELECT who, body, at FROM case_notes WHERE no = ? AND open = 1 ORDER BY at DESC').bind(no)) };
    return { kase: c, officers: (await all(db.prepare('SELECT officer_id FROM case_crew WHERE no = ?').bind(no))).map((o) => shown(me, o.officer_id)).sort(), people: await all(db.prepare('SELECT p.id, p.name, x.role FROM case_people x JOIN people p ON p.id = x.person_id WHERE x.no = ?').bind(no)), notes: await all(db.prepare('SELECT who, body, open, at FROM case_notes WHERE no = ? ORDER BY at DESC').bind(no)) };
  },
  async caseNew(db, me, d, now) {
    needCid(me); const no = await newNo(db, now);
    await db.batch([db.prepare('INSERT INTO cases (no, title, type, unit, lead, pri, postal, summary, opened_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(no, text(d.title, 120, 'Give the case a title.'), text(d.type, 60, 'Pick a type.'), UNITS.includes(d.unit) ? d.unit : 'Major Crimes', isSup(me) ? leadId(me, d.lead) : me.id, PRIS.includes(d.pri) ? d.pri : 'Medium', postal(d.postal), text(d.summary, 4000), now, now), db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, 'Opened the case.', now)]);
    return { no };
  },
  // ver is the version the detective was looking at. If someone saved since then, nothing is overwritten.
  async caseEdit(db, me, d, now) {
    needCid(me); const no = text(d.no, 20, 'Pick a case.'), set = {}, p = d.set || {};
    if ('status' in p) { if (!STATUSES.includes(p.status)) throw new Stop('Pick a status from the list.'); if (p.status === 'Closed') needSup(me); set.status = p.status; }
    if ('lead' in p) { needSup(me); set.lead = leadId(me, p.lead); } if ('title' in p) set.title = text(p.title, 120, 'Give the case a title.'); if ('summary' in p) set.summary = text(p.summary, 4000);
    if ('pri' in p) { if (!PRIS.includes(p.pri)) throw new Stop('Pick a priority from the list.'); set.pri = p.pri; } if ('postal' in p) set.postal = postal(p.postal);
    const k = Object.keys(set); if (!k.length) throw new Stop('Nothing to change.');
    const now1 = await db.prepare('SELECT status FROM cases WHERE no = ?').bind(no).first(); if (!now1) throw new Stop('That case is not on file.', 404); if (now1.status === 'Closed') needSup(me);
    const r = await db.prepare('UPDATE cases SET ' + k.map((x) => x + ' = ?').join(', ') + ', updated_at = ?, ver = ver + 1 WHERE no = ? AND ver = ?').bind(...k.map((x) => set[x]), now, no, Number(d.ver)).run();
    if (!r.meta.changes) throw new Stop('Someone else just changed this case. Look at the new version, then try again.', 409);
    await db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, k.map((x) => 'Changed ' + x + (['status', 'lead', 'pri'].includes(x) ? ' to ' + ((x === 'lead' ? shown(me, set.lead) : set[x]) || 'nobody') : '')).join('. ') + '.', now).run(); return { ver: Number(d.ver) + 1 };
  },
  async caseNote(db, me, d, now) {
    const no = text(d.no, 20, 'Pick a case.'), c = await db.prepare('SELECT status FROM cases WHERE no = ?').bind(no).first(), on = isCid(me) || await db.prepare('SELECT 1 x FROM case_crew WHERE no = ? AND officer_id = ?').bind(no, me.id).first(); if (!c || !on) throw new Stop('That case is not on file.', 404);
    await db.batch([db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,?,?)').bind(uid(), no, me.tag, text(d.text, 4000, 'Write something first.'), !isCid(me) || d.open ? 1 : 0, now), db.prepare('UPDATE cases SET updated_at = ? WHERE no = ?').bind(now, no)]); return {};
  },
  async casePerson(db, me, d, now) {
    needCid(me); const no = text(d.no, 20, 'Pick a case.'), name = text(d.name, 80, 'Type a name first.'), k = key(name); if (!k) throw new Stop('Type a name first.'); if (!await db.prepare('SELECT 1 x FROM cases WHERE no = ?').bind(no).first()) throw new Stop('That case is not on file.', 404);
    await db.batch([db.prepare('INSERT OR IGNORE INTO people (id, name, name_key, updated_at) VALUES (?,?,?,?)').bind(uid(), name, k, now), db.prepare('INSERT INTO case_people (no, person_id, role) SELECT ?, id, ? FROM people WHERE name_key = ? ON CONFLICT (no, person_id) DO UPDATE SET role = excluded.role').bind(no, text(d.role, 60), k), db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, 'Added ' + name + ' to the case.', now), db.prepare('UPDATE cases SET updated_at = ? WHERE no = ?').bind(now, no)]); return {};
  },
  // Names already on file that appear in a report. CID also gets the open cases those people are in.
  async match(db, me, d) {
    const t = ' ' + text(d.text, 20000).toUpperCase().replace(/[^A-Z0-9]+/g, ' ') + ' ', found = (await all(db.prepare('SELECT id, name FROM people LIMIT 5000'))).filter((p) => { const n = p.name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); return n.length > 3 && t.includes(' ' + n + ' '); }).slice(0, 20);
    const cases = []; if (isCid(me)) for (const p of found) for (const c of await all(db.prepare("SELECT c.no, c.title FROM case_people x JOIN cases c ON c.no = x.no WHERE x.person_id = ? AND c.status NOT IN ('Closed', 'Cold Case')").bind(p.id))) { const o = cases.find((y) => y.no === c.no); if (o) o.who.push(p.name); else cases.push({ ...c, who: [p.name] }); }
    const officers = {}; for (const cs of new Set(String(d.text).toUpperCase().match(/\bL-\d{3}\b/g) || [])) { const o = crewOf(me, cs); officers[cs] = o ? o.name : ''; }
    return { officers, names: found.map((p) => p.name), ...(isCid(me) ? { cases } : {}) };
  },
  async personNew(db, me, d, now) {
    const name = text(d.name, 80, 'Add a name or description.'), k = key(name), id = uid(); if (!k) throw new Stop('Add a name or description.');
    const old = await db.prepare('SELECT id, name FROM people WHERE name_key = ?').bind(k).first(); if (old) return { id: old.id, already: true };
    await db.batch([db.prepare('INSERT INTO people (id, name, name_key, aka, dob, phone, gang, updated_at) VALUES (?,?,?,?,?,?,?,?)').bind(id, name, k, text(d.aka, 120), text(d.dob, 40), text(d.phone, 40), text(d.gang, 80), now), db.prepare("INSERT INTO person_log VALUES (?,?,'Note','Profile created',?,0,?)").bind(uid(), id, me.tag, now)]); return { id };
  },
  async personEdit(db, me, d, now) {
    const id = text(d.id, 60, 'Pick a profile.'), p = d.set || {}, set = {}; for (const [k, m] of [['aka', 120], ['dob', 40], ['phone', 40], ['gang', 80]]) if (k in p) set[k] = text(p[k], m);
    if ('flags' in p) { if (!Array.isArray(p.flags)) throw new Stop('Bad request.'); set.flags = JSON.stringify(p.flags.filter((f) => ['Armed', 'Flight risk'].includes(f))); } const k = Object.keys(set); if (!k.length) throw new Stop('Nothing to change.');
    const r = await db.prepare('UPDATE people SET ' + k.map((x) => x + ' = ?').join(', ') + ', updated_at = ?, ver = ver + 1 WHERE id = ? AND ver = ?').bind(...k.map((x) => set[x]), now, id, Number(d.ver)).run(); if (!r.meta.changes) throw new Stop('Someone else just changed this profile. Look at the new version, then try again.', 409);
    await db.prepare("INSERT INTO person_log VALUES (?,?,'Note',?,?,0,?)").bind(uid(), id, 'flags' in set ? 'Flags are now: ' + (JSON.parse(set.flags).join(', ') || 'none') : 'Updated the details', me.tag, now).run(); return {};
  },
  async people(db, me, d) { const q = key(text(d.q, 60)); return { list: await all(db.prepare('SELECT id, name, aka, gang, flags FROM people WHERE name_key LIKE ? ORDER BY updated_at DESC LIMIT 100').bind('%' + q + '%')) }; },
  async person(db, me, d) {
    const id = text(d.id, 60, 'Pick a profile.'), p = await db.prepare('SELECT * FROM people WHERE id = ?').bind(id).first(); if (!p) throw new Stop('That profile is not on file.', 404); delete p.name_key;
    const cs = await all(db.prepare("SELECT c.no, c.title, c.lead, c.status FROM case_people x JOIN cases c ON c.no = x.no WHERE x.person_id = ?").bind(id)), live = cs.filter((c) => !['Closed', 'Cold Case'].includes(c.status));
    return { person: p, log: await all(db.prepare('SELECT kind, body, who, locked, at FROM person_log WHERE person_id = ?' + (isCid(me) ? '' : ' AND locked = 0') + ' ORDER BY at DESC LIMIT 300').bind(id)), ...(isCid(me) ? { cases: cs } : { interest: live.length > 0, contact: shown(me, (live.find((c) => c.lead) || {}).lead) || 'CID' }) };
  },
  async personNote(db, me, d, now) {
    const id = text(d.id, 60, 'Pick a profile.'), body = text(d.text, 2000, 'Type something first.'); if (!await db.prepare('SELECT 1 x FROM people WHERE id = ?').bind(id).first()) throw new Stop('That profile is not on file.', 404);
    await db.batch([db.prepare("INSERT INTO person_log VALUES (?,?,'Note',?,?,?,?)").bind(uid(), id, body, me.tag, isCid(me) && d.locked ? 1 : 0, now), db.prepare('UPDATE people SET updated_at = ? WHERE id = ?').bind(now, id)]); return {};
  }
};
async function newNo(db, now) { const y = String(new Date(now).getUTCFullYear()).slice(2); for (let i = 0; i < 20; i++) { const no = 'CID-' + y + '-' + String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0'); if (!await db.prepare('SELECT 1 x FROM cases WHERE no = ?').bind(no).first()) return no; } throw new Stop('Could not make a case number. Try again.', 503); }
const READS = new Set(['me', 'referMine', 'referInbox', 'cases', 'caseOpen', 'people', 'person', 'match']);

export async function run(env, me, d, now = Date.now()) {
  if (!Object.hasOwn(api, d.action)) throw new Stop('Unknown action.', 404); const read = READS.has(d.action);
  if (!read && me.readOnly) throw new Stop('Preview mode is read only.', 403);
  const out = await api[d.action](env.CID_DB, me, d, now);
  if (!read) await env.CID_DB.prepare('INSERT INTO audit (who, action, target, at) VALUES (?,?,?,?)').bind(me.cs + ' ' + me.id, d.action, String(d.no || out.no || d.id || out.id || '').slice(0, 60), now).run();
  return { ok: true, ...out };
}
let ready = false;
export async function onRequestPost({ request, env }) {
  try {
    if (Number(request.headers.get('content-length') || 0) > 60000) throw new Stop('That is too big.', 413);
    const o = request.headers.get('origin'); if (o && new URL(o).host !== new URL(request.url).host) throw new Stop('Not allowed.', 403);
    const d = await request.json().catch(() => null); if (!d || typeof d !== 'object') throw new Stop('Bad request.');
    const me = await whoIs(env, request, d.session);
    if (!ready) { await env.CID_DB.batch([env.CID_DB.prepare('CREATE TABLE IF NOT EXISTS case_crew (no TEXT NOT NULL, officer_id TEXT NOT NULL, PRIMARY KEY (no, officer_id))'), env.CID_DB.prepare('CREATE INDEX IF NOT EXISTS case_crew_o ON case_crew (officer_id)')]); ready = true; }
    return json(await run(env, me, d));
  } catch (e) { if (e instanceof Stop) return json({ ok: false, error: e.message }, e.status); console.error(e); return json({ ok: false, error: 'Something went wrong. Nothing was lost, try again.' }, 500); }
}
