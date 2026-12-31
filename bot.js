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

if (process.env.SELFTEST) {
  const sends = [];
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (body && body.chat_id) { sends.push(body.text); return { json: async () => ({ ok: true }) }; }
    return { json: async () => ({ ok: true, result: { username: 'selftest' } }) };
  };
  global.__sends = sends;
}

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
    day date not null,
    time text not null,
    status text not null default 'booked',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS appointments_slot_unique
    ON appointments (day, time) WHERE status = 'booked'`);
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
    welcome: 'Welcome to the clinic booking bot.\nI can book, reschedule or cancel an appointment for you.',
    choose: 'What would you like to do?',
    book: 'Book an appointment', mine: 'My appointments', cancelAll: 'Cancel everything',
    askName: 'What is your full name?',
    askDate: 'Which day? Send it as DD/MM/YYYY (for example 05/01/2027).',
    askTime: 'Which time? Send it as HH:MM in 24-hour format (for example 14:30).',
    badDate: 'That date is not valid. Send it as DD/MM/YYYY, and it must be today or later.',
    badTime: 'That time is not valid. Send it as HH:MM between 09:00 and 21:00.',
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
    menu: 'Back to the menu.', help: 'Commands: /start to begin, /my to see your appointments, /lang to switch language.',
  },
  ar: {
    welcome: 'أهلاً بك في بوت حجز المواعيد.\nأقدر أحجزلك ميعاد، أو أغيّره، أو ألغيه.',
    choose: 'تحب تعمل إيه؟',
    book: 'احجز ميعاد', mine: 'مواعيدي', cancelAll: 'رجوع للقائمة',
    askName: 'اسمك بالكامل؟',
    askDate: 'أنهي يوم؟ ابعته بالشكل ده: يوم/شهر/سنة (مثال 05/01/2027).',
    askTime: 'أنهي ساعة؟ ابعتها بالشكل ده: ساعة:دقيقة بنظام ٢٤ ساعة (مثال 14:30).',
    badDate: 'التاريخ مش صحيح. ابعته يوم/شهر/سنة ويكون النهاردة أو بعد كده.',
    badTime: 'الساعة مش صحيحة. ابعتها بين 09:00 و21:00.',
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
    menu: 'رجعت للقائمة.', help: 'الأوامر: /start للبداية، /my لمواعيدك، /lang لتغيير اللغة.',
  }
};

function log(kind, chatId, detail) {
  const line = `${new Date().toISOString()}\t${kind}\t${chatId}\t${detail}`;
  process.stdout.write(line + '\n');
  pool.query('INSERT INTO activity (chat_id, action, details) VALUES ($1,$2,$3)',
    [String(chatId), kind, detail]).catch(e => console.error('activity log failed', e.message));
}

const sessions = {};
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

async function bookedTimes(day, excludeRef) {
  const r = await pool.query(
    `SELECT time FROM appointments WHERE status='booked' AND day=$1 AND ($2::text IS NULL OR ref <> $2)`,
    [day, excludeRef || null]);
  return new Set(r.rows.map(x => x.time));
}

async function freeSlots(day, fromTime, excludeRef) {
  const taken = await bookedTimes(day, excludeRef);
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
    `SELECT ref, name, to_char(day,'YYYY-MM-DD') AS day, time FROM appointments
     WHERE chat_id=$1 AND status='booked' ORDER BY day, time`, [chatId]);
  return r.rows;
}

function describe(list) {
  return list.map((a, i) => `${i + 1}. ${a.day} ${a.time} — ${a.name} (${a.ref})`).join('\n');
}

async function handle(chatId, text, from) {
  const s = session(chatId);
  const lower = String(text).trim().toLowerCase();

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
    return send(chatId, `${tt.welcome}\n\n${tt.choose}`, mainKeyboard(tt));
  }

  const t = T[s.lang];

  if (lower === '/my') {
    const mine = await listMine(chatId);
    return send(chatId, mine.length ? `${t.list}\n${describe(mine)}` : t.none, mainKeyboard(t));
  }
  if (lower === '/help') return send(chatId, t.help, mainKeyboard(t));

  if (s.step === 'idle') {
    if (text === t.book) { s.step = 'name'; s.draft = {}; return send(chatId, t.askName); }
    if (text === t.mine) {
      const mine = await listMine(chatId);
      if (!mine.length) return send(chatId, t.none, mainKeyboard(t));
      s.step = 'manage';
      return send(chatId, `${t.list}\n${describe(mine)}\n\n${t.pick}`, mainKeyboard(t));
    }
    if (text === t.cancelAll) return send(chatId, t.menu, mainKeyboard(t));
    return send(chatId, t.choose, mainKeyboard(t));
  }

  if (s.step === 'name') {
    s.draft.name = String(text).trim().slice(0, 80);
    s.step = 'date';
    return send(chatId, t.askDate);
  }

  if (s.step === 'date') {
    const d = validDate(text);
    if (!d) return send(chatId, t.badDate);
    s.draft.date = d;
    s.step = 'time';
    return send(chatId, t.askTime);
  }

  if (s.step === 'time') {
    const tm = validTime(text);
    if (!tm) return send(chatId, t.badTime);
    const taken = await bookedTimes(s.draft.date, null);
    if (taken.has(tm)) {
      const alt = await freeSlots(s.draft.date, tm, null);
      log('rejected_conflict', chatId, `${s.draft.date} ${tm}`);
      return send(chatId, `⛔ ${t.taken}\n\n${t.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${t.orSend}`);
    }
    s.draft.time = tm;
    s.step = 'confirm';
    return send(chatId, `${t.confirm}\n\n👤 ${s.draft.name}\n📅 ${s.draft.date}\n🕒 ${s.draft.time}`,
      [[{ text: '✅ OK' }, { text: '↩️ ' + (s.lang === 'ar' ? 'إلغاء' : 'Cancel') }]]);
  }

  if (s.step === 'confirm') {
    if (/^(✅|ok)/i.test(String(text).trim())) {
      try {
        const refRes = await pool.query(`SELECT 'A' || nextval('appointment_ref_seq') AS ref`);
        const ref = refRes.rows[0].ref;
        await pool.query(
          `INSERT INTO appointments (ref, chat_id, name, day, time, status) VALUES ($1,$2,$3,$4,$5,'booked')`,
          [ref, chatId, s.draft.name, s.draft.date, s.draft.time]);
        log('booked', chatId, `${ref} ${s.draft.date} ${s.draft.time} ${s.draft.name}`);
        s.step = 'idle';
        return send(chatId, `${t.saved}: <b>${ref}</b>\n📅 ${s.draft.date}  🕒 ${s.draft.time}`, mainKeyboard(t));
      } catch (e) {
        if (e.code === '23505') {
          const alt = await freeSlots(s.draft.date, s.draft.time, null);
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
    if (!d) return send(chatId, t.badDate);
    s.draft = s.draft || {};
    s.draft.date = d;
    s.step = 'editTime';
    return send(chatId, t.askTime);
  }

  if (s.step === 'editTime') {
    const tm = validTime(text);
    if (!tm) return send(chatId, t.badTime);
    const taken = await bookedTimes(s.draft.date, s.pick);
    if (taken.has(tm)) {
      const alt = await freeSlots(s.draft.date, tm, s.pick);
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
    let booked = '?';
    try {
      const r = await pool.query(`SELECT count(*)::int AS n FROM appointments WHERE status='booked'`);
      booked = r.rows[0].n;
    } catch (e) { booked = 'db-error'; }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`ok - clinic booking bot - ${booked} active appointments - ${new Date().toISOString()}\n`);
  }).listen(port, () => console.log('health server on port ' + port));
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
          const msg = u.message || u.edited_message;
          if (!msg || !msg.text) continue;
          try {
            await handle(msg.chat.id, msg.text, msg.from && msg.from.first_name);
          } catch (e) {
            console.error('handler error', e.message);
          }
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
    const script = ['/start', 'English', 'Book an appointment', 'Mahmoud Abd Ellatif', '05/01/2027', '14:30', 'OK',
                    'Book an appointment', 'Sara Ali', '05/01/2027', '14:30', '15:00', 'OK',
                    'My appointments', '1', 'Change the date and time', '06/01/2027', '10:00',
                    'My appointments', '2', 'Cancel it', 'My appointments'];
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
  poll();
})();
