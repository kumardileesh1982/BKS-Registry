'use strict';
// BKS SmartCheck extras: confirmation e-mail (Gmail), bulk slip PDF, false-number stickers, prize lookup, reports.
const crypto = require('crypto'), fs = require('fs'), path = require('path'), zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const PDFDocument = require('pdfkit');
const bwipjs = require('bwip-js');
const nodemailer = require('nodemailer');

module.exports = function (c) {
  const { db, H, ok, fail, staffOnly, adminOnly, audit, decId, SEL, fullName, nowIso, seatTxt, shape, upsertRow, normId, hashId, DATA } = c;
  const MM = 72 / 25.4, tx = v => String(v == null ? '' : v).replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');
  const GL = { 1: 'Group 1 (3-5 years)', 2: 'Group 2 (6-8 years)', 3: 'Group 3 (9-11 years)', 4: 'Group 4 (12-14 years)', 5: 'Group 5 (15-17 years)' };
  const png = o => bwipjs.toBuffer(o);

  // ---------------- editable settings (slip, sticker, e-mail text) ----------------
  db.exec('create table if not exists kv(k text primary key, v text)');
  const SLIP_FIELDS = [['group', 'Age group', r => 'Group ' + (r.a_grp || r.age || '')], ['age', 'Age', r => (r.ageyrs ? r.ageyrs + ' years' : '')], ['regid', 'Registration ID', r => r.regid],
    ['cpr', 'CPR', r => (r.nid_last4 ? '*****' + r.nid_last4 : '')], ['parent', 'Parent name', r => r.parent], ['mobile', 'Mobile', r => r.mobile], ['school', 'School', r => r.school], ['status', 'Status', () => 'CHECKED IN']];
  const DEF_BODY = "Dear Parent/Participant,\n\nYour registration for BKS ILLUSTRA Art Competition 2026 is confirmed and your payment has been received.\n\nParticipant: {name}\nRegistration ID: {regid}\nAge group: {group}\nPayment: Paid ({method})\n\nPlease bring the participant's CPR (or passport) and this registration ID to the registration desk on the day.\n\nRegards,\nArt Competition Committee\nBKS Chithrakala Club";
  const DEF = {
    slip: { title: 'BKS · Registration slip', footer: '© 2026 BKS IT. All rights reserved.', qr: true, pageW: 176, pageH: 250, scale: 1, sheetW: 210, sheetH: 297, perCols: 1, perRows: 1, outline: false, fields: { group: true, age: false, regid: true, cpr: true, parent: true, mobile: true, school: false, status: false } },
    sticker: { cols: 4, rows: 10, w: 52.5, h: 29.7, gx: 0, gy: 0, title: '', qr: true, barcode: true, text: true },
    switches: { payDesk: true, sticker: false },
    email: { subject: 'BKS ILLUSTRA 2026 - Registration confirmed ({regid})', body: DEF_BODY } };
  const getSet = g => {
    let v = {}; try { const row = db.prepare('select v from kv where k=?').get(g); if (row) v = JSON.parse(row.v); } catch (e) { v = {}; }
    const d = DEF[g]; return { ...d, ...v, ...(d.fields ? { fields: { ...d.fields, ...(v.fields || {}) } } : {}) };
  };
  const getSwitches = () => { if (db.prepare("select 1 from kv where k='switches'").get()) return getSet('switches'); return { ...DEF.switches, sticker: !!getSet('sticker').require }; }; // old 'require' setting counts as sticker on
  H['GET /api/settings'] = (q, res, b, s) => ok(res, { slip: getSet('slip'), sticker: getSet('sticker'), switches: getSwitches(), deskPay: (() => { const d = db.prepare('select pay_on from desks where name=?').get(s.desk); return !d || d.pay_on !== 0; })(), ...(s.role === 'admin' ? { email: getSet('email') } : {}) });
  H['POST /api/settings'] = adminOnly((q, res, b, s) => {
    const g = b.group; if (!DEF[g]) return fail(res, 400, 'Unknown settings group');
    if (b.reset) { db.prepare('delete from kv where k=?').run(g); audit(s.username, 'settings_reset', g); return ok(res, getSet(g)); }
    const v = b.value || {}, str = (x, n) => String(x == null ? '' : x).slice(0, n), bool = x => x === true || x === 'true', n = (x, lo, hi, d) => { const t = parseFloat(x); return isFinite(t) && t >= lo && t <= hi ? t : d; }, clean = {};
    if (g === 'slip') { clean.title = str(v.title, 80); clean.footer = str(v.footer, 120); clean.qr = bool(v.qr); clean.pageW = n(v.pageW, 60, 500, 176); clean.pageH = n(v.pageH, 80, 700, 250); clean.scale = n(v.scale, 0.5, 2, 1); clean.sheetW = n(v.sheetW, 100, 600, 210); clean.sheetH = n(v.sheetH, 100, 900, 297); clean.perCols = Math.round(n(v.perCols, 1, 6, 1)); clean.perRows = Math.round(n(v.perRows, 1, 8, 1)); clean.outline = bool(v.outline); clean.fields = {}; SLIP_FIELDS.forEach(f => { clean.fields[f[0]] = bool((v.fields || {})[f[0]]); }); }
    else if (g === 'sticker') {
      clean.cols = Math.round(n(v.cols, 1, 8, 4)); clean.rows = Math.round(n(v.rows, 1, 20, 10)); clean.w = n(v.w, 15, 210, 52.5); clean.h = n(v.h, 10, 297, 29.7);
      clean.gx = n(v.gx, 0, 30, 0); clean.gy = n(v.gy, 0, 30, 0); clean.title = str(v.title, 40); clean.qr = bool(v.qr); clean.barcode = bool(v.barcode); clean.text = bool(v.text);
      if (!clean.qr && !clean.barcode) return fail(res, 400, 'Keep at least the QR code or the barcode on the sticker');
      if (clean.cols * clean.w + (clean.cols - 1) * clean.gx > 210.5) return fail(res, 400, 'The labels are wider than an A4 sheet (210 mm). Reduce the columns or the label width.');
      if (clean.rows * clean.h + (clean.rows - 1) * clean.gy > 297.5) return fail(res, 400, 'The labels are taller than an A4 sheet (297 mm). Reduce the rows or the label height.');
    } else if (g === 'switches') { clean.payDesk = bool(v.payDesk); clean.sticker = bool(v.sticker);
    } else { clean.subject = str(v.subject, 200).trim(); clean.body = str(v.body, 5000); if (!clean.subject || !clean.body.trim()) return fail(res, 400, 'Subject and message cannot be empty'); }
    db.prepare('insert into kv(k,v) values(?,?) on conflict(k) do update set v=excluded.v').run(g, JSON.stringify(clean)); audit(s.username, 'settings_save', g); ok(res, getSet(g));
  });

  // ---------------- confirmation e-mail (Gmail + App Password) ----------------
  const GU = process.env.GMAIL_USER || '', GP = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '');
  const FROM = `"${process.env.MAIL_FROM_NAME || 'BKS Chithrakala Club'}" <${GU}>`, EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const mailer = GU && GP ? nodemailer.createTransport({ service: 'gmail', auth: { user: GU, pass: GP } }) : null;
  const setLog = (id, st, tries, err, to) => db.prepare('update email_log set status=?,tries=?,err=?,to_addr=coalesce(?,to_addr),at=? where reg_id=?').run(st, tries, err, to || null, nowIso(), id);
  function enqueue(id, force) {
    db.prepare(`insert into email_log(reg_id,status,tries,at) values(?,'pending',0,?) on conflict(reg_id) do update set status='pending',tries=0,err=null,at=excluded.at ${force ? '' : "where email_log.status<>'sent'"}`).run(id, nowIso());
  }
  function render(tpl, r) {
    const v = { name: fullName(r), regid: r.regid || '', group: GL[r.age] || (r.age ? 'Group ' + r.age : ''), method: r.pay_method || 'received', school: r.school || '', parent: r.parent || '', extra: process.env.MAIL_EXTRA || '' };
    return String(tpl).replace(/\{(\w+)\}/g, (m0, k) => (k in v ? v[k] : m0));
  }
  function mailBody(r) {
    const E = getSet('email'), text = render(E.body, r);
    return { subject: render(E.subject, r), text, html: '<div style="font-family:Arial,sans-serif;font-size:15px">' + text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') + '</div>' };
  }
  let sending = false;
  async function tick() {
    if (sending || !mailer) return; sending = true;
    try {
      const row = db.prepare("select e.tries et, r.* from email_log e join regs r on r.id=e.reg_id where e.status='pending' order by e.at limit 1").get();
      if (!row) return;
      const to = String(row.email || '').trim();
      if (!to) return setLog(row.id, 'failed', row.et, 'No email address');
      if (!EMAIL_RE.test(to)) return setLog(row.id, 'failed', row.et, 'Invalid email address', to);
      try {
        await mailer.sendMail({ from: FROM, to, ...mailBody(row) });
        setLog(row.id, 'sent', row.et + 1, null, to); audit('system', 'email_sent', row.regid || String(row.id));
      } catch (e) { const t = row.et + 1; setLog(row.id, t >= 3 ? 'failed' : 'pending', t, String(e.message).slice(0, 200), to); }
    } catch (e) { console.error('mail tick', e.message); } finally { sending = false; }
  }
  setInterval(tick, 5000);
  const PAID_SQL = "lower(trim(coalesce(r.paystatus,''))) in ('paid','completed','success','successful','received')";
  H['GET /api/email/summary'] = staffOnly((q, res) => {
    const n = sql => db.prepare(sql).get().n, st = k => n(`select count(*) n from email_log where status='${k}'`);
    ok(res, { configured: !!mailer, from: GU, pending: st('pending'), sent: st('sent'), failed: st('failed'),
      waiting: n(`select count(*) n from regs r where ${PAID_SQL} and r.email like '%@%' and not exists(select 1 from email_log e where e.reg_id=r.id)`) });
  });
  H['POST /api/email/queue-all'] = staffOnly((q, res, b, s) => {
    const ids = db.prepare(`select r.id from regs r where ${PAID_SQL} and r.email like '%@%' and not exists(select 1 from email_log e where e.reg_id=r.id)`).all();
    db.exec('begin'); try { ids.forEach(x => enqueue(x.id, false)); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
    audit(s.username, 'email_queue_all', String(ids.length)); ok(res, { queued: ids.length });
  });
  H['POST /api/email/retry-failed'] = staffOnly((q, res, b, s) => {
    const r = db.prepare("update email_log set status='pending',tries=0,err=null,at=? where status='failed'").run(nowIso());
    audit(s.username, 'email_retry_failed', String(r.changes)); ok(res, { queued: r.changes });
  });
  H['POST /api/email/resend'] = staffOnly((q, res, b, s) => {
    const r = db.prepare('select * from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
    if (!/^(paid|completed|success|successful|received)$/i.test(String(r.paystatus || '').trim())) return fail(res, 400, 'Not paid yet');
    if (!EMAIL_RE.test(String(r.email || '').trim())) return fail(res, 400, 'This registration has no valid email address');
    enqueue(r.id, true); audit(s.username, 'email_resend', r.regid || String(r.id)); ok(res, {});
  });
  H['POST /api/email/test'] = adminOnly(async (q, res, b, s) => {
    if (!mailer) return fail(res, 400, 'Email is not set up. Add GMAIL_USER and GMAIL_APP_PASSWORD on the server.');
    const to = String(b.to || '').trim(); if (!EMAIL_RE.test(to)) return fail(res, 400, 'Enter a valid email address');
    try { await mailer.sendMail({ from: FROM, to, ...mailBody({ first: 'Sample', last: 'Participant', regid: 'R-0000', age: '3', pay_method: 'Cash', school: 'Sample School', parent: 'Sample Parent' }) }); ok(res, {}); }
    catch (e) { fail(res, 502, 'Could not send: ' + String(e.message).slice(0, 150)); }
  });

  // ---------------- false-number codes ----------------
  const AL = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 symbols: no O, 0, I, 1, L
  const chk = s => { let t = 0; for (let i = 0; i < s.length; i++) t += (AL.indexOf(s[i]) + 1) * (i + 3); return AL[t % 31]; };
  const newCode = () => { let s = ''; for (let i = 0; i < 15; i++) s += AL[crypto.randomInt(31)]; return s + chk(s); };
  const normCode = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const validCode = n => n.length === 16 && [...n].every(ch => AL.includes(ch)) && chk(n.slice(0, 15)) === n[15];
  const pretty = n => n.match(/.{4}/g).join('-');
  const lim = new Map(); // wrong-code limiter per login session
  const tooMany = s => { const f = lim.get(s.token); return f && Date.now() - f.t < 600e3 && f.n >= 15; };
  const miss = s => { let f = lim.get(s.token); if (!f || Date.now() - f.t >= 600e3) f = { n: 0, t: Date.now() }; f.n++; lim.set(s.token, f); };
  const cnt = sql => db.prepare(sql).get().n;

  H['GET /api/fcodes/summary'] = staffOnly((q, res) => ok(res, {
    total: cnt('select count(*) n from fcodes'), printed: cnt('select count(*) n from fcodes where printed_at is not null'),
    available: cnt('select count(*) n from fcodes where voided=0 and reg_id is null'), unprinted: cnt('select count(*) n from fcodes where voided=0 and reg_id is null and printed_at is null'),
    linked: cnt('select count(*) n from fcodes where voided=0 and reg_id is not null'), voided: cnt('select count(*) n from fcodes where voided=1') }));
  H['POST /api/fcodes/generate'] = adminOnly((q, res, b, s) => {
    const n = Math.min(5000, Math.max(0, Math.floor(+b.count || 0))); if (!n) return fail(res, 400, 'Enter how many codes to generate (1 to 5000)');
    const ins = db.prepare('insert or ignore into fcodes(code) values(?)'); let made = 0;
    db.exec('begin'); try { while (made < n) if (ins.run(newCode()).changes) made++; db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
    audit(s.username, 'fcodes_generate', String(made)); ok(res, { made });
  });
  // used by POST /api/checkin: validates the sticker first, links it inside the check-in transaction
  const prepareLink = (r, raw, s) => {
    if (!getSwitches().sticker) return {}; // sticker linking is turned off: ignore any code
    if (!String(raw || '').trim()) return { error: 'Scan or enter the drawing-sheet sticker to complete check-in.', status: 400 };
    if (tooMany(s)) return { error: 'Too many wrong codes. Wait 10 minutes.', status: 429 };
    const n = normCode(raw); if (!validCode(n)) { miss(s); return { error: 'Sticker code not valid. Check it or scan again.', status: 400 }; }
    const row = db.prepare('select * from fcodes where code=?').get(n); if (!row) { miss(s); return { error: 'Sticker code not found. It was not generated by this system.', status: 404 }; }
    if (row.voided) return { error: 'This sticker was voided. Use another sticker.', status: 409 };
    if (row.reg_id) return { error: 'This sticker is already linked to another participant.', status: 409 };
    return { apply: () => { const u = db.prepare('update fcodes set reg_id=?,linked_at=?,linked_by=?,linked_desk=? where code=? and reg_id is null and voided=0').run(r.id, nowIso(), s.name, s.desk, n); if (u.changes === 1) audit(s.username, 'fcode_link', r.regid || String(r.id)); return u.changes === 1; } };
  };
  H['POST /api/fcode/link'] = (q, res, b, s) => {
    if (!getSwitches().sticker) return fail(res, 403, 'Sticker linking is turned off by the admin.');
    if (tooMany(s)) return fail(res, 429, 'Too many wrong codes. Wait 10 minutes.');
    const r = db.prepare('select id,regid from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Participant not found');
    if (!db.prepare('select 1 from attendance where reg_id=?').get(r.id)) return fail(res, 403, 'Check the participant in first');
    const n = normCode(b.code); if (!validCode(n)) { miss(s); return fail(res, 400, 'Code not valid. Check the characters or scan again.'); }
    const row = db.prepare('select * from fcodes where code=?').get(n); if (!row) { miss(s); return fail(res, 404, 'Code not found. It was not generated by this system.'); }
    if (row.voided) return fail(res, 409, 'This code was voided. Use another sticker.');
    if (row.reg_id === r.id) return fail(res, 409, 'This sticker is already linked to this participant.');
    if (row.reg_id) return fail(res, 409, 'This sticker is already linked to another participant.');
    if (db.prepare('select 1 from fcodes where reg_id=? and voided=0').get(r.id)) return fail(res, 409, 'This participant already has a sticker. An admin or manager must void it first.');
    const u = db.prepare('update fcodes set reg_id=?,linked_at=?,linked_by=?,linked_desk=? where code=? and reg_id is null and voided=0').run(r.id, nowIso(), s.name, s.desk, n);
    if (u.changes !== 1) return fail(res, 409, 'Could not link. Try again.');
    audit(s.username, 'fcode_link', r.regid || String(r.id)); ok(res, {});
  };
  H['POST /api/fcode/void'] = staffOnly((q, res, b, s) => {
    if (!getSwitches().sticker) return fail(res, 403, 'Sticker linking is turned off by the admin.');
    const r = db.prepare('select id,regid from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Participant not found');
    const u = db.prepare('update fcodes set voided=1 where reg_id=? and voided=0').run(r.id); if (!u.changes) return fail(res, 404, 'No active sticker for this participant');
    audit(s.username, 'fcode_void', r.regid || String(r.id)); ok(res, {});
  });
  H['GET /api/fcode/lookup'] = staffOnly((q, res, b, s) => {
    if (tooMany(s)) return fail(res, 429, 'Too many wrong codes. Wait 10 minutes.');
    const n = normCode(q.get('code')); if (!validCode(n)) { miss(s); return fail(res, 400, 'Code not valid. Check the characters and try again.'); }
    const row = db.prepare('select * from fcodes where code=?').get(n); if (!row) { miss(s); return fail(res, 404, 'Code not found.'); }
    if (row.voided) return fail(res, 409, 'This code was voided (replaced by another sticker).');
    if (!row.reg_id) return fail(res, 409, 'Code is valid but not linked to any participant.');
    const r = db.prepare(SEL + ' where r.id=?').get(row.reg_id); if (!r) return fail(res, 409, 'The linked participant no longer exists.');
    audit(s.username, 'fcode_lookup', r.regid || String(r.id)); ok(res, { result: shape(r), prize: r.prize || '' });
  });
  H['POST /api/prize'] = staffOnly((q, res, b, s) => {
    const P = ['', '1st', '2nd', '3rd', 'Consolation', 'Special'], p = String(b.prize || ''); if (!P.includes(p)) return fail(res, 400, 'Bad prize');
    const r = db.prepare('select id,regid from regs where id=?').get(+b.id); if (!r) return fail(res, 404, 'Not found');
    db.prepare('update regs set prize=? where id=?').run(p || null, r.id); audit(s.username, 'prize', (r.regid || r.id) + ' ' + (p || 'cleared')); ok(res, {});
  });

  // ---------------- reports (same shape as /api/export) ----------------
  H['GET /api/export2'] = staffOnly((q, res) => {
    const k = q.get('kind'), st = f => (f.voided ? 'Void' : f.reg_id ? 'Assigned' : 'Unassigned');
    const F = 'select f.*, r.regid, r.first, r.last, r.name, r.age, a.seat from fcodes f left join regs r on r.id=f.reg_id left join attendance a on a.reg_id=r.id ';
    if (k === 'x_fcodes') return ok(res, { head: ['False number', 'Status', 'Registration ID', 'Participant', 'Age group', 'Seat', 'Linked at', 'Linked at desk', 'Linked by', 'Label printed'],
      rows: db.prepare(F + 'order by f.rowid').all().map(f => [pretty(f.code), st(f), f.regid || '', f.reg_id ? fullName(f) : '', f.age || '', seatTxt(f.seat), f.linked_at || '', f.linked_desk || '', f.linked_by || '', f.printed_at ? 'Yes' : 'No']) });
    if (k === 'x_fcodes_judges') return ok(res, { head: ['False number', 'Age group', 'Status'],
      rows: db.prepare(F + 'where f.voided=0 and f.reg_id is not null order by r.age, f.code').all().map(f => [pretty(f.code), f.age || '', 'Assigned']) });
    if (k === 'x_no_sticker') return ok(res, { head: ['Registration ID', 'Participant', 'Age group', 'Seat', 'Checked in at', 'Desk'],
      rows: db.prepare(SEL + ' where a.at is not null and not exists(select 1 from fcodes f where f.reg_id=r.id and f.voided=0) order by r.age, a.seat').all().map(r => [r.regid, fullName(r), r.age, seatTxt(r.a_seat), r.a_at, r.a_desk]) });
    if (k === 'x_prizes') return ok(res, { head: ['Prize', 'Age group', 'Seat', 'Participant', 'Registration ID', 'School'],
      rows: db.prepare(SEL + " where r.prize is not null and r.prize<>'' order by r.age, r.prize").all().map(r => [r.prize, r.age, seatTxt(r.a_seat), fullName(r), r.regid, r.school]) });
    if (k === 'x_email_failed') return ok(res, { head: ['Registration ID', 'Participant', 'Email', 'Status', 'Attempts', 'Error'],
      rows: db.prepare("select e.status es, e.tries et, e.err ee, r.* from email_log e join regs r on r.id=e.reg_id where e.status<>'sent' order by e.status, r.regid").all().map(r => [r.regid, fullName(r), r.email || '', r.es === 'pending' ? 'pending' : 'failed', r.et, r.ee || '']) });
    fail(res, 400, 'Unknown report');
  });


  // ---------------- Jotform sync (read-only API key) ----------------
  const JF_KEY = process.env.JOTFORM_API_KEY || '', JF_FORM = process.env.JOTFORM_FORM_ID || '263241397006454';
  const JF_URL = (process.env.JOTFORM_API_URL || 'https://api.jotform.com').replace(/\/$/, ''), JF_MIN = Number(process.env.JOTFORM_SYNC_MINUTES == null ? 5 : process.env.JOTFORM_SYNC_MINUTES);
  const JF_RULES = [['email', /e-?mail/i], ['status', /approv|^\s*(registration\s*|application\s*)?status\s*$/i], ['nid', /national\s*id|cpr/i], ['country', /^\s*country of residence\s*$/i], ['regid', /registration\s*id/i], ['parent', /parent/i],
    ['dob', /date of birth|dob|birth/i], ['age', /age\s*group/i], ['ageyrs', /^\s*age\s*(\(.*\))?\s*$/i], ['gender', /gender|^\s*sex/i], ['school', /school/i], ['whatsapp', /whats\s*app/i], ['paystatus', /payment\s*status|^\s*paid\s*$/i],
    ['pay', /payment/i], ['mobile', /^\s*(mob|mobile|phone)/i], ['first', /^\s*first\s*name/i], ['last', /^\s*last\s*name/i], ['name', /^\s*(full\s*)?name\s*$/i]];
  const JF_SKIP = /fileupload|control_head|control_text$|control_image|control_button|control_pagebreak|control_collapse|control_divider|control_captcha/i, JF_IGNORE = new Set(['status', 'paystatus', 'regid']);
  const jfVal = a => {
    if (a == null) return ''; if (typeof a === 'string') return a.trim(); if (typeof a === 'number') return String(a); if (Array.isArray(a)) return a.map(jfVal).filter(Boolean).join(', ');
    if (typeof a === 'object') { if (a.year && a.month && a.day) return `${a.year}-${String(a.month).padStart(2, '0')}-${String(a.day).padStart(2, '0')}`; return Object.values(a).map(jfVal).filter(Boolean).join(' ').trim(); }
    return '';
  };
  function jfMap(sub) {
    const f = { regid: String(sub.id) }, fields = [];
    for (const ans of Object.values(sub.answers || {})) {
      const type = String(ans.type || ''), label = String(ans.text || ans.name || '').trim(); if (!label || JF_SKIP.test(type)) continue;
      const a = ans.answer; let field = null, v = '';
      if (/fullname/i.test(type) || (a && typeof a === 'object' && !Array.isArray(a) && ('first' in a || 'last' in a))) { v = jfVal(a); if (a && typeof a === 'object') { if (a.first) f.first = String(a.first).trim(); if (a.last) f.last = String(a.last).trim(); } field = 'first + last'; }
      else { v = jfVal(ans.prettyFormat && /datetime|date/i.test(type) && !(a && a.year) ? ans.prettyFormat : a); const rule = JF_RULES.find(x => x[1].test(label)); field = rule ? rule[0] : null; if (field && !JF_IGNORE.has(field) && v !== '' && f[field] == null) f[field] = v; }
      fields.push({ label, type: type.replace('control_', ''), field: field ? (JF_IGNORE.has(field) ? field + ' (not used)' : field) : 'not used', filled: v !== '' });
    }
    return { f, fields };
  }
  const jfGet = async (qs) => {
    const r = await fetch(`${JF_URL}/form/${JF_FORM}/submissions?${qs}`, { headers: { APIKEY: JF_KEY }, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({})); if (!r.ok || (j.responseCode && j.responseCode >= 400)) throw new Error(`Jotform said: ${j.message || r.statusText} (${j.responseCode || r.status})`); return j.content || [];
  };
  const jfSave = o => db.prepare('insert into kv(k,v) values(?,?) on conflict(k) do update set v=excluded.v').run('jf_status', JSON.stringify(o));
  let jfBusy = false;
  async function syncJotform() {
    if (!JF_KEY) throw new Error('Jotform is not set up. Add JOTFORM_API_KEY on the server.'); if (jfBusy) throw new Error('A sync is already running.');
    jfBusy = true; const t0 = nowIso();
    try {
      const subs = []; for (let off = 0; ; off += 1000) { const c = await jfGet(`limit=1000&offset=${off}&orderby=created_at`); subs.push(...c); if (c.length < 1000) break; }
      let ins = 0, upd = 0, same = 0, skip = 0;
      db.exec('begin');
      try {
        for (const sub of subs) {
          if (sub.status === 'DELETED') continue;
          const { f } = jfMap(sub), stamp = String(sub.updated_at || sub.created_at || ''), nid = normId(f.nid || ''), h = nid ? hashId(nid) : null;
          const ex = db.prepare('select id,regid,jf_updated from regs where regid=?').get(f.regid) || (h ? db.prepare('select id,regid,jf_updated from regs where nid_hash=?').get(h) : null);
          if (ex) { if (ex.jf_updated && ex.jf_updated === stamp) { same++; continue; } f.regid = ex.regid || ''; }
          const x = upsertRow(f, 'jotform'); if (!x) { skip++; continue; }
          const k = String(f.regid || '').trim() || h; db.prepare('update regs set jf_updated=? where k=?').run(stamp, k); x === 'i' ? ins++ : upd++;
        }
        db.exec('commit');
      } catch (e) { try { db.exec('rollback'); } catch (x) { /* closed */ } throw e; }
      const st = { at: t0, ok: true, total: subs.length, inserted: ins, updated: upd, unchanged: same, skipped: skip }; jfSave(st); audit('system', 'jotform_sync', `${ins} new, ${upd} updated`); return st;
    } catch (e) { jfSave({ at: t0, ok: false, error: String(e.message).slice(0, 200) }); throw e; } finally { jfBusy = false; }
  }
  H['GET /api/jotform/status'] = staffOnly((q, res) => { let st = null; try { const r = db.prepare("select v from kv where k='jf_status'").get(); if (r) st = JSON.parse(r.v); } catch (e) { st = null; } ok(res, { configured: !!JF_KEY, form: JF_FORM, minutes: JF_MIN, status: st }); });
  H['POST /api/jotform/sync'] = staffOnly(async (q, res, b, s) => { try { const st = await syncJotform(); audit(s.username, 'jotform_sync_manual', String(st.inserted)); ok(res, st); } catch (e) { fail(res, 502, e.message); } });
  H['GET /api/jotform/fields'] = adminOnly(async (q, res) => {
    if (!JF_KEY) return fail(res, 400, 'Jotform is not set up. Add JOTFORM_API_KEY on the server.');
    try { const c = await jfGet('limit=1&orderby=created_at'); if (!c.length) return fail(res, 404, 'The form has no submissions yet.'); ok(res, { fields: jfMap(c[0]).fields }); } catch (e) { fail(res, 502, e.message); }
  });
  if (JF_KEY && JF_MIN > 0) { setInterval(() => syncJotform().catch(e => console.error('jotform sync:', e.message)), JF_MIN * 60e3); setTimeout(() => syncJotform().catch(e => console.error('jotform sync:', e.message)), 20000); }

  // ---------------- PDFs ----------------
  const sendPdf = (res, name) => { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name}"`, 'Cache-Control': 'no-store' }); };
  H['GET /api/fcodes/sheet.pdf'] = staffOnly(async (q, res, b, s) => {
    try {
      const S = getSet('sticker'), { cols, rows, w, h, gx, gy } = S, guides = q.get('guides') === '1';
      const mx = Math.max(0, (210 - (cols * w + (cols - 1) * gx)) / 2), my = Math.max(0, (297 - (rows * h + (rows - 1) * gy)) / 2);
      const which = q.get('which') === 'all' ? 'all' : 'new';
      const list = db.prepare('select code from fcodes where voided=0 and reg_id is null' + (which === 'new' ? ' and printed_at is null' : '') + ' order by rowid').all().map(x => x.code);
      if (!list.length) return fail(res, 404, 'No codes to print. Generate codes first.');
      sendPdf(res, 'stickers.pdf'); const doc = new PDFDocument({ autoFirstPage: false, margin: 0 }); doc.pipe(res);
      const per = cols * rows, pad = 1.8 * MM, bh = S.barcode ? Math.min(7, h * 0.25) * MM : 0, gap = bh ? 1 * MM : 0, hasTxt = !!(S.text || S.title);
      const areaH = h * MM - 2 * pad - bh - gap, qr = S.qr ? Math.max(8 * MM, Math.min(areaH, w * MM * (hasTxt ? 0.4 : 0.9))) : 0;
      for (let i = 0; i < list.length; i++) {
        if (i % per === 0) doc.addPage({ size: 'A4', margin: 0 });
        const p = i % per, x = (mx + (p % cols) * (w + gx)) * MM, y = (my + Math.floor(p / cols) * (h + gy)) * MM, code = list[i], t = pretty(code);
        if (guides) doc.save().lineWidth(0.3).strokeColor('#bbbbbb').rect(x, y, w * MM, h * MM).stroke().restore();
        if (S.qr) doc.image(await png({ bcid: 'qrcode', text: code, scale: 10, eclevel: 'M' }), x + pad, y + pad, { width: qr, height: qr });
        if (hasTxt) {
          const tx0 = x + pad + (qr ? qr + 2 * MM : 0), avail = x + w * MM - pad - tx0, blockH = (S.title ? 10 : 0) + (S.text ? 22 : 0); let ty = y + pad + ((S.qr ? qr : areaH) - blockH) / 2;
          if (S.title) { doc.font('Helvetica-Bold').fontSize(6.5).fillColor('#000').text(tx(S.title), tx0, ty, { width: avail, lineBreak: false }); ty += 10; }
          if (S.text) { doc.font('Courier-Bold').fontSize(9).fillColor('#000'); doc.text(t.slice(0, 9), tx0, ty, { lineBreak: false }); doc.text(t.slice(10), tx0, ty + 11, { lineBreak: false }); }
        }
        if (S.barcode) { const bw = Math.max(10 * MM, (w - 2 * 1.8 - 5) * MM); doc.image(await png({ bcid: 'code128', text: code, scale: 4, height: 12, includetext: false }), x + (w * MM - bw) / 2, y + h * MM - pad - bh, { width: bw, height: bh }); }
      }
      if (which === 'new') { db.exec('begin'); const u = db.prepare('update fcodes set printed_at=? where code=?'), at = nowIso(); list.forEach(cd => u.run(at, cd)); db.exec('commit'); }
      audit(s.username, 'fcode_sheet', String(list.length)); doc.end();
    } catch (e) { console.error(e); if (!res.headersSent) fail(res, 500, e.message); else res.end(); }
  });
  H['GET /api/slips.pdf'] = staffOnly(async (q, res, b, s) => {
    try {
      const g = q.get('group') || 'all', S = getSet('slip'), outline = q.has('outline') ? q.get('outline') === '1' : !!S.outline;
      if (g !== 'all' && !/^[1-5]$/.test(g)) return fail(res, 400, 'Bad group');
      const rows = db.prepare(SEL + ' where a.at is not null' + (g === 'all' ? '' : ' and a.grp=?') + ' order by a.grp, a.seat').all(...(g === 'all' ? [] : [g]));
      if (!rows.length) return fail(res, 404, 'No checked-in participants for this selection.');
      const multi = S.perCols * S.perRows > 1, cols = multi ? S.perCols : 1, per = multi ? S.perCols * S.perRows : 1, size = multi ? [S.sheetW * MM, S.sheetH * MM] : [S.pageW * MM, S.pageH * MM];
      const mg = multi ? 8 * MM : 0, cw0 = (size[0] - 2 * mg) / cols, ch0 = (size[1] - 2 * mg) / (multi ? S.perRows : 1), sc = Math.min(cw0 / (176 * MM), ch0 / (250 * MM)) * S.scale;
      sendPdf(res, 'slips.pdf'); const doc = new PDFDocument({ autoFirstPage: false, margin: 0 }); doc.pipe(res);
      for (let i = 0; i < rows.length; i++) {
        if (i % per === 0) doc.addPage({ size, margin: 0 });
        const r = rows[i], p = i % per, ox = mg + (p % cols) * cw0, oy = mg + Math.floor(p / cols) * ch0, m = 36 * sc, cw = cw0 - 2 * m, x0 = ox + m; let y = oy + m;
        if (outline) doc.save().lineWidth(0.6).strokeColor('#000').dash(4, { space: 3 }).rect(ox + 2, oy + 2, cw0 - 4, ch0 - 4).stroke().undash().restore();
        doc.fillColor('#000').font('Helvetica-Bold').fontSize(16 * sc).text(tx(S.title), x0, y, { width: cw, align: 'center' }); y += 38 * sc;
        doc.fontSize(22 * sc).text(tx(fullName(r)), x0, y, { width: cw, align: 'center' }); y += 50 * sc;
        doc.fontSize(16 * sc).text('CHECKED IN', x0, y, { width: cw, align: 'center' }); y += 30 * sc;
        doc.fontSize(48 * sc).text('SEAT ' + seatTxt(r.a_seat), x0, y, { width: cw, align: 'center' }); y += 70 * sc;
        for (const f of SLIP_FIELDS.filter(f => S.fields[f[0]])) { doc.font('Helvetica').fontSize(12 * sc).fillColor('#555').text(f[1], x0, y, { width: cw * 0.35, lineBreak: false }); doc.font('Helvetica-Bold').fillColor('#000').text(tx(f[2](r)) || '-', x0 + cw * 0.38, y, { width: cw * 0.62, lineBreak: false }); y += 24 * sc; }
        let cpr = null; try { if (S.qr && r.nid_enc) cpr = decId(r.nid_enc); } catch (e) { cpr = null; }
        if (cpr) { const q2 = Math.max(30, Math.min(120 * sc, oy + ch0 - 40 * sc - (y + 14 * sc))); doc.image(await png({ bcid: 'qrcode', text: String(cpr), scale: 8, eclevel: 'M' }), ox + (cw0 - q2) / 2, y + 14 * sc, { width: q2, height: q2 }); }
        doc.font('Helvetica').fontSize(8 * sc).fillColor('#777').text(tx(S.footer), x0, oy + ch0 - 28 * sc, { width: cw, align: 'center', lineBreak: false });
      }
      audit(s.username, 'slips_pdf', `${rows.length} slips, group ${g}, ${per} per page`); doc.end();
    } catch (e) { console.error(e); if (!res.headersSent) fail(res, 500, e.message); else res.end(); }
  });
  // ---------------- backup to PC (password-protected file) and restore ----------------
  const MAGIC = Buffer.from('BKSBAK1\n');
  H['GET /api/backup/status'] = adminOnly((q, res) => { let last = null; try { const r = db.prepare("select v from kv where k='last_backup'").get(); if (r) last = JSON.parse(r.v); } catch (e) { last = null; } ok(res, { last }); });
  H['POST /api/backup'] = adminOnly((q, res, b, s) => {
    const pw = String(b.password || ''); if (pw.length < 8) return fail(res, 400, 'Choose a backup password of at least 8 characters.');
    const tmp = path.join(DATA, 'backup-' + crypto.randomBytes(4).toString('hex') + '.tmp');
    try {
      db.exec(`vacuum into '${tmp.replace(/'/g, "''")}'`);
      const plain = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, at: nowIso(), db: fs.readFileSync(tmp).toString('base64'), key: fs.readFileSync(path.join(DATA, 'secret.key'), 'utf8').trim() })));
      const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), ci = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(pw, salt, 32), iv), enc = Buffer.concat([ci.update(plain), ci.final()]), out = Buffer.concat([MAGIC, salt, iv, ci.getAuthTag(), enc]);
      const stamp = nowIso().replace(/[-:T]/g, '').slice(0, 12);
      db.prepare('insert into kv(k,v) values(?,?) on conflict(k) do update set v=excluded.v').run('last_backup', JSON.stringify({ at: nowIso(), by: s.name, size: out.length })); audit(s.username, 'backup', String(out.length));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="bks-backup-${stamp}.bksbak"`, 'Cache-Control': 'no-store' }); res.end(out);
    } catch (e) { console.error(e); fail(res, 500, 'Backup failed: ' + e.message); } finally { try { fs.unlinkSync(tmp); } catch (e) { /* none */ } }
  });
  H['POST /api/restore'] = adminOnly((q, res, b, s) => {
    try {
      const buf = Buffer.from(String(b.data || ''), 'base64'); if (buf.length < 60 || !buf.subarray(0, 8).equals(MAGIC)) return fail(res, 400, 'This is not a BKS backup file.');
      let obj; try { const d = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(String(b.password || ''), buf.subarray(8, 24), 32), buf.subarray(24, 36)); d.setAuthTag(buf.subarray(36, 52)); obj = JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(52)), d.final()])).toString()); }
      catch (e) { return fail(res, 400, 'Wrong password, or the backup file is damaged.'); }
      const dbBuf = Buffer.from(String(obj.db || ''), 'base64'); if (dbBuf.subarray(0, 15).toString() !== 'SQLite format 3' || String(obj.key || '').length < 32) return fail(res, 400, 'The backup does not contain valid data.');
      const dir = path.join(DATA, 'restore-pending'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'bks.db'), dbBuf); fs.writeFileSync(path.join(dir, 'secret.key'), String(obj.key), { mode: 0o600 });
      const t = new DatabaseSync(path.join(dir, 'bks.db'));
      try { const ic = Object.values(t.prepare('pragma integrity_check').get())[0], names = t.prepare("select name from sqlite_master where type='table'").all().map(x => x.name); if (ic !== 'ok' || !names.includes('regs') || !names.includes('users')) throw new Error('bad'); }
      catch (e) { t.close(); fs.rmSync(dir, { recursive: true, force: true }); return fail(res, 400, 'The backup database is damaged or incomplete.'); }
      t.close(); audit(s.username, 'restore_scheduled', String(obj.at || '')); ok(res, { restarting: true, at: obj.at || '' });
      setTimeout(() => process.exit(0), 1500); // the host restarts the app, which swaps in the restored data first
    } catch (e) { console.error(e); fail(res, 500, e.message); }
  });
  return { enqueue, prepareLink, switches: getSwitches };
};
