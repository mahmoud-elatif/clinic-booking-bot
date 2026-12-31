# Clinic booking bot (Telegram, Arabic + English)

Books, reschedules and cancels appointments in a chat. Rejects a slot that is already taken and
suggests the nearest free times. Every action is appended to `activity.log`; bookings live in
`appointments.json`.

## Run locally
```
TELEGRAM_BOT_TOKEN=<token> node bot.js
```

## Run on a server (Render, Railway, VPS)
- Build: `npm install` (no dependencies)
- Start: `node bot.js`
- Environment: `TELEGRAM_BOT_TOKEN` (required). `PORT` is optional: when set, the app also answers
  a plain HTTP health check on that port.

## Test the flow
1. Open the bot, send `/start`, pick a language.
2. Book an appointment (name, DD/MM/YYYY, HH:MM).
3. Try to book the same day and time again: it is refused and three free times are offered.
4. Open "My appointments" to reschedule or cancel.
