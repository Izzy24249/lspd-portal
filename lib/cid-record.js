// The master file: descriptors, record numbers, arrest history and associates for people, vehicles and weapons.
// cid.js passes in its helpers and adds these actions to its own list.
export const DISPO = ['Pending', 'Cited', 'Convicted', 'Dismissed', 'Released'];
export const DESC = {
  Person: { sex: 12, race: 30, hgt: 10, wgt: 10, eye: 20, hai: 20, skn: 20, smt: 300, pob: 60, addr: 120, hpo: 3, hng: 60, occ: 80, oln: 30, ols: 20 },
  Vehicle: { vma: 40, vmo: 40, vyr: 4, vco: 40, vst: 30, vin: 30 }, Weapon: { typ: 30, mak: 40, mod: 40, cal: 20 }
};
export const RECORD_TABLES = [
  'CREATE TABLE IF NOT EXISTS descs (ref TEXT PRIMARY KEY, data TEXT NOT NULL)',
  // Which photo is the profile photo, and where the face is in it (x, y and shape of the picture)
  'CREATE TABLE IF NOT EXISTS faces (ref TEXT PRIMARY KEY, photo TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, r REAL NOT NULL)',
  'CREATE TABLE IF NOT EXISTS log_spots (log_id TEXT PRIMARY KEY, postal INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rec_no (n INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE)',
  "CREATE TABLE IF NOT EXISTS arrests (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, happened INTEGER NOT NULL, charges TEXT NOT NULL, report TEXT NOT NULL DEFAULT '', dispo TEXT NOT NULL DEFAULT 'Pending', no TEXT NOT NULL DEFAULT '', who TEXT NOT NULL, who_id TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)",
  'CREATE INDEX IF NOT EXISTS arrests_p ON arrests (person_id, happened)',
  "CREATE TABLE IF NOT EXISTS assocs (a TEXT NOT NULL, b TEXT NOT NULL, how TEXT NOT NULL DEFAULT '', who TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (a, b))",
  'CREATE INDEX IF NOT EXISTS assocs_b ON assocs (b)',
  // Arrest warrants served before this page existed
  "INSERT OR IGNORE INTO arrests (id, person_id, happened, charges, no, who, at) SELECT 'w-' || id, person_id, served_at, why, no, served_by, served_at FROM warrants WHERE type = 'Arrest' AND stage = 3 AND person_id <> ''"
];
export const RECORD_READS = ['reports', 'lookup', 'bolos'];
export const recNo = (kind, n) => n ? kind[0] + '-' + (100000 + n) : '';
export const fromRec = (v) => { const m = /^[PVW]-?(1\d{5})$/i.exec(String(v || '').trim()); return m ? Number(m[1]) - 100000 : 0; };
// Keeps only fields this kind of record has.
export function cleanDesc(H, kind, old, set) { const o = { ...old }; for (const [k, m] of Object.entries(DESC[kind])) if (k in set) { const v = H.text(set[k], m); if (v) o[k] = v; else delete o[k]; } return o; }
// The profile photo as one small piece of text: link, then face position
export const faceSql = (cid) => "(SELECT f.url || '|' || COALESCE(z.x, '') || '|' || COALESCE(z.y, '') || '|' || COALESCE(z.r, '') FROM photos f LEFT JOIN faces z ON z.photo = f.id WHERE f.ref = p.id" + (cid ? '' : ' AND f.locked = 0') + ' ORDER BY z.photo IS NULL, f.at DESC LIMIT 1) face';
export const wantedSql = (cid) => "(SELECT COUNT(*) FROM warrants w WHERE w.person_id = p.id AND w.type = 'Arrest' AND w.stage = 2" + (cid ? '' : ' AND w.pub = 1') + ')';

export function record(H) {
  const { Stop, text, key, uid, all, isCid, isSup, putPerson } = H, one = (db, q, ...a) => db.prepare(q).bind(...a).first();
  const who = async (db, id) => { const p = await one(db, 'SELECT id, name FROM people WHERE id = ?', text(id, 60, 'Pick a profile.')); if (!p) throw new Stop('That profile is not on file.', 404); return p; };
  const log = (db, me, id, body, now, locked) => db.prepare("INSERT INTO person_log VALUES (?,?,'Note',?,?,?,?)").bind(uid(), id, body, me.tag, locked ? 1 : 0, now), fresh = (db, id, now) => db.prepare('UPDATE people SET updated_at = ? WHERE id = ?').bind(now, id);
  const plain = (l) => l.map((x) => x.replace(/\s*\([^)]*\)\s*$/, '')).join(', ');
  const arrest = async (db, me, id) => { const a = await one(db, 'SELECT * FROM arrests WHERE id = ?', text(id, 60, 'Pick an arrest.')); if (!a) throw new Stop('That entry is gone.', 404); if (a.who_id !== me.id && !isCid(me)) throw new Stop('Only the officer who entered it or CID can change it.', 403); return a; };
  return {
    async arrestAdd(db, me, d, now) {
      const p = await who(db, d.person), t = Number(d.happened), ch = [...new Set((Array.isArray(d.charges) ? d.charges : []).map((x) => text(x, 200)).filter(Boolean))].slice(0, 25), dispo = DISPO.includes(d.dispo) ? d.dispo : 'Pending'; if (!ch.length) throw new Stop('Add at least one charge.'); if (!Number.isFinite(t) || t < 1.5e12 || t > now + 864e5) throw new Stop('Pick the date of the arrest.');
      const id = uid(); await db.batch([db.prepare('INSERT INTO arrests (id, person_id, happened, charges, report, dispo, who, who_id, at) VALUES (?,?,?,?,?,?,?,?,?)').bind(id, p.id, Math.round(t), JSON.stringify(ch), text(d.report, 60), dispo, me.tag, me.id, now), log(db, me, p.id, 'Arrest entered: ' + plain(ch), now), fresh(db, p.id, now)]); return { id };
    },
    async arrestSet(db, me, d, now) { const a = await arrest(db, me, d.id); if (!DISPO.includes(d.dispo)) throw new Stop('Pick a result from the list.'); await db.batch([db.prepare('UPDATE arrests SET dispo = ? WHERE id = ?').bind(d.dispo, a.id), log(db, me, a.person_id, plain(JSON.parse(a.charges)) + ': now ' + d.dispo.toLowerCase(), now), fresh(db, a.person_id, now)]); return {}; },
    async arrestRemove(db, me, d, now) { const a = await arrest(db, me, d.id); if (a.id.startsWith('w-')) throw new Stop('This came from a served warrant, so it stays.'); if (a.who_id !== me.id && !isSup(me)) throw new Stop('Only the officer who entered it or a Lead Detective can remove it.', 403); await db.batch([db.prepare('DELETE FROM arrests WHERE id = ?').bind(a.id), log(db, me, a.person_id, 'Arrest entry removed: ' + plain(JSON.parse(a.charges)), now)]); return {}; },
    async assocAdd(db, me, d, now) {
      const p = await who(db, d.person), name = text(d.name, 80, 'Type a name first.'), k = key(name), how = text(d.how, 60); if (!k) throw new Stop('Type a name first.'); await putPerson(db, name, now).run(); const o = await one(db, 'SELECT id, name FROM people WHERE name_key = ?', k); if (o.id === p.id) throw new Stop('That is the same person.');
      if (await one(db, 'SELECT 1 x FROM assocs WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)', p.id, o.id, o.id, p.id)) throw new Stop(o.name + ' is already listed.'); const s = how ? ' (' + how + ')' : ''; await db.batch([db.prepare('INSERT INTO assocs VALUES (?,?,?,?,?)').bind(p.id, o.id, how, me.tag, now), log(db, me, p.id, 'Associate added: ' + o.name + s, now), log(db, me, o.id, 'Associate added: ' + p.name + s, now), fresh(db, p.id, now)]); return { id: o.id };
    },
    async assocRemove(db, me, d, now) { const p = await who(db, d.person), o = await who(db, d.other), r = await db.prepare('DELETE FROM assocs WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)').bind(p.id, o.id, o.id, p.id).run(); if (!r.meta.changes) throw new Stop('Already removed.', 404); await log(db, me, p.id, 'Associate removed: ' + o.name, now).run(); return {}; },
    async faceSet(db, me, d) { const p = await one(db, 'SELECT id, ref, locked FROM photos WHERE id = ?', text(d.id, 60, 'Pick a photo.')); if (!p || (p.locked && !isCid(me))) throw new Stop('That photo is gone.', 404); const n = [d.x, d.y, d.r].map(Number); if (!n.every(Number.isFinite) || n[0] < 0 || n[0] > 1 || n[1] < 0 || n[1] > 1 || n[2] < 0.1 || n[2] > 10) throw new Stop('Click on the face in the photo.'); await db.prepare('INSERT INTO faces VALUES (?,?,?,?,?) ON CONFLICT (ref) DO UPDATE SET photo = excluded.photo, x = excluded.x, y = excluded.y, r = excluded.r').bind(p.ref, p.id, ...n).run(); return {}; },
    // Reports filed through the MDT that name this person or plate. The MDT's own records search decides who may look.
    async reports(db, me, d, now, env) {
      const q = text(d.q, 80, 'Nothing to search for.'); if (q.length < 2) throw new Stop('Type at least 2 characters.'); let r; try { r = await (await fetch(env.PORTAL_ENDPOINT, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ action: 'recordsSearch', session: d.session, q, kind: d.kind === 'vehicle' ? 'vehicle' : 'person' }) })).json(); } catch (_) { throw new Stop('The report search did not answer. Try again.', 502); }
      if (!r || !r.ok) throw new Stop((r && r.error !== 'AUTH' && r.error) || 'The report search did not answer. Try again.', 502); return { q, total: r.total || 0, list: (r.results || []).slice(0, 25).map((x) => ({ form: x.form, icon: x.icon, at: x.at, match: x.match || [], fields: x.fields || [] })) };
    },
    // Used by the MDT's Records page: who and what is already on file.
    async lookup(db, me, d) {
      const q = text(d.q, 60), k = key(q), n = fromRec(q), any = q.toUpperCase().replace(/[%_]/g, ''); if (k.length < 2) return { people: [], files: [] };
      return { people: d.kind === 'vehicle' ? [] : (await all(db.prepare('SELECT p.id, p.name, p.aka, p.dob, p.gang, p.flags, r.n, ' + faceSql(isCid(me)) + ', ' + wantedSql(isCid(me)) + ' wanted, (SELECT COUNT(*) FROM arrests a WHERE a.person_id = p.id) arrests FROM people p LEFT JOIN rec_no r ON r.ref = p.id WHERE p.name_key LIKE ? OR UPPER(p.aka) LIKE ? OR r.n = ? ORDER BY wanted DESC, p.updated_at DESC LIMIT 12').bind('%' + k + '%', '%' + any + '%', n || -1))).map(({ n: x, ...p }) => ({ ...p, rec: recNo('Person', x) })),
        files: d.kind === 'person' ? [] : (await all(db.prepare('SELECT f.id, f.tag, f.kind, f.name, f.flags, r.n, (SELECT name FROM people p WHERE p.id = f.owner) owner FROM files f LEFT JOIN rec_no r ON r.ref = f.id WHERE f.tag_key LIKE ? OR UPPER(f.name) LIKE ? OR r.n = ? ORDER BY f.updated_at DESC LIMIT 12').bind('%' + k + '%', '%' + any + '%', n || -1))).map(({ n: x, ...f }) => ({ ...f, rec: recNo(f.kind, x) })) };
    },
    async bolos(db) { return { list: await all(db.prepare("SELECT f.id, f.tag, f.kind, f.name, f.flags, (SELECT postal FROM file_log l WHERE l.file_id = f.id AND l.locked = 0 AND l.postal IS NOT NULL ORDER BY l.at DESC LIMIT 1) postal, (SELECT MAX(at) FROM file_log l WHERE l.file_id = f.id AND l.locked = 0 AND l.postal IS NOT NULL) seen FROM files f WHERE f.flags LIKE '%\"BOLO\"%' ORDER BY f.updated_at DESC LIMIT 60")) }; }
  };
}
// Everything a record sheet needs on top of the profile or file itself.
export async function sheet(H, db, me, id, kind) {
  const { all, isCid, isSup } = H, one = (q, ...a) => db.prepare(q).bind(...a).first(); let n = await one('SELECT n FROM rec_no WHERE ref = ?', id);
  if (!n && !me.readOnly) { await db.prepare('INSERT OR IGNORE INTO rec_no (ref) VALUES (?)').bind(id).run(); n = await one('SELECT n FROM rec_no WHERE ref = ?', id); }
  const s = await one('SELECT data FROM descs WHERE ref = ?', id), out = { rec: recNo(kind, n && n.n), desc: s ? JSON.parse(s.data) : {} }; const seen = isCid(me) ? '' : ' AND l.locked = 0';
  // Where this file, or this person's vehicles and weapons, have been seen
  out.spots = await all(db.prepare('SELECT l.postal, l.at, l.body, f.id fid, f.tag FROM file_log l JOIN files f ON f.id = l.file_id WHERE ' + (kind === 'Person' ? 'f.owner = ?' : 'f.id = ?') + ' AND l.postal IS NOT NULL' + seen + ' ORDER BY l.at DESC LIMIT 30').bind(id)); const fc = await one('SELECT z.photo, z.x, z.y, z.r FROM faces z JOIN photos f ON f.id = z.photo WHERE z.ref = ?' + (isCid(me) ? '' : ' AND f.locked = 0'), id); out.face = fc || null; if (kind !== 'Person') return out;
  // Sightings of the person, not just their car
  out.spots = [...out.spots, ...await all(db.prepare('SELECT s.postal, l.at, l.body FROM person_log l JOIN log_spots s ON s.log_id = l.id WHERE l.person_id = ?' + seen + ' ORDER BY l.at DESC LIMIT 30').bind(id))].sort((a, b) => b.at - a.at);
  out.arrests = (await all(db.prepare('SELECT * FROM arrests WHERE person_id = ? ORDER BY happened DESC LIMIT 200').bind(id))).map(({ who_id, no, person_id, ...a }) => ({ ...a, charges: JSON.parse(a.charges), auto: a.id.startsWith('w-'), can: who_id === me.id || isCid(me), del: !a.id.startsWith('w-') && (who_id === me.id || isSup(me)), ...(isCid(me) ? { no } : {}) }));
  out.assocs = await all(db.prepare('SELECT p.id, p.name, p.gang, x.how, ' + faceSql(isCid(me)) + ' FROM assocs x JOIN people p ON p.id = CASE WHEN x.a = ? THEN x.b ELSE x.a END WHERE x.a = ? OR x.b = ? ORDER BY p.name LIMIT 100').bind(id, id, id)); return out;
}
