#!/usr/bin/env node
/*
 * Bilingual (Arabic / English) appointment booking bot for Telegram.
 * Long polling. All state lives in Postgres (Neon); nothing is stored on disk.
 * Required env: TELEGRAM_BOT_TOKEN, DATABASE_URL. Optional: PORT (health check).
 */
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('TELEGRAM_BOT_TOKEN is missing'); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is missing'); process.exit(1); }

const API = `https://api.telegram.org/bot${TOKEN}`;

const crypto = require('crypto');
const WEBHOOK_PATH = '/telegram/' + crypto.createHash('sha256').update('path:' + TOKEN).digest('hex').slice(0, 24);
const WEBHOOK_SECRET = crypto.createHash('sha256').update('secret:' + TOKEN).digest('hex').slice(0, 40);
let lastUpdateAt = null;

if (process.env.SELFTEST) {
  const sends = [];
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (body && body.chat_id) { sends.push(body.text); return { json: async () => ({ ok: true }) }; }
    return { json: async () => ({ ok: true, result: { username: 'selftest' } }) };
  };
  global.__sends = sends;
}

function loadClinicName() {
  const raw = (process.env.CLINIC_NAME || '').trim();
  const parts = raw.split('|').map(v => v.trim()).filter(Boolean);
  if (!parts.length) return { ar: 'Clinic Booking Demo', en: 'Clinic Booking Demo' };
  return { ar: parts[0], en: parts[1] || parts[0] };
}
const CLINIC_NAME = loadClinicName();

const DEFAULT_DEPARTMENTS = [
  { ar: 'أسنان', en: 'Dentistry' },
  { ar: 'باطنة', en: 'Internal medicine' },
  { ar: 'رمد', en: 'Ophthalmology' },
  { ar: 'جلدية', en: 'Dermatology' },
  { ar: 'أنف وأذن', en: 'ENT' },
  { ar: 'أطفال', en: 'Pediatrics' },
  { ar: 'عظام', en: 'Orthopedics' },
];
function loadDepartments() {
  const raw = (process.env.DEPARTMENTS || '').trim();
  if (!raw) return DEFAULT_DEPARTMENTS;
  return raw.split(',').map(x => x.trim()).filter(Boolean).map(pair => {
    const [ar, en] = pair.split('|').map(v => (v || '').trim());
    return { ar: ar || en, en: en || ar };
  });
}
const DEPARTMENTS = loadDepartments();
const deptLabel = (lang, key) => {
  const d = DEPARTMENTS.find(x => x.en === key || x.ar === key);
  if (!d) return key;
  return lang === 'ar' ? d.ar : d.en;
};

const { Pool } = require('pg');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
  max: 5,
});

async function initDb() {
  await pool.query(`CREATE TABLE IF NOT EXISTS appointments (
    id serial primary key,
    ref text unique not null,
    chat_id bigint not null,
    name text,
    phone text,
    department text not null default '',
    day date not null,
    time text not null,
    status text not null default 'booked',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`);
  await pool.query(`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS department text not null default ''`);
  await pool.query(`DROP INDEX IF EXISTS appointments_slot_unique`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS appointments_slot_department_unique
    ON appointments (department, day, time) WHERE status = 'booked'`);
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS appointment_ref_seq START WITH 1001`);
  await pool.query(`CREATE TABLE IF NOT EXISTS activity (
    id serial primary key,
    ts timestamptz not null default now(),
    chat_id text,
    action text not null,
    details text
  )`);
}

const T = {
  en: {
    welcome: `Welcome to ${CLINIC_NAME.en}.\nI can book, reschedule or cancel an appointment for you.`,
    choose: 'What would you like to do?',
    book: 'Book an appointment', mine: 'My appointments', cancelAll: 'Back to the menu',
    pickDept: 'Which department do you want to book in?',
    askName: 'What is your full name?',
    askDate: 'Which day? Send it as DD/MM/YYYY (for example 05/01/2027).',
    askTime: 'Which time? Send it as HH:MM in 24-hour format (for example 14:30).',
    badDate: 'I did not get a date. Send it as DD/MM/YYYY (for example 05/01/2027), and it must be today or later. Or press “Back to the menu”.',
    badTime: 'I did not get a time. Send it as HH:MM between 09:00 and 21:00 (for example 14:30). Or press “Back to the menu”.',
    taken: 'That slot is already booked.',
    suggest: 'The nearest free times that day are:',
    orSend: 'Send one of them, or another time as HH:MM.',
    confirm: 'Please confirm your booking:',
    saved: 'Booked. Your reference is',
    none: 'You have no appointments yet.',
    list: 'Your appointments:',
    pick: 'Send the number of the appointment you want to change.',
    what: 'What do you want to do with it?',
    reschedule: 'Change the date and time', cancel: 'Cancel it',
    cancelled: 'Cancelled.',
    done: 'Done. The new time is',
    notFound: 'I could not find that appointment.',
    menu: 'Main menu — what would you like to do?', help: 'Commands: /start to begin, /my to see your appointments, /lang to switch language.',
  },
  ar: {
    welcome: `أهلاً بك في ${CLINIC_NAME.ar}.\nأقدر أحجزلك ميعاد، أو أغيّره، أو ألغيه.`,
    choose: 'تحب تعمل إيه؟',
    book: 'احجز ميعاد', mine: 'مواعيدي', cancelAll: 'رجوع للقائمة',
    pickDept: 'عايز تحجز في أنهي قسم؟',
    askName: 'اسمك بالكامل؟',
    askDate: 'أنهي يوم؟ ابعته بالشكل ده: يوم/شهر/سنة (مثال 05/01/2027).',
    askTime: 'أنهي ساعة؟ ابعتها بالشكل ده: ساعة:دقيقة بنظام ٢٤ ساعة (مثال 14:30).',
    badDate: 'مش فاهم — ابعت التاريخ بالشكل ده: 05/01/2027، ويكون النهاردة أو بعد كده. أو دوس «رجوع للقائمة».',
    badTime: 'مش فاهم — ابعت الساعة بالشكل ده: 14:30، بين 09:00 و21:00. أو دوس «رجوع للقائمة».',
    taken: 'الميعاد ده محجوز.',
    suggest: 'أقرب مواعيد فاضية في اليوم ده:',
    orSend: 'ابعت واحد منهم، أو أي ساعة تانية بالشكل HH:MM.',
    confirm: 'راجع الحجز:',
    saved: 'تم الحجز. رقم الحجز',
    none: 'مفيش مواعيد عندك لسه.',
    list: 'مواعيدك:',
    pick: 'ابعت رقم الميعاد اللي عايز تغيّره.',
    what: 'تحب تعمل فيه إيه؟',
    reschedule: 'غيّر التاريخ والساعة', cancel: 'ألغيه',
    cancelled: 'تم الإلغاء.',
    done: 'تم. الميعاد الجديد',
    notFound: 'مش لاقي الميعاد ده.',
    menu: 'القائمة الرئيسية — تحب تعمل إيه؟', help: 'الأوامر: /start للبداية، /my لمواعيدك، /lang لتغيير اللغة.',
  }
};

function log(kind, chatId, detail) {
  const line = `${new Date().toISOString()}\t${kind}\t${chatId}\t${detail}`;
  process.stdout.write(line + '\n');
  pool.query('INSERT INTO activity (chat_id, action, details) VALUES ($1,$2,$3)',
    [String(chatId), kind, detail]).catch(e => console.error('activity log failed', e.message));
}

const sessions = {};
const bookingTries = new Map();
function session(chatId) {
  if (!sessions[chatId]) sessions[chatId] = { lang: 'en', step: 'idle' };
  return sessions[chatId];
}

async function send(chatId, text, keyboard) {
  const body = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (keyboard) body.reply_markup = { keyboard, resize_keyboard: true, one_time_keyboard: false };
  const r = await fetch(`${API}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const j = await r.json();
  if (!j.ok) console.error('send failed', j.description);
  return j;
}

function mainKeyboard(t) {
  return [[{ text: t.book }, { text: t.mine }], [{ text: t.cancelAll }]];
}

function validDate(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s).trim());
  if (!m) return null;
  const [, d, mo, y] = m;
  const dt = new Date(Number(y), Number(mo) - 1, Number(d));
  if (dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (dt < today) return null;
  return `${y}-${mo}-${d}`;
}

function validTime(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h < 9 || h > 21 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

async function bookedTimes(department, day, excludeRef) {
  const r = await pool.query(
    `SELECT time FROM appointments WHERE status='booked' AND department=$1 AND day=$2 AND ($3::text IS NULL OR ref <> $3)`,
    [department, day, excludeRef || null]);
  return new Set(r.rows.map(x => x.time));
}

async function freeSlots(department, day, fromTime, excludeRef) {
  const taken = await bookedTimes(department, day, excludeRef);
  const [fh, fm] = fromTime.split(':').map(Number);
  let mins = fh * 60 + fm;
  const out = [];
  while (mins <= 21 * 60 && out.length < 3) {
    mins += 30;
    const t = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
    if (!taken.has(t)) out.push(t);
  }
  return out;
}

async function listMine(chatId) {
  const r = await pool.query(
    `SELECT ref, name, department, to_char(day,'YYYY-MM-DD') AS day, time FROM appointments
     WHERE chat_id=$1 AND status='booked' ORDER BY day, time`, [chatId]);
  return r.rows;
}

function describe(list, lang) {
  return list.map((a, i) =>
    `${i + 1}. ${deptLabel(lang, a.department)} — ${a.day} ${a.time} — ${a.name} (${a.ref})`).join('\n');
}

function deptList(lang) {
  return DEPARTMENTS.map((d, i) => `${i + 1}. ${lang === 'ar' ? d.ar : d.en}`).join('\n');
}

function deptKeyboard(t) {
  const rows = [];
  for (let i = 0; i < DEPARTMENTS.length; i += 2) {
    rows.push(DEPARTMENTS.slice(i, i + 2).map(d => ({ text: t === T.ar ? d.ar : d.en })));
  }
  rows.push([{ text: t.cancelAll }]);
  return rows;
}

async function handle(chatId, text, from) {
  const s = session(chatId);
  const raw = String(text).trim();
  const lower = raw.toLowerCase();

  if (lower === '/start' || lower === '/lang') {
    s.step = 'lang';
    log(lower === '/start' ? 'start' : 'language_menu', chatId, from || '');
    return send(chatId, 'Choose your language / اختر لغتك', [[{ text: 'English' }, { text: 'العربية' }]]);
  }
  if (s.step === 'lang') {
    s.lang = /عرب/.test(text) ? 'ar' : 'en';
    s.step = 'idle';
    const tt = T[s.lang];
    log('language', chatId, s.lang);
    s.step = 'dept';
    return send(chatId, `${tt.welcome}\n\n${tt.pickDept}\n\n${deptList(s.lang)}`, deptKeyboard(tt));
  }

  // Language switch works from any screen, with or without "talk to me in ...".
  const AR_WORDS = ['عربي', 'عربية', 'العربية', 'بالعربي', 'كلمني عربي', 'اتكلم عربي', 'عربى'];
  const EN_WORDS = ['english', 'انجليزي', 'إنجليزي', 'بالانجليزي', 'كلمني انجليزي', 'اتكلم انجليزي'];
  const isLangWord = (list) => list.some(w => raw === w || lower === w || (raw.length <= 20 && (raw.includes(w) || lower.includes(w))));
  if (isLangWord(AR_WORDS) || isLangWord(EN_WORDS)) {
    s.lang = isLangWord(AR_WORDS) ? 'ar' : 'en';
    s.step = 'idle';
    s.draft = {};
    s.pick = null;
    const tt = T[s.lang];
    log('language', chatId, s.lang);
    return send(chatId, `${tt.welcome}\n\n${tt.menu}`, mainKeyboard(tt));
  }

  const t = T[s.lang];

  // Keyboard buttons and commands always win over whatever screen the bot is on.
  const other = T[s.lang === 'ar' ? 'en' : 'ar'];
  const isButton = (v) => raw === v;
  const pressedBook = isButton(t.book) || isButton(other.book);
  const pressedMine = isButton(t.mine) || isButton(other.mine);
  const MENU_ALIASES = [t.cancelAll, other.cancelAll, 'Back to the menu', 'رجوع للقائمة', 'Cancel everything'];
  const pressedMenu = MENU_ALIASES.includes(raw);
  const pressedDept = DEPARTMENTS.find(d => raw === d.ar || raw === d.en);
  if (pressedDept && (s.step === 'dept' || s.step === 'idle')) {
    s.draft = { department: pressedDept.en };
    s.step = 'name';
    log('department', chatId, pressedDept.en);
    return send(chatId, `${deptLabel(s.lang, pressedDept.en)}\n\n${t.askName}`, mainKeyboard(t));
  }
  if (pressedBook || pressedMine || pressedMenu) {
    s.step = 'idle';
    s.draft = {};
    s.pick = null;
    log('menu_button', chatId, raw);
    if (pressedBook) { s.step = 'dept'; return send(chatId, `${t.pickDept}\n\n${deptList(s.lang)}`, deptKeyboard(t)); }
    if (pressedMine) {
      const mine = await listMine(chatId);
      if (!mine.length) return send(chatId, t.none, mainKeyboard(t));
      s.step = 'manage';
      return send(chatId, `${t.list}\n${describe(mine, s.lang)}\n\n${t.pick}`, mainKeyboard(t));
    }
    return send(chatId, t.menu, mainKeyboard(t));
  }

  if (lower === '/my') {
    const mine = await listMine(chatId);
    return send(chatId, mine.length ? `${t.list}\n${describe(mine, s.lang)}` : t.none, mainKeyboard(t));
  }
  if (lower === '/help') return send(chatId, t.help, mainKeyboard(t));

  if (s.step === 'idle') {
    return send(chatId, t.choose, mainKeyboard(t));
  }

  if (s.step === 'dept') {
    const n = parseInt(String(raw).trim(), 10);
    if (n >= 1 && n <= DEPARTMENTS.length) {
      const chosen = DEPARTMENTS[n - 1];
      s.draft = { department: chosen.en };
      s.step = 'name';
      log('department', chatId, chosen.en);
      return send(chatId, `${deptLabel(s.lang, chosen.en)}\n\n${t.askName}`, mainKeyboard(t));
    }
    return send(chatId, `${t.pickDept}\n\n${deptList(s.lang)}`, deptKeyboard(t));
  }

  if (s.step === 'name') {
    s.draft.name = String(text).trim().slice(0, 80);
    s.step = 'date';
    return send(chatId, t.askDate, mainKeyboard(t));
  }

  if (s.step === 'date') {
    const d = validDate(text);
    if (!d) return send(chatId, t.badDate, mainKeyboard(t));
    s.draft.date = d;
    s.step = 'time';
    return send(chatId, t.askTime, mainKeyboard(t));
  }

  if (s.step === 'time') {
    const tm = validTime(text);
    if (!tm) return send(chatId, t.badTime, mainKeyboard(t));
    const taken = await bookedTimes(s.draft.department, s.draft.date, null);
    if (taken.has(tm)) {
      const alt = await freeSlots(s.draft.department, s.draft.date, tm, null);
      log('rejected_conflict', chatId, `${s.draft.date} ${tm}`);
      return send(chatId, `⛔ ${t.taken}\n\n${t.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${t.orSend}`);
    }
    s.draft.time = tm;
    s.step = 'confirm';
    return send(chatId, `${t.confirm}\n\n🏥 ${deptLabel(s.lang, s.draft.department)}\n👤 ${s.draft.name}\n📅 ${s.draft.date}\n🕒 ${s.draft.time}`,
      [[{ text: '✅ OK' }, { text: '↩️ ' + (s.lang === 'ar' ? 'إلغاء' : 'Cancel') }]]);
  }

  if (s.step === 'confirm') {
    if (/^(✅|ok)/i.test(String(text).trim())) {
      /* حد بسيط لكل شات: من غير كده أي حد على تليجرام يقدر يحجز عشرات المواعيد
         ويملأ اليوم، والمرضى الحقيقيين يلاقوا «محجوز». ٦ في الساعة كفاية لأي عيلة. */
      const now = Date.now();
      const bk = bookingTries.get(chatId) || { n: 0, t: now };
      if (now - bk.t > 60 * 60 * 1000) { bk.n = 0; bk.t = now; }
      if (bk.n >= 6) {
        s.step = 'idle';
        return send(chatId, s.lang === 'ar'
          ? 'عدد الحجوزات من الحساب ده كتير في وقت قصير. جرّب تاني بعد شوية أو كلّم العيادة.'
          : 'Too many bookings from this account in a short time. Please try again later or call the clinic.', mainKeyboard(t));
      }
      bk.n++; bookingTries.set(chatId, bk);
      try {
        const refRes = await pool.query(`SELECT 'A' || nextval('appointment_ref_seq') AS ref`);
        const ref = refRes.rows[0].ref;
        await pool.query(
          `INSERT INTO appointments (ref, chat_id, name, department, day, time, status) VALUES ($1,$2,$3,$4,$5,$6,'booked')`,
          [ref, chatId, s.draft.name, s.draft.department, s.draft.date, s.draft.time]);
        log('booked', chatId, `${ref} ${s.draft.department} ${s.draft.date} ${s.draft.time} ${s.draft.name}`);
        s.step = 'idle';
        return send(chatId, `${t.saved}: <b>${ref}</b>\n🏥 ${deptLabel(s.lang, s.draft.department)}\n📅 ${s.draft.date}  🕒 ${s.draft.time}`, mainKeyboard(t));
      } catch (e) {
        if (e.code === '23505') {
          const alt = await freeSlots(s.draft.department, s.draft.date, s.draft.time, null);
          log('rejected_conflict', chatId, `${s.draft.date} ${s.draft.time} (race)`);
          s.step = 'time';
          return send(chatId, `⛔ ${t.taken}\n\n${t.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${t.orSend}`);
        }
        throw e;
      }
    }
    s.step = 'idle';
    return send(chatId, t.menu, mainKeyboard(t));
  }

  if (s.step === 'manage') {
    const mine = await listMine(chatId);
    const idx = Number(String(text).trim());
    if (!idx || idx < 1 || idx > mine.length) return send(chatId, t.notFound, mainKeyboard(t));
    s.pick = mine[idx - 1].ref;
    s.department = mine[idx - 1].department;
    s.step = 'manageAction';
    return send(chatId, t.what, [[{ text: t.reschedule }, { text: t.cancel }]]);
  }

  if (s.step === 'manageAction') {
    const rec = await pool.query(`SELECT * FROM appointments WHERE ref=$1 AND chat_id=$2 AND status='booked'`, [s.pick, chatId]);
    if (!rec.rowCount) { s.step = 'idle'; return send(chatId, t.notFound, mainKeyboard(t)); }
    if (text === t.cancel) {
      await pool.query(`UPDATE appointments SET status='cancelled', updated_at=now() WHERE ref=$1`, [s.pick]);
      log('cancelled', chatId, s.pick);
      s.step = 'idle';
      return send(chatId, `${t.cancelled} (${s.pick})`, mainKeyboard(t));
    }
    s.step = 'editDate';
    return send(chatId, t.askDate);
  }

  if (s.step === 'editDate') {
    const d = validDate(text);
    if (!d) return send(chatId, t.badDate, mainKeyboard(t));
    s.draft = s.draft || {};
    s.draft.date = d;
    s.step = 'editTime';
    return send(chatId, t.askTime);
  }

  if (s.step === 'editTime') {
    const tm = validTime(text);
    if (!tm) return send(chatId, t.badTime, mainKeyboard(t));
    const dept = s.department || null;
    const taken = await bookedTimes(dept, s.draft.date, s.pick);
    if (taken.has(tm)) {
      const alt = await freeSlots(dept, s.draft.date, tm, s.pick);
      log('rejected_conflict', chatId, `${s.draft.date} ${tm} (reschedule)`);
      return send(chatId, `⛔ ${t.taken}\n\n${t.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${t.orSend}`);
    }
    try {
      await pool.query(`UPDATE appointments SET day=$1, time=$2, updated_at=now() WHERE ref=$3 AND status='booked'`,
        [s.draft.date, tm, s.pick]);
      log('rescheduled', chatId, `${s.pick} ${s.draft.date} ${tm}`);
      s.step = 'idle';
      return send(chatId, `${t.done}: 📅 ${s.draft.date}  🕒 ${tm}`, mainKeyboard(t));
    } catch (e) {
      if (e.code === '23505') {
        const alt = await freeSlots(s.draft.date, tm, s.pick);
        log('rejected_conflict', chatId, `${s.draft.date} ${tm} (race reschedule)`);
        return send(chatId, `⛔ ${t.taken}\n\n${t.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${t.orSend}`);
      }
      throw e;
    }
  }

  return send(chatId, t.choose, mainKeyboard(t));
}

function startHealthServer() {
  const port = process.env.PORT;
  if (!port) return;
  require('http').createServer(async (req, res) => {
    const fs = require('fs'), path = require('path');
    const pub = __dirname;
    const urlPath = (req.url || '/').split('?')[0];
    const types = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8',
                    '.png': 'image/png', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
    if (req.method === 'POST' && urlPath === WEBHOOK_PATH) {
      let raw = '';
      req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
      req.on('end', () => {
        if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
          res.writeHead(401, { 'content-type': 'text/plain' });
          return res.end('no');
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        try { onUpdate(JSON.parse(raw)); } catch (e) { console.error('bad update', e.message); }
      });
      return;
    }
    if (urlPath === '/' || urlPath === '/index.html') {
      try {
        const body = fs.readFileSync(path.join(pub, 'index.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' });
        return res.end(body);
      } catch (e) { /* fall through to health text */ }
    } else if (/^\/(manifest\.json|icon-512\.png|icon-192\.png|apple-touch-icon\.png)$/.test(urlPath)) {
      try {
        const body = fs.readFileSync(path.join(pub, urlPath.slice(1)));
        res.writeHead(200, { 'content-type': types[path.extname(urlPath)] || 'application/octet-stream',
                             'cache-control': 'public, max-age=86400' });
        return res.end(body);
      } catch (e) { /* fall through */ }
    }
    /* قبل كده كان بيرجّع عدد المواعيد الشغالة لأي حد يفتح أي لينك — ده شغل المحل مش شغل الناس. */
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok ' + new Date().toISOString() + '\n');
  }).listen(port, () => console.log('health server on port ' + port));
}

function onUpdate(u) {
  const msg = u.message || u.edited_message;
  if (!msg || !msg.text) return;
  const from = msg.from ? [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') : '';
  lastUpdateAt = new Date().toISOString();
  handle(msg.chat.id, msg.text, from).catch(e => console.error('handler error', e.message));
}

async function poll() {
  let offset = 0;
  for (;;) {
    try {
      const r = await fetch(`${API}/getUpdates?timeout=30&offset=${offset}`);
      const j = await r.json();
      if (j.ok) {
        for (const u of j.result) {
          offset = u.update_id + 1;
          onUpdate(u);
        }
      }
    } catch (e) {
      console.error('poll error', e.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

(async () => {
  await initDb();
  if (process.env.SELFTEST) {
    const chat = 555001;
    const script = ['/start', 'English',
                    'Dentistry', 'Mahmoud Abd Ellatif', '05/01/2027', '14:30', 'OK',
                    'Book an appointment', 'Internal medicine', 'Sara Ali', '05/01/2027', '14:30', 'OK',
                    'Book an appointment', 'Dentistry', 'Omar', '05/01/2027', '14:30', '15:00', 'OK',
                    'My appointments', '1', 'Change the date and time', '06/01/2027', '10:00',
                    'Book an appointment', 'My appointments', 'Back to the menu', 'My appointments',
                    'Cancel everything'];
    for (const line of script) {
      console.log('USER  > ' + line);
      await handle(chat, line, 'Mahmoud');
      const last = global.__sends[global.__sends.length - 1];
      console.log('BOT   < ' + String(last).replace(/\n/g, ' | '));
    }
    console.log('\n--- sends: ' + global.__sends.length + ' ---');
    await pool.end();
    process.exit(0);
  }
  startHealthServer();
  const me = await (await fetch(`${API}/getMe`)).json();
  console.log('bot running as @' + (me.result ? me.result.username : 'unknown'));
  log('boot', 'system', me.result ? me.result.username : '');
  const base = (process.env.RENDER_EXTERNAL_URL || 'https://clinic-booking-bot-8108.onrender.com').replace(/\/$/, '');
  let whOk = false;
  try {
    const wr = await fetch(`${API}/setWebhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: base + WEBHOOK_PATH, secret_token: WEBHOOK_SECRET,
                             drop_pending_updates: false, allowed_updates: ['message', 'edited_message'] })
    });
    const wj = await wr.json();
    whOk = !!wj.ok;
    console.log('setWebhook:', wj.ok ? 'ok' : 'failed', wj.description || '');
  } catch (e) {
    console.log('setWebhook error', e.message);
  }
  if (whOk) {
    console.log('mode=webhook url=' + base + WEBHOOK_PATH);
  } else {
    console.log('mode=polling (webhook refused)');
    poll();
  }
})();
