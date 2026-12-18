'use strict';
// BKS SmartCheck - shared server. Zero npm dependencies. Needs Node.js 22.13+ (built-in SQLite).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });
{ // a restore scheduled by the admin: swap the restored data in before the database opens
  const pend = path.join(DATA, 'restore-pending'), old = path.join(DATA, 'before-restore'), FILES = ['bks.db', 'bks.db-wal', 'bks.db-shm', 'secret.key'];
  if (fs.existsSync(path.join(pend, 'bks.db'))) {
    try {
      fs.rmSync(old, { recursive: true, force: true }); fs.mkdirSync(old, { recursive: true });
      for (const f of FILES) if (fs.existsSync(path.join(DATA, f))) fs.renameSync(path.join(DATA, f), path.join(old, f));
      fs.copyFileSync(path.join(pend, 'bks.db'), path.join(DATA, 'bks.db'));
      if (fs.existsSync(path.join(pend, 'secret.key'))) fs.writeFileSync(path.join(DATA, 'secret.key'), fs.readFileSync(path.join(pend, 'secret.key')), { mode: 0o600 });
      fs.rmSync(pend, { recursive: true, force: true }); console.log('Backup restored. The previous data was kept in ' + old);
    } catch (e) {
      console.error('Restore failed, keeping the current data:', e.message);
      for (const f of FILES) if (!fs.existsSync(path.join(DATA, f)) && fs.existsSync(path.join(old, f))) fs.renameSync(path.join(old, f), path.join(DATA, f));
      fs.rmSync(pend, { recursive: true, force: true });
    }
  }
}
const db = new DatabaseSync(path.join(DATA, 'bks.db'));
db.exec(`pragma journal_mode=wal; pragma busy_timeout=5000; pragma foreign_keys=on;
create table if not exists users(id integer primary key, username text unique not null, name text not null,
  role text not null check(role in('admin','manager','volunteer')), salt text not null, hash text not null, active integer not null default 1);
create table if not exists desks(id integer primary key, name text unique not null);
create table if not exists sessions(token text primary key, user_id integer not null, desk text not null, created integer not null);
create table if not exists regs(id integer primary key, k text unique not null, regid text, first text, last text, name text,
  nid_hash text, nid_last4 text, dob text, ageyrs text, age text, gender text, school text, whatsapp text, wa8 text, mobile text,
  mobile8 text, parent text, country text, pay text, status text, source text not null default 'import',
  paystatus text, pay_desk text, pay_by text, pay_at text, created text not null default (datetime('now')));
create index if not exists i_nid on regs(nid_hash); create index if not exists i_mob on regs(mobile8);
create table if not exists attendance(reg_id integer primary key references regs(id), at text not null, desk text not null, vol text not null);
create table if not exists settings(k text primary key, v text);
create table if not exists audit(id integer primary key, at text default (datetime('now')), actor text, action text, detail text);`);

try { db.exec('alter table regs add column nid_enc text'); } catch (e) { /* already exists */ }
try { db.exec('alter table regs add column email text'); } catch (e) { /* already exists */ }
try { db.exec('alter table regs add column pay_method text'); } catch (e) { /* already exists */ }
try { db.exec('alter table regs add column prize text'); } catch (e) { /* already exists */ }
try { db.exec('alter table desks add column pay_on integer not null default 1'); } catch (e) { /* already exists */ }
try { db.exec('alter table regs add column jf_updated text'); } catch (e) { /* already exists */ }
db.exec(`create table if not exists email_log(reg_id integer primary key, to_addr text, status text not null, tries integer not null default 0, err text, at text);
create table if not exists fcodes(code text primary key, reg_id integer, linked_at text, linked_by text, linked_desk text, voided integer not null default 0, printed_at text);
create index if not exists i_fc_reg on fcodes(reg_id);`);
try { db.exec('alter table sessions add column ttl integer'); } catch (e) { /* already exists */ }
if (!String((db.prepare("select sql from sqlite_master where name='users'").get() || {}).sql).includes("'manager'")) {
  db.exec("begin"); db.exec("create table users_new(id integer primary key, username text unique not null, name text not null, role text not null check(role in('admin','manager','volunteer')), salt text not null, hash text not null, active integer not null default 1); insert into users_new select id,username,name,role,salt,hash,active from users; drop table users; alter table users_new rename to users;"); db.exec("commit");
}
db.prepare('delete from sessions where created < ?').run(Date.now() - 31 * 86400e3);
// ---------- secrets & passwords ----------
const keyFile = path.join(DATA, 'secret.key');
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const PEPPER = fs.readFileSync(keyFile, 'utf8').trim();
const pwHash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const nowIso = () => new Date().toISOString();
const normId = raw => { const s = String(raw || '').trim(); const m = s.match(/(?<!\d)\d{9}(?!\d)/); return (m ? m[0] : s).replace(/[\s\-_.]/g, '').toUpperCase(); };
const digits = s => String(s || '').replace(/\D/g, '');
const hashId = id => crypto.createHmac('sha256', PEPPER).update(normId(id)).digest('hex');
// National ID is also kept encrypted (AES-256-GCM) so it can be printed in a slip QR code. Never returned by search or reports.
const ENCKEY = crypto.createHash('sha256').update('enc:' + PEPPER).digest();
const encId = id => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ENCKEY, iv); const e = Buffer.concat([c.update(id, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), e]).toString('base64'); };
const decId = b64 => { const b = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', ENCKEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };
const audit = (actor, action, detail) => db.prepare('insert into audit(actor,action,detail) values(?,?,?)').run(actor || '', action, detail || '');

function addUser(username, name, role, pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('insert into users(username,name,role,salt,hash) values(?,?,?,?,?)').run(username, name, role, salt, pwHash(pw, salt));
}
if (!db.prepare('select 1 from users').get()) {
  const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('base64url');
  addUser('admin', 'Administrator', 'admin', pw);
  console.log(`\n*** First start: login "admin" / password "${pw}" (change it in Admin > Users) ***\n`);
}
try { const o = JSON.parse((db.prepare("select v from settings where k='open_groups'").get() || {}).v || '[]'); db.prepare("insert into settings(k,v) values('open_groups',?) on conflict(k) do update set v=excluded.v").run(JSON.stringify(o.map(x => String(x).replace(/^Group\s*/i, '')).filter(x => /^[1-5]$/.test(x)))); } catch (e) { /* ignore */ }
for (const r of db.prepare('select id,dob,age,ageyrs from regs').all()) { const c = computeGroup(r); if (c.age !== r.age || c.ageyrs !== r.ageyrs) db.prepare('update regs set age=?,ageyrs=? where id=?').run(c.age, c.ageyrs, r.id); }
if (!db.prepare('select 1 from desks').get()) ['Desk 1', 'Desk 2', 'Desk 3'].forEach(n => db.prepare('insert into desks(name) values(?)').run(n));
// ---- v3 migrations: desk assignment, per-desk age groups, seat numbers ----
for (const q of ['alter table users add column desk_id integer', 'alter table attendance add column grp text', 'alter table attendance add column seat integer']) { try { db.exec(q); } catch (e) { /* exists */ } }
db.exec('create table if not exists desk_groups(desk_id integer not null, grp text not null, primary key(desk_id, grp)); create table if not exists seat_counters(grp text primary key, last integer not null); create unique index if not exists u_seat on attendance(grp, seat) where seat is not null;');
if (!db.prepare("select 1 from settings where k='desk_groups_migrated'").get()) { // keep today's behaviour: copy the old global open groups to every desk once
  let open = []; try { open = JSON.parse((db.prepare("select v from settings where k='open_groups'").get() || {}).v || '[]'); } catch (e) { open = []; }
  for (const d of db.prepare('select id from desks').all()) for (const g of open) db.prepare('insert or ignore into desk_groups(desk_id,grp) values(?,?)').run(d.id, g);
  db.prepare("insert into settings(k,v) values('desk_groups_migrated','1')").run();
}
for (const a of db.prepare('select a.reg_id, r.age from attendance a join regs r on r.id=a.reg_id where a.seat is null order by a.at').all()) { // seats for check-ins made before seat numbers existed
  const g = /^[1-5]$/.test(a.age || '') ? a.age : null; if (!g) continue;
  const n = ((db.prepare('select last from seat_counters where grp=?').get(g) || {}).last || 0) + 1; if (n > 999) continue;
  db.prepare('update attendance set grp=?, seat=? where reg_id=?').run(g, n, a.reg_id);
  db.prepare('insert into seat_counters(grp,last) values(?,?) on conflict(grp) do update set last=excluded.last').run(g, n);
}

// ---------- helpers ----------
const ok = (res, o = {}, c = 200, h = {}) => { res.writeHead(c, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...h }); res.end(JSON.stringify(o)); };
const fail = (res, c, m, extra) => ok(res, { error: m, ...extra }, c);
const readBody = req => new Promise((rs, rj) => { let n = 0; const b = []; req.on('data', c => { n += c.length; if (n > 30e6) { rj(new Error('Too large')); req.destroy(); } else b.push(c); }); req.on('end', () => { try { rs(b.length ? JSON.parse(Buffer.concat(b)) : {}); } catch (e) { rj(new Error('Bad JSON')); } }); });
const deskPayOk = s => { if (stk && !stk.switches().payDesk) return false; const d = db.prepare('select pay_on from desks where name=?').get(s.desk); return !d || d.pay_on !== 0; }; // global switch AND this desk
let stk = null; // sticker helper from extras.js
let mail = null; // set at the end by extras.js (confirmation e-mail queue)
const PM = ['Cash', 'Benefit Pay', 'Paid early']; // payment methods accepted at the desk
const approved = r => /^\s*approved\s*$/i.test(r.status || '');
const isPaid = s => /^(paid|completed|success(ful)?|received)$/i.test(String(s || '').trim());
// Age groups are calculated from date of birth as on 10 Dec 2026.
function dobParts(dob) {
  const d = String(dob || ''); let m;
  if ((m = d.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return { y: +m[1], mo: +m[2], da: +m[3] };
  if ((m = d.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})/))) return { y: +m[3], mo: +m[2], da: +m[1] };
  return null;
}
function ageAsOf(dob) { const p = dobParts(dob); if (!p) return null; let a = 2026 - p.y; if (12 < p.mo || (12 === p.mo && 10 < p.da)) a--; return a >= 0 && a < 120 ? a : null; }
function groupOf(a) { return a == null ? null : a >= 3 && a <= 5 ? '1' : a >= 6 && a <= 8 ? '2' : a >= 9 && a <= 11 ? '3' : a >= 12 && a <= 14 ? '4' : a >= 15 && a <= 17 ? '5' : null; }
function computeGroup(f) {
  let raw = String(f.age || '').trim(); if (/^no group/i.test(raw)) raw = '';
  const m = raw.match(/^(?:group\s*)?([1-5])\s*(?:\(.*\))?$/i), a = ageAsOf(f.dob), ay = a != null ? String(a) : (f.ageyrs || '');
  if (m) return { age: m[1], ageyrs: ay };
  if (a != null && groupOf(a)) return { age: groupOf(a), ageyrs: ay };
  return { age: raw, ageyrs: ay };
}
function ageOf(r) { const a = ageAsOf(r.dob); return a != null ? String(a) : (r.ageyrs && /^\d+$/.test(r.ageyrs) ? r.ageyrs : ''); }
function openGroups() { try { return JSON.parse((db.prepare("select v from settings where k='open_groups'").get() || {}).v || '[]'); } catch (e) { return []; } }
const groupKey = r => /^[1-5]$/.test(r.age || '') ? r.age : 'Other';
const SEL = 'select r.*, a.at a_at, a.desk a_desk, a.vol a_vol, a.seat a_seat, a.grp a_grp, (select status from email_log where reg_id=r.id) e_status, (select 1 from fcodes where reg_id=r.id and voided=0) f_code from regs r left join attendance a on a.reg_id=r.id';
const ALLG = ['1', '2', '3', '4', '5'];
function allowedGroups(s) { return s.role !== 'volunteer' ? ALLG : db.prepare('select grp from desk_groups where desk_id=? order by grp').all(s.desk_id || 0).map(x => x.grp); }
const shape = (r, allowed = ALLG) => ({ id: r.id, first: r.first, last: r.last, name: r.name, regid: r.regid, approved: approved(r), eligible: isPaid(r.paystatus), group: groupKey(r), grpOpen: allowed.includes(groupKey(r)), status: r.status, dob: r.dob, age: r.age, ageyrs: ageOf(r), gender: r.gender, school: r.school, whatsapp: r.whatsapp, mobile: r.mobile, parent: r.parent, country: r.country, pay: r.pay, paystatus: isPaid(r.paystatus) ? 'Paid' : (r.paystatus || 'Unpaid'), paid: isPaid(r.paystatus), payDesk: r.pay_desk, payBy: r.pay_by, payAt: r.pay_at, payMethod: r.pay_method, emailStatus: r.e_status || '', hasEmail: !!r.email, sticker: !!r.f_code, cpr: r.nid_last4 ? '*****' + r.nid_last4 : '—', att: r.a_at ? { at: r.a_at, desk: r.a_desk, vol: r.a_vol, seat: r.a_seat, grp: r.a_grp } : null, source: r.source });
function session(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]+)/); if (!m) return null;
  const s = db.prepare('select s.token,s.desk,s.created,s.ttl,u.id,u.name,u.role,u.username,u.active,u.desk_id,d.name dname from sessions s join users u on u.id=s.user_id left join desks d on d.id=u.desk_id where s.token=?').get(m[1]);
  if (!s || !s.active || Date.now() - s.created > (s.ttl || 12 * 3600e3)) return null;
  if (s.role === 'volunteer') { if (!s.dname) return null; s.desk = s.dname; }
  return s;
}
const fails = new Map();
const fullName = r => ((r.first || r.name || '') + ' ' + (r.last || '')).trim();

function upsertRow(f, source) {
  const nid = normId(f.nid || ''), h = nid ? hashId(nid) : null, cg = computeGroup(f);
  const k = String(f.regid || '').trim() || h; if (!k) return null;
  const exists = !!db.prepare('select 1 from regs where k=?').get(k);
  const mobile = String(f.mobile || '').trim(), wa = String(f.whatsapp || '').trim();
  db.prepare(`insert into regs(k,regid,first,last,name,nid_hash,nid_last4,nid_enc,dob,ageyrs,age,gender,school,whatsapp,wa8,mobile,mobile8,parent,country,pay,status,paystatus,source,email,pay_method)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    on conflict(k) do update set regid=excluded.regid,first=excluded.first,last=excluded.last,name=excluded.name,nid_hash=excluded.nid_hash,nid_last4=excluded.nid_last4,nid_enc=excluded.nid_enc,
    dob=excluded.dob,ageyrs=excluded.ageyrs,age=excluded.age,gender=excluded.gender,school=excluded.school,whatsapp=excluded.whatsapp,wa8=excluded.wa8,mobile=excluded.mobile,
    mobile8=excluded.mobile8,parent=excluded.parent,country=excluded.country,pay=excluded.pay,status=excluded.status,
    paystatus=regs.paystatus,
    pay_method=regs.pay_method,
    email=case when excluded.email<>'' then excluded.email else regs.email end`)
    .run(k, String(f.regid || '').trim(), f.first || '', f.last || '', f.name || '', h, nid ? nid.slice(-4) : '', nid ? encId(nid) : null, f.dob || '', cg.ageyrs, cg.age, f.gender || '', f.school || '',
      wa, digits(wa).slice(-8), mobile, digits(mobile).slice(-8), f.parent || '', f.country || '', f.pay || '', f.status || '', 'Unpaid', source, String(f.email || '').trim(), '');
  return exists ? 'u' : 'i';
}

// ---------- routes ----------
const H = {};
H['GET /api/desks'] = (q, res) => ok(res, db.prepare('select name from desks order by name').all().map(d => d.name));
H['POST /api/login'] = (q, res, b, u, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim(), f = fails.get(ip) || { n: 0, t: 0 };
  if (f.n >= 10 && Date.now() - f.t < 600e3) return fail(res, 429, 'Too many attempts. Wait 10 minutes.');
  const user = db.prepare('select * from users where username=? and active=1').get(String(b.username || '').trim().toLowerCase());
  let good = false;
  if (user) { const a = Buffer.from(pwHash(String(b.password || ''), user.salt), 'hex'), c = Buffer.from(user.hash, 'hex'); good = crypto.timingSafeEqual(a, c); }
  if (!good) { fails.set(ip, { n: f.n + 1, t: Date.now() }); return fail(res, 401, 'Wrong username or password'); }
  let deskName;
  if (user.role === 'volunteer') {
    const d = user.desk_id ? db.prepare('select name from desks where id=?').get(user.desk_id) : null;
    if (!d) return fail(res, 403, 'No desk is assigned to this account. Ask an admin or manager.');
    deskName = d.name;
  } else deskName = user.role === 'admin' ? 'Admin' : 'Manager';
  fails.delete(ip);
  const token = crypto.randomBytes(24).toString('hex');
  const keep = b.remember !== false && !!b.remember;
  db.prepare('insert into sessions(token,user_id,desk,created,ttl) values(?,?,?,?,?)').run(token, user.id, deskName, Date.now(), keep ? 30 * 86400e3 : 12 * 3600e3);
  audit(user.username, 'login', deskName);
  const secure = (req.headers['x-forwarded-proto'] === 'https' || process.env.HTTPS === '1') ? '; Secure' : '';
  ok(res, { name: user.name, role: user.role, desk: deskName }, 200, { 'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Lax; Path=/${keep ? '; Max-Age=2592000' : ''}${secure}` });
};
H['POST /api/logout'] = (q, res, b, s) => { db.prepare('delete from sessions where token=?').run(s.token); ok(res, {}, 200, { 'Set-Cookie': 'sid=; Max-Age=0; Path=/' }); };
H['GET /api/me'] = (q, res, b, s) => ok(res, { name: s.name, role: s.role, desk: s.desk, username: s.username });
H['GET /api/search'] = (q, res, b, s) => {
  const mode = q.get('mode'), v = q.get('q') || ''; let rows = [];
  if (mode === 'mob') { const d = digits(v); if (d.length < 6) return fail(res, 400, 'Enter at least 6 digits'); rows = db.prepare(SEL + ' where r.mobile8=? or r.wa8=? limit 10').all(d.slice(-8), d.slice(-8)); }
  else if (mode === 'name') {
    if (s.role !== 'admin') return fail(res, 403, 'Admin only');
    const t = v.trim().toLowerCase().replace(/[%_]/g, ''); if (t.length < 2) return fail(res, 400, 'Enter at least 2 characters');
    rows = db.prepare(SEL + " where lower(coalesce(r.first,'')||' '||coalesce(r.last,'')||' '||coalesce(r.name,'')||' '||coalesce(r.regid,'')) like ? limit 20").all('%' + t + '%');
  } else { const n = normId(v); if (!n) return ok(res, { results: [] }); rows = db.prepare(SEL + ' where r.nid_hash=? limit 10').all(hashId(n)); }
  const allowed = allowedGroups(s); ok(res, { results: rows.map(r => ({ ...shape(r, allowed), ...(s.role === 'admin' ? { email: r.email } : {}) })) });
};
const seatTxt = n => n ? String(n).padStart(3, '0') : '';
H['POST /api/checkin'] = (q, res, b, s) => {
  const r = db.prepare('select * from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
  const ex = db.prepare('select * from attendance where reg_id=?').get(r.id);
  const out = (result, a) => ok(res, { result, at: a.at, desk: a.desk, vol: a.vol, seat: a.seat, group: a.grp, name: fullName(r), regid: r.regid });
  if (ex) return out('already', ex);
  if (!isPaid(r.paystatus)) return fail(res, 403, 'Not paid: accept payment before check-in');
  const g = groupKey(r);
  if (g === 'Other') return fail(res, 403, 'No age group set for this participant. Ask an admin.');
  if (!allowedGroups(s).includes(g)) return fail(res, 403, 'Group ' + g + ' is not enabled for ' + s.desk + '. Send the participant to the correct desk.');
  const lk = stk ? stk.prepareLink(r, b.code, s) : {}; if (lk.error) return fail(res, lk.status || 400, lk.error);
  const at = nowIso(); let a;
  db.exec('begin immediate');
  try {
    const next = ((db.prepare('select last from seat_counters where grp=?').get(g) || {}).last || 0) + 1;
    if (next > 999) { db.exec('rollback'); return fail(res, 409, 'Group ' + g + ' is FULL: all 999 seats are allocated. No more seats can be issued for this group.'); }
    const ins = db.prepare('insert or ignore into attendance(reg_id,at,desk,vol,grp,seat) values(?,?,?,?,?,?)').run(r.id, at, s.desk, s.name, g, next);
    if (ins.changes === 1) db.prepare('insert into seat_counters(grp,last) values(?,?) on conflict(grp) do update set last=excluded.last').run(g, next);
    if (ins.changes === 1 && lk.apply && !lk.apply()) { db.exec('rollback'); return fail(res, 409, 'This sticker was just used for someone else. Try another sticker.'); }
    db.exec('commit');
  } catch (e) { try { db.exec('rollback'); } catch (x) { /* already closed */ } throw e; }
  a = db.prepare('select * from attendance where reg_id=?').get(r.id);
  if (a.at === at && a.vol === s.name) audit(s.username, 'check_in', (r.regid || r.k) + ' G' + g + ' seat ' + seatTxt(a.seat));
  out(a.at === at ? 'checked_in' : 'already', a);
};
H['POST /api/pay'] = (q, res, b, s) => {
  const r = db.prepare('select * from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
  if (b.status === 'Paid') {
    if (isPaid(r.paystatus)) return ok(res, { already: true });
    if (s.role === 'volunteer' && !deskPayOk(s)) return fail(res, 403, 'This desk does not accept payments right now. Send the participant to the payment counter.');
    if (!PM.includes(b.method)) return fail(res, 400, 'Choose the payment method: Cash, Benefit Pay or Paid early');
    db.prepare("update regs set paystatus='Paid',pay_desk=?,pay_by=?,pay_at=?,pay_method=? where id=?").run(s.desk, s.name, nowIso(), b.method, r.id); audit(s.username, 'payment_accepted', (r.regid || r.k) + ' @' + s.desk + ' ' + b.method); if (mail && b.sendEmail !== false) mail.enqueue(r.id);
  } else if (b.status === 'Unpaid') {
    if (!isStaff(s)) return fail(res, 403, 'Only an admin or manager can reverse a payment');
    db.prepare("update regs set paystatus='Unpaid',pay_desk=null,pay_by=null,pay_at=null,pay_method=null where id=?").run(r.id); audit(s.username, 'payment_reversed', r.regid || r.k);
  } else return fail(res, 400, 'Bad status');
  ok(res, {});
};
H['POST /api/spot'] = (q, res, b, s) => {
  const need = ['first', 'last', 'nid', 'mobile', 'gender'].filter(k => !String(b[k] || '').trim());
  if (need.length) return fail(res, 400, 'Required: first name, last name, National ID, mobile, gender');
  if (b.paidNow && s.role === 'volunteer' && !deskPayOk(s)) return fail(res, 403, 'This desk does not accept payments right now. Register without payment.');
  if (b.paidNow && !PM.includes(b.pay)) return fail(res, 400, 'Choose the payment method: Cash, Benefit Pay or Paid early');
  const sa = ageAsOf(b.dob); if (sa == null) return fail(res, 400, 'Date of birth is required to set the age group');
  if (!groupOf(sa)) return fail(res, 400, `Age ${sa} (as on 10 Dec 2026) is outside age groups 1 to 5 (3 to 17 years). Registration not allowed.`);
  const h = hashId(b.nid);
  if (!b.force && db.prepare('select 1 from regs where nid_hash=?').get(h)) return fail(res, 409, 'A registration with this National ID already exists', { duplicate: true });
  const n = (db.prepare('select max(id) m from regs').get().m || 0) + 1, regid = 'SPOT-' + String(n).padStart(4, '0');
  upsertRow({ ...b, age: '', ageyrs: '', regid, status: 'Spot registration', paystatus: 'Unpaid' }, 'spot');
  const r = db.prepare('select id from regs where k=?').get(regid);
  if (b.paidNow) { db.prepare("update regs set paystatus='Paid',pay_desk=?,pay_by=?,pay_at=?,pay_method=? where id=?").run(s.desk, s.name, nowIso(), b.pay, r.id); if (mail && b.sendEmail !== false) mail.enqueue(r.id); }
  audit(s.username, 'spot_registration', regid + ' @' + s.desk);
  ok(res, { result: shape(db.prepare(SEL + ' where r.id=?').get(r.id), allowedGroups(s)) });
};
const isStaff = s => s.role === 'admin' || s.role === 'manager';
const staffOnly = fn => (q, res, b, s, req) => isStaff(s) ? fn(q, res, b, s, req) : fail(res, 403, 'Admin or manager only');
const adminOnly = fn => (q, res, b, s, req) => s.role === 'admin' ? fn(q, res, b, s, req) : fail(res, 403, 'Admin only');
H['POST /api/checkin/undo'] = adminOnly((q, res, b, s) => {
  const r = db.prepare('select * from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
  const a = db.prepare('select * from attendance where reg_id=?').get(r.id); if (!a) return fail(res, 409, 'This participant is not checked in.');
  db.exec('begin');
  try { db.prepare('delete from attendance where reg_id=?').run(r.id); db.prepare('update fcodes set reg_id=null,linked_at=null,linked_by=null,linked_desk=null where reg_id=? and voided=0').run(r.id); db.exec('commit'); }
  catch (e) { try { db.exec('rollback'); } catch (x) { /* closed */ } throw e; }
  audit(s.username, 'checkin_reversed', (r.regid || r.k) + ' G' + a.grp + ' seat ' + seatTxt(a.seat) + ' by ' + a.vol + ' @' + a.desk + '; reason: ' + String(b.reason || '').slice(0, 120));
  ok(res, {});
});
H['POST /api/import'] = adminOnly((q, res, b, s) => {
  let i = 0, u = 0, sk = 0; db.exec('begin');
  try { for (const f of (b.rows || [])) { const x = upsertRow(f, 'import'); x === 'i' ? i++ : x === 'u' ? u++ : sk++; } db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
  audit(s.username, 'import', `${i} new, ${u} updated, ${sk} skipped`); ok(res, { inserted: i, updated: u, skipped: sk });
});
H['GET /api/stats'] = staffOnly((q, res) => {
  const one = sql => db.prepare(sql).get(), all = sql => db.prepare(sql).all();
  const rows = all(SEL), appr = rows.filter(approved), ci = rows.filter(r => r.a_at);
  const byAge = {}; rows.forEach(r => { const k = r.age || 'Unknown'; (byAge[k] = byAge[k] || { total: 0, in: 0, paid: 0 }).total++; if (r.a_at) byAge[k].in++; if (isPaid(r.paystatus)) byAge[k].paid++; });
  const byDesk = {}; ci.forEach(r => byDesk[r.a_desk] = (byDesk[r.a_desk] || 0) + 1);
  const payMethod = {}; rows.filter(r => isPaid(r.paystatus) && r.pay_method).forEach(r => payMethod[r.pay_method] = (payMethod[r.pay_method] || 0) + 1);
  const payDesk = {}; rows.filter(r => r.pay_desk).forEach(r => payDesk[r.pay_desk] = (payDesk[r.pay_desk] || 0) + 1);
  ok(res, { total: rows.length, approved: appr.length, checkedIn: ci.length, paid: rows.filter(r => isPaid(r.paystatus)).length, spot: rows.filter(r => r.source === 'spot').length, byAge, byDesk, payDesk, payMethod, seats: Object.fromEntries(db.prepare('select grp,last from seat_counters').all().map(x => [x.grp, x.last])),
    latestReg: rows.slice().sort((a, b) => b.id - a.id).slice(0, 15).map(r => ({ name: fullName(r), regid: r.regid, age: r.age, source: r.source, paid: isPaid(r.paystatus), at: r.created })),
    latest: ci.sort((a, b) => b.a_at.localeCompare(a.a_at)).slice(0, 15).map(r => ({ name: fullName(r), at: r.a_at, desk: r.a_desk, vol: r.a_vol })) });
});
const HEAD = ['First name', 'Last name', 'Registration ID', 'National ID', 'Excel status', 'Date of birth', 'Age', 'Age group', 'Seat number', 'Gender', 'School', 'WhatsApp', 'Mobile', 'Parent', 'Country', 'Payment method', 'Payment status', 'Payment accepted at desk', 'Payment accepted by', 'Payment time', 'Paid via', 'Attendance', 'Checked in at', 'Check-in desk', 'Check-in volunteer', 'Source'];
H['GET /api/export'] = staffOnly((q, res) => {
  const kind = q.get('kind') || 'all'; let rows = db.prepare(SEL).all();
  const cnt = {}; rows.forEach(r => r.nid_hash && (cnt[r.nid_hash] = (cnt[r.nid_hash] || 0) + 1));
  const gm = kind.match(/^grp_(in|out)_([1-5])$/);
  const f = gm ? (r => groupKey(r) === gm[2] && (gm[1] === 'in' ? !!r.a_at : !r.a_at)) : { checked_in: r => r.a_at, by_desk: r => r.a_at, by_group: r => r.a_at, pending: r => isPaid(r.paystatus) && !r.a_at, not_approved: r => !approved(r), missing_id: r => !r.nid_hash, duplicates: r => r.nid_hash && cnt[r.nid_hash] > 1, payments: r => isPaid(r.paystatus), unpaid: r => !isPaid(r.paystatus), spot: r => r.source === 'spot' }[kind];
  if (f) rows = rows.filter(f);
  if (kind === 'by_desk') rows.sort((a, b) => (a.a_desk || '').localeCompare(b.a_desk || '') || (a.a_at || '').localeCompare(b.a_at || ''));
  if (kind === 'by_group') rows.sort((a, b) => (a.a_grp || '').localeCompare(b.a_grp || '') || (a.a_seat || 0) - (b.a_seat || 0));
  if (kind === 'payments') rows.sort((a, b) => (a.pay_desk || '').localeCompare(b.pay_desk || '') || (a.pay_at || '').localeCompare(b.pay_at || ''));
  ok(res, { head: HEAD, rows: rows.map(r => [r.first || r.name, r.last, r.regid, r.nid_last4 ? '*****' + r.nid_last4 : '', r.status || '', r.dob, ageOf(r), r.age, seatTxt(r.a_seat), r.gender, r.school, r.whatsapp, r.mobile, r.parent, r.country, r.pay, isPaid(r.paystatus) ? 'Paid' : 'Unpaid', r.pay_desk || '', r.pay_by || '', r.pay_at || '', r.pay_method || '', r.a_at ? 'Checked in' : 'Pending', r.a_at || '', r.a_desk || '', r.a_vol || '', r.source]) });
});
H['GET /api/users'] = staffOnly((q, res) => ok(res, db.prepare('select u.id,u.username,u.name,u.role,u.active,u.desk_id,d.name desk from users u left join desks d on d.id=u.desk_id order by u.username').all()));
H['POST /api/users'] = staffOnly((q, res, b, s) => {
  const un = String(b.username || '').trim().toLowerCase(), role = b.role === 'admin' ? 'admin' : b.role === 'manager' ? 'manager' : 'volunteer';
  if (s.role === 'manager' && role !== 'volunteer') return fail(res, 403, 'Managers can only manage volunteer accounts');
  if (!/^[a-z0-9._-]{3,30}$/.test(un)) return fail(res, 400, 'Username: 3-30 letters, digits, . _ -');
  if (b.password && String(b.password).length < 8) return fail(res, 400, 'Password must be at least 8 characters');
  const u = db.prepare('select * from users where username=?').get(un);
  if (u && s.role === 'manager' && u.role !== 'volunteer') return fail(res, 403, 'Managers can only manage volunteer accounts');
  if (!u) { if (!b.password) return fail(res, 400, 'Password required for a new user'); addUser(un, b.name || un, role, String(b.password)); if (role === 'volunteer' && b.desk_id && db.prepare('select 1 from desks where id=?').get(+b.desk_id)) db.prepare('update users set desk_id=? where username=?').run(+b.desk_id, un); audit(s.username, 'user_create', un); return ok(res, {}); }
  if (u.id === s.id && (b.active === false || role !== 'admin')) return fail(res, 400, 'You cannot disable or demote yourself');
  db.prepare('update users set name=?,role=?,active=? where id=?').run(b.name || u.name, role, b.active === false ? 0 : 1, u.id);
  if (b.password) { const salt = crypto.randomBytes(16).toString('hex'); db.prepare('update users set salt=?,hash=? where id=?').run(salt, pwHash(String(b.password), salt), u.id); }
  if (role !== 'volunteer') db.prepare('update users set desk_id=null where id=?').run(u.id);
  else if (b.desk_id && db.prepare('select 1 from desks where id=?').get(+b.desk_id)) db.prepare('update users set desk_id=? where id=?').run(+b.desk_id, u.id);
  if (b.active === false) db.prepare('delete from sessions where user_id=?').run(u.id);
  audit(s.username, 'user_update', un); ok(res, {});
});
H['GET /api/desk-admin'] = staffOnly((q, res) => {
  const desks = db.prepare('select id,name,pay_on from desks order by name').all().map(d => ({ id: d.id, name: d.name, pay: d.pay_on !== 0, groups: db.prepare('select grp from desk_groups where desk_id=? order by grp').all(d.id).map(x => x.grp) }));
  ok(res, { desks, users: db.prepare('select id,username,name,role,active,desk_id from users order by username').all() });
});
const deskName = v => String(v || '').trim().slice(0, 40);
H['POST /api/desks'] = staffOnly((q, res, b, s) => {
  const n = deskName(b.name); if (!n) return fail(res, 400, 'Desk name required');
  if (db.prepare('select 1 from desks where lower(name)=lower(?)').get(n)) return fail(res, 409, 'A desk with this name already exists');
  db.prepare('insert into desks(name) values(?)').run(n); audit(s.username, 'desk_add', n); ok(res, {});
});
H['POST /api/desk-pay'] = staffOnly((q, res, b, s) => {
  const d = db.prepare('select * from desks where id=?').get(+b.desk_id); if (!d) return fail(res, 404, 'Desk not found');
  db.prepare('update desks set pay_on=? where id=?').run(b.enabled ? 1 : 0, d.id); audit(s.username, b.enabled ? 'desk_pay_on' : 'desk_pay_off', d.name); ok(res, {});
});
H['POST /api/desks/rename'] = staffOnly((q, res, b, s) => {
  const n = deskName(b.name); if (!n) return fail(res, 400, 'Desk name required');
  if (db.prepare('select 1 from desks where lower(name)=lower(?) and id<>?').get(n, +b.id)) return fail(res, 409, 'A desk with this name already exists');
  db.prepare('update desks set name=? where id=?').run(n, +b.id); audit(s.username, 'desk_rename', n); ok(res, {});
});
H['POST /api/desks/delete'] = staffOnly((q, res, b, s) => {
  const d = db.prepare('select * from desks where id=?').get(+b.id); if (!d) return fail(res, 404, 'Desk not found');
  if (b.confirm !== true) return fail(res, 400, 'Confirmation required');
  db.exec('begin');
  try {
    const ids = db.prepare('select id from users where desk_id=?').all(d.id).map(x => x.id);
    for (const id of ids) db.prepare('delete from sessions where user_id=?').run(id);
    db.prepare('update users set desk_id=null where desk_id=?').run(d.id);
    db.prepare('delete from desk_groups where desk_id=?').run(d.id);
    db.prepare('delete from desks where id=?').run(d.id);   // check-in and payment history keep the desk name as text
    db.exec('commit');
  } catch (e) { db.exec('rollback'); throw e; }
  audit(s.username, 'desk_delete', d.name); ok(res, {});
});
H['POST /api/desk-groups'] = staffOnly((q, res, b, s) => {
  if (!ALLG.includes(String(b.group)) || !db.prepare('select 1 from desks where id=?').get(+b.desk_id)) return fail(res, 400, 'Bad desk or group');
  if (b.enabled) db.prepare('insert or ignore into desk_groups(desk_id,grp) values(?,?)').run(+b.desk_id, String(b.group));
  else db.prepare('delete from desk_groups where desk_id=? and grp=?').run(+b.desk_id, String(b.group));
  audit(s.username, 'desk_group', `desk ${b.desk_id} group ${b.group} ${b.enabled ? 'on' : 'off'}`); ok(res, {});
});
H['POST /api/users/desk'] = staffOnly((q, res, b, s) => {
  const u = db.prepare('select * from users where id=?').get(+b.id); if (!u || u.role !== 'volunteer') return fail(res, 400, 'Only volunteers have an assigned desk');
  if (b.desk_id && !db.prepare('select 1 from desks where id=?').get(+b.desk_id)) return fail(res, 400, 'Desk not found');
  db.prepare('update users set desk_id=? where id=?').run(b.desk_id ? +b.desk_id : null, u.id); audit(s.username, 'user_desk', u.username); ok(res, {});
});
H['GET /api/qr'] = (q, res, b, s) => {
  const r = db.prepare('select id,regid,nid_enc from regs where id=?').get(+q.get('id'));
  if (!r) return fail(res, 404, 'Not found');
  if (!isStaff(s) && !db.prepare('select 1 from attendance where reg_id=?').get(r.id)) return fail(res, 403, 'Only an admin or manager can print before check-in');
  let cpr = null; try { if (r.nid_enc) cpr = decId(r.nid_enc); } catch (e) { cpr = null; }
  audit(s.username, 'qr_print', r.regid || String(r.id)); ok(res, { cpr });
};
const GROUPS = ['1', '2', '3', '4', '5'];
H['GET /api/groups'] = (q, res, b, s) => ok(res, { allowed: allowedGroups(s), desk: s.desk, all: ALLG });
const EDIT = ['first', 'last', 'name', 'dob', 'gender', 'school', 'whatsapp', 'mobile', 'parent', 'country', 'pay', 'email'];
H['POST /api/reg/update'] = adminOnly((q, res, b, s) => {
  const r = db.prepare('select * from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
  const f = b.fields || {}, set = {}, changed = [];
  for (const k of EDIT) if (k in f) { const v = String(f[k] == null ? '' : f[k]).trim(); if (v !== String(r[k] || '')) { set[k] = v; changed.push(k); } }
  if ('whatsapp' in set) set.wa8 = digits(set.whatsapp).slice(-8);
  if ('mobile' in set) set.mobile8 = digits(set.mobile).slice(-8);
  if (f.age != null && String(f.age).trim() !== '') {
    const g = String(f.age).trim(); if (!/^[1-5]$/.test(g)) return fail(res, 400, 'Age group must be 1 to 5');
    if (g !== String(r.age)) {
      const a = db.prepare('select seat,grp from attendance where reg_id=?').get(r.id);
      if (a) return fail(res, 409, `Already checked in (Group ${a.grp}, seat ${seatTxt(a.seat)}). The age group of a checked-in participant cannot be changed.`);
      set.age = g; changed.push('age group');
    }
  }
  if (f.nid && String(f.nid).trim()) { const n = normId(f.nid); if (!n) return fail(res, 400, 'Invalid National ID'); if (hashId(n) !== r.nid_hash) { set.nid_hash = hashId(n); set.nid_last4 = n.slice(-4); set.nid_enc = encId(n); changed.push('national id'); } }
  const cols = Object.keys(set);
  if (cols.length) { db.prepare(`update regs set ${cols.map(c => c + '=?').join(',')} where id=?`).run(...cols.map(c => set[c]), r.id); audit(s.username, 'reg_edit', (r.regid || r.k) + ': ' + changed.join(', ')); }
  ok(res, { changed, result: shape(db.prepare(SEL + ' where r.id=?').get(r.id), ALLG) });
});
H['POST /api/reg/delete'] = adminOnly((q, res, b, s) => {
  const r = db.prepare('select * from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
  if (b.confirm !== true) return fail(res, 400, 'Confirmation required');
  const a = db.prepare('select seat,grp from attendance where reg_id=?').get(r.id);
  db.exec('begin');
  try { db.prepare('update fcodes set reg_id=null,linked_at=null,linked_by=null,linked_desk=null where reg_id=? and voided=0').run(r.id); db.prepare('delete from email_log where reg_id=?').run(r.id); db.prepare('delete from attendance where reg_id=?').run(r.id); db.prepare('delete from regs where id=?').run(r.id); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
  audit(s.username, 'reg_delete', (r.regid || r.k) + (a ? ` (was checked in: group ${a.grp}, seat ${seatTxt(a.seat)}; seat is not reused)` : '')); ok(res, {});
});
H['POST /api/clear'] = adminOnly((q, res, b, s) => {
  if (b.confirm !== 'CLEAR') return fail(res, 400, 'Type CLEAR to confirm');
  const all = b.scope === 'all'; db.exec('begin');
  try { db.exec('delete from attendance'); db.exec('delete from seat_counters'); db.exec('update fcodes set reg_id=null,linked_at=null,linked_by=null,linked_desk=null'); db.exec('update regs set prize=null'); if (all) { db.exec('delete from email_log'); db.exec('delete from regs'); } db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
  audit(s.username, all ? 'clear_all' : 'clear_checkins', ''); ok(res, {});
});
mail = stk = require('./extras')({ db, H, ok, fail, staffOnly, adminOnly, audit, decId, SEL, fullName, nowIso, seatTxt, shape, upsertRow, normId, hashId, DATA });
const PUBLIC = new Set(['GET /api/desks', 'POST /api/login']);

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), key = req.method + ' ' + url.pathname;
  res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (key === 'GET /' || key === 'GET /index.html') {
      const page = ['public/index.html', 'index.html', 'public.html', 'public/public.html'].map(f => path.join(__dirname, f)).find(f => fs.existsSync(f));
      if (!page) return fail(res, 500, 'Page file not found. Put index.html (or public.html) next to server.js');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(fs.readFileSync(page));
    }
    const h = H[key]; if (!h) return fail(res, 404, 'Not found');
    let body = {};
    if (req.method === 'POST') { if (!/application\/json/.test(req.headers['content-type'] || '')) return fail(res, 415, 'JSON only'); body = await readBody(req); }
    const s = PUBLIC.has(key) ? null : session(req);
    if (!PUBLIC.has(key) && !s) return fail(res, 401, 'Please log in');
    h(url.searchParams, res, body, s, req);
  } catch (e) { console.error(e); if (!res.headersSent) fail(res, 500, e.message || 'Server error'); }
}).listen(PORT, () => console.log(`BKS SmartCheck running on http://localhost:${PORT}  (data in ${DATA})`));
