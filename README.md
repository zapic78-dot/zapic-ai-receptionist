# Zapic AI Receptionist (prototype)

A small website where a business owner signs up, picks a plan, enters their business info and how the AI should talk, and then missed calls get answered by an AI that takes orders/messages and emails them to the owner.

**Flow:** customer's phone (busy/no answer) -> forwards to your AI line (Vapi number) -> Vapi calls this server -> server loads that business's info -> AI talks -> order saved + emailed.

## Run it on your computer

```bash
npm install
cp .env.example .env     # then edit .env
npm start                # http://localhost:3000
```

Open http://localhost:3000, sign up, choose a plan, fill in the setup page. You (the admin) manage numbers at `/admin` (login from `.env`).

## Connect it to real phone calls (Vapi)

1. Deploy this app somewhere with a public https URL (Render or Railway free/cheap tier works). Set the env vars from `.env.example`, set `PUBLIC_URL` to your real URL, and **add a persistent disk** (or set `DATA_DIR` to it) so `data/db.json` survives restarts.
2. Create a Vapi account (vapi.ai) and get a phone number (Vapi sells numbers, or import one from Twilio).
3. In Vapi, open that phone number and set its **Server URL** to `https://YOUR-URL/vapi/webhook`. Choose **no assistant** on the number, because the server sends the right assistant on every call (Vapi's `assistant-request`).
4. If you set `VAPI_SECRET`, configure the same secret on the number's server settings (header `x-vapi-secret`).
5. Open `/admin`, paste that Vapi number into the business's "AI line assigned" box, and save. The owner gets an email, and the dashboard shows forwarding instructions.
6. Test first by calling the Vapi number directly from your own phone.
7. Then have the owner set "forward when busy / no answer" on their carrier to the AI line.

## Things to double check against Vapi's current docs

These were written from memory of Vapi's API and tested only with simulated requests, not a live call:
- the `assistant-request` response shape (`{ assistant: {...} }`)
- the voice provider/voice id (`VOICE_PROVIDER`, `VOICE_ID`), where you may need a different voice if Vapi rejects the default
- how the secret header is configured
- the field names in `end-of-call-report` (duration, summary)

The fastest check is one real test call, then look at Vapi's call logs for errors.

## Not built yet (next steps)

- Stripe subscriptions (plans are free trial for now) and blocking AI answers when minutes run out
- Automatic number purchase through the Vapi/Twilio API (you assign numbers by hand in `/admin` for now)
- SMS alerts (needs A2P 10DLC registration), password reset, email verification
- A real database (Postgres/SQLite) instead of the JSON file, once you have more than a handful of customers

## Legal basics

Washington requires all-party consent for recording, so the default greeting says it's an AI and the call may be recorded. Don't take card numbers over the phone.
