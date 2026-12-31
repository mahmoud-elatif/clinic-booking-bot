#!/usr/bin/env node
/*
 * Bilingual (Arabic / English) appointment booking bot for Telegram.
 * Long polling, no external dependencies (Node 18+ global fetch).
 * Data is stored in appointments.json next to this file.
 */
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('TELEGRAM_BOT_TOKEN is missing'); process.exit(1); }

const API = `https://api.telegram.org/bot${TOKEN}`;

// ---- self test mode: stubs the Telegram API and drives a scripted conversation ----
if (process.env.SELFTEST) {
  const sends = [];
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (body && body.chat_id) { sends.push(body.text); return { json: async () => ({ ok: true }) }; }
    return { json: async () => ({ ok: true, result: { username: 'selftest' } }) };
  };
  global.__sends = sends;
}

const DATA = path.join(__dirname, 'appointments.json');
const LOG = path.join(__dirname, 'activity.log');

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
  const line = `${new Date().toISOString()}\t${kind}\t${chatId}\t${detail}\n`;
  fs.appendFileSync(LOG, line);
  process.stdout.write(line);
}

function readData() {
  try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { return { sessions: {}, appointments: [], counter: 1000 }; }
}
function writeData(d) { fs.writeFileSync(DATA, JSON.stringify(d, null, 2)); }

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

function isTaken(data, date, time, excludeRef) {
  return data.appointments.some(a => a.status === 'booked' && a.date === date && a.time === time && a.ref !== excludeRef);
}

function freeSlots(data, date, fromTime, excludeRef) {
  const [fh, fm] = fromTime.split(':').map(Number);
  let mins = fh * 60 + fm;
  const out = [];
  while (mins <= 21 * 60 && out.length < 3) {
    mins += 30;
    const h = String(Math.floor(mins / 60)).padStart(2, '0');
    const m = String(mins % 60).padStart(2, '0');
    const t = `${h}:${m}`;
    if (!isTaken(data, date, t, excludeRef)) out.push(t);
  }
  return out;
}

function validDate(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const [_, d, mo, y] = m;
  const dt = new Date(Number(y), Number(mo) - 1, Number(d));
  if (dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (dt < today) return null;
  return `${y}-${mo}-${d}`;
}

function validTime(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h < 9 || h > 21 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

async function handle(chatId, text, from) {
  const s = session(chatId);
  const t = T[s.lang];
  const data = readData();
  const lower = text.trim().toLowerCase();

  if (lower === '/start') {
    s.step = 'lang';
    log('start', chatId, from || '');
    return send(chatId, 'Choose your language / اختر لغتك', [[{ text: 'English' }, { text: 'العربية' }]]);
  }
  if (lower === '/lang') {
    s.step = 'lang';
    return send(chatId, 'Choose your language / اختر لغتك', [[{ text: 'English' }, { text: 'العربية' }]]);
  }
  if (lower === '/my') {
    return send(chatId, listAppointments(chatId, t, data), mainKeyboard(t));
  }
  if (lower === '/help') return send(chatId, t.help, mainKeyboard(t));

  if (s.step === 'lang') {
    s.lang = /عرب/.test(text) ? 'ar' : 'en';
    s.step = 'idle';
    const tt = T[s.lang];
    log('language', chatId, s.lang);
    return send(chatId, `${tt.welcome}\n\n${tt.choose}`, mainKeyboard(tt));
  }

  const tt = T[s.lang];

  if (s.step === 'idle') {
    if (text === tt.book) { s.step = 'name'; s.draft = {}; return send(chatId, tt.askName); }
    if (text === tt.mine) {
      const mine = data.appointments.filter(a => a.chatId === chatId && a.status === 'booked');
      if (!mine.length) return send(chatId, tt.none, mainKeyboard(tt));
      s.step = 'manage';
      return send(chatId, `${tt.list}\n${describe(mine)}\n\n${tt.pick}`, mainKeyboard(tt));
    }
    if (text === tt.cancelAll) return send(chatId, tt.menu, mainKeyboard(tt));
    return send(chatId, tt.choose, mainKeyboard(tt));
  }

  if (s.step === 'name') {
    s.draft.name = text.trim().slice(0, 80);
    s.step = 'date';
    return send(chatId, tt.askDate);
  }
  if (s.step === 'date') {
    const d = validDate(text);
    if (!d) return send(chatId, tt.badDate);
    s.draft.date = d;
    s.step = 'time';
    return send(chatId, tt.askTime);
  }
  if (s.step === 'time') {
    const tm = validTime(text);
    if (!tm) return send(chatId, tt.badTime);
    if (isTaken(data, s.draft.date, tm)) {
      const alt = freeSlots(data, s.draft.date, tm);
      log('rejected_conflict', chatId, `${s.draft.date} ${tm}`);
      return send(chatId, `⛔ ${tt.taken}\n\n${tt.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${tt.orSend}`);
    }
    s.draft.time = tm;
    s.step = 'confirm';
    return send(chatId, `${tt.confirm}\n\n👤 ${s.draft.name}\n📅 ${s.draft.date}\n🕒 ${s.draft.time}`,
      [[{ text: '✅ OK' }, { text: '↩️ ' + (s.lang === 'ar' ? 'إلغاء' : 'Cancel') }]]);
  }
  if (s.step === 'confirm') {
    if (/^(✅|ok)/i.test(text)) {
      const ref = 'A' + (++data.counter);
      data.appointments.push({ ref, chatId, name: s.draft.name, date: s.draft.date, time: s.draft.time, status: 'booked', createdAt: new Date().toISOString() });
      writeData(data);
      log('booked', chatId, `${ref} ${s.draft.date} ${s.draft.time} ${s.draft.name}`);
      s.step = 'idle';
      return send(chatId, `${tt.saved}: <b>${ref}</b>\n📅 ${s.draft.date}  🕒 ${s.draft.time}`, mainKeyboard(tt));
    }
    s.step = 'idle';
    return send(chatId, tt.menu, mainKeyboard(tt));
  }

  if (s.step === 'manage') {
    const mine = data.appointments.filter(a => a.chatId === chatId && a.status === 'booked');
    const idx = Number(text.trim());
    if (!idx || idx < 1 || idx > mine.length) return send(chatId, tt.notFound, mainKeyboard(tt));
    s.pick = mine[idx - 1].ref;
    s.step = 'manageAction';
    return send(chatId, tt.what, [[{ text: tt.reschedule }, { text: tt.cancel }]]);
  }

  if (s.step === 'manageAction') {
    const rec = data.appointments.find(a => a.ref === s.pick && a.chatId === chatId);
    if (!rec) { s.step = 'idle'; return send(chatId, tt.notFound, mainKeyboard(tt)); }
    if (text === tt.cancel) {
      rec.status = 'cancelled';
      writeData(data);
      log('cancelled', chatId, rec.ref);
      s.step = 'idle';
      return send(chatId, `${tt.cancelled} (${rec.ref})`, mainKeyboard(tt));
    }
    s.step = 'editDate';
    return send(chatId, tt.askDate);
  }

  if (s.step === 'editDate') {
    const d = validDate(text);
    if (!d) return send(chatId, tt.badDate);
    s.draft = s.draft || {};
    s.draft.date = d;
    s.step = 'editTime';
    return send(chatId, tt.askTime);
  }

  if (s.step === 'editTime') {
    const tm = validTime(text);
    if (!tm) return send(chatId, tt.badTime);
    if (isTaken(data, s.draft.date, tm, s.pick)) {
      const alt = freeSlots(data, s.draft.date, tm, s.pick);
      log('rejected_conflict', chatId, `${s.draft.date} ${tm} (reschedule)`);
      return send(chatId, `⛔ ${tt.taken}\n\n${tt.suggest}\n${alt.map(x => '• ' + x).join('\n')}\n\n${tt.orSend}`);
    }
    const rec = data.appointments.find(a => a.ref === s.pick && a.chatId === chatId);
    if (!rec) { s.step = 'idle'; return send(chatId, tt.notFound, mainKeyboard(tt)); }
    rec.date = s.draft.date; rec.time = tm; rec.updatedAt = new Date().toISOString();
    writeData(data);
    log('rescheduled', chatId, `${rec.ref} ${rec.date} ${rec.time}`);
    s.step = 'idle';
    return send(chatId, `${tt.done}: 📅 ${rec.date}  🕒 ${rec.time}`, mainKeyboard(tt));
  }

  return send(chatId, tt.choose, mainKeyboard(tt));
}

function describe(list) {
  return list.map((a, i) => `${i + 1}. ${a.date} ${a.time} — ${a.name} (${a.ref})`).join('\n');
}
function listAppointments(chatId, t, data) {
  const mine = data.appointments.filter(a => a.chatId === chatId && a.status === 'booked');
  return mine.length ? `${t.list}\n${describe(mine)}` : t.none;
}

async function poll() {
  let offset = 0;
  const deadline = process.env.RUN_FOR ? Date.now() + Number(process.env.RUN_FOR) * 1000 : Infinity;
  while (Date.now() < deadline) {
    try {
      const left = Math.max(1, Math.min(30, Math.round((deadline - Date.now()) / 1000)));
      const r = await fetch(`${API}/getUpdates?timeout=${left}&offset=${offset}`);
      const j = await r.json();
      if (j.ok) {
        for (const u of j.result) {
          offset = u.update_id + 1;
          const msg = u.message || u.edited_message;
          if (!msg || !msg.text) continue;
          await handle(msg.chat.id, msg.text, msg.from && msg.from.first_name);
        }
      }
    } catch (e) {
      console.error('poll error', e.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

function startHealthServer() {
  const port = process.env.PORT;
  if (!port) return;
  require('http').createServer((req, res) => {
    const d = readData();
    const booked = d.appointments.filter(a => a.status === 'booked').length;
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`ok - clinic booking bot - ${booked} active appointments - ${new Date().toISOString()}\n`);
  }).listen(port, () => console.log('health server on port ' + port));
}

(async () => {
  if (process.env.SELFTEST) {
    const chat = 555001;
    const script = ['/start', 'English', 'Book an appointment', 'Mahmoud Abd Ellatif', '05/01/2027', '14:30', 'OK',
                    'Book an appointment', 'Sara Ali', '05/01/2027', '14:30', '15:00', 'OK',
                    'My appointments', '1', 'Change the date and time', '06/01/2027', '10:00',
                    'My appointments', '1', 'Cancel it', 'My appointments'];
    for (const line of script) {
      console.log('USER  > ' + line);
      await handle(chat, line, 'Mahmoud');
      const last = global.__sends[global.__sends.length - 1];
      console.log('BOT   < ' + String(last).replace(/\n/g, ' | '));
    }
    console.log('\n--- sends: ' + global.__sends.length + ' ---');
    process.exit(0);
  }
  startHealthServer();
  const me = await (await fetch(`${API}/getMe`)).json();
  console.log('bot running as @' + (me.result ? me.result.username : 'unknown'));
  log('boot', 'system', me.result ? me.result.username : '');
  poll();
})();
