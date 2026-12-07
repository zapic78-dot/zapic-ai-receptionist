# Zapic AI Receptionist (prototype)

A website where a business owner signs up, picks a plan, enters their business info and how the AI should talk, and then missed calls get answered by an AI that takes orders/messages and emails them to the owner.

**No Vapi.** The call handling is our own code (`voice.js`):

```
caller -> owner's phone (busy/no answer) -> forwards to your Twilio number
       -> Twilio streams the call audio to this server
       -> Deepgram turns speech into text -> OpenAI decides what to say -> Deepgram turns it into a voice
       -> order saved + emailed, call logged in the dashboard
```

## Run it

```bash
npm install
cp .env.example .env     # fill in the keys (see below)
npm start                # http://localhost:3000
```

Sign up on the site, pick a plan, fill in the setup page. You manage everything at `/admin` (login from `.env`).

Run the automated test (uses fake phone/speech/AI services, so it costs nothing):
```bash
node test/e2e.js
```

## Accounts and keys you need

| What | Where | Goes in `.env` as |
|---|---|---|
| Phone number + call handling | twilio.com (trial gives test credit) | `TWILIO_AUTH_TOKEN`, `SHARED_AI_NUMBER` |
| Speech-to-text and voice | deepgram.com | `DEEPGRAM_API_KEY` |
| The AI brain | platform.openai.com | `OPENAI_API_KEY` |
| Email for orders | Gmail App Password or any SMTP | `SMTP_*` |

## Connect a real phone number

1. Deploy (or use a Codespace with port 3000 set to **Public**) and set `PUBLIC_URL` to that https address in `.env`. Restart.
2. In Twilio, buy a local number. Open it, and under **Voice Configuration -> A call comes in** choose **Webhook**, method **HTTP POST**, URL `https://YOUR-ADDRESS/twilio/voice`.
3. Put that number in `.env` as `SHARED_AI_NUMBER`. Restart.
4. Test: call the Twilio number from the phone number you entered as the business number in the setup page. The app recognises the owner calling from their own phone, so you can test without forwarding.
5. Real use: the owner sets "forward when busy / no answer" on their carrier to the Twilio number (the dashboard shows the codes).

## How the app knows which business was called

Checked in this order:
1. **ForwardedFrom**: when a customer forwards their line, Twilio can tell us the original number. We match it to the business number they typed in setup. One shared Twilio number can then serve every customer. **This is carrier-dependent and not guaranteed**, so test it with each carrier.
2. **A number assigned to that business** in `/admin` (use this if a customer's carrier doesn't pass the original number). Costs about $1.15/month per number at Twilio.
3. **The caller is the business owner** (for testing only).

If nothing matches, the caller hears a polite "could not connect" message. Watch the server log: every call prints `[call] To=... From=... ForwardedFrom=... -> business`.

## Not tested against the real services yet

The automated test proves the pipeline logic with fake services. These pieces are written from documentation and haven't had a real call yet, so expect a round of fixes on the first live call:
- Deepgram settings (`STT_MODEL`, `TTS_VOICE`) and the audio format
- Twilio streaming messages and hang-up behaviour
- Interrupting the AI when the caller talks over it

## Not built yet

- Stripe subscriptions, and stopping AI answers when a plan's minutes run out (usage is tracked and shown)
- Buying numbers automatically through the Twilio API
- SMS alerts (needs A2P 10DLC registration), password reset, email verification
- A real database instead of the JSON file

## Legal basics

Washington requires all-party consent for recording, so the default greeting says it's an AI and the call may be recorded. Don't take card numbers over the phone.
