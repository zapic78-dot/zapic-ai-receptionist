// voice.js - our own phone-call pipeline (no Vapi).
// Twilio (phone) -> Deepgram (speech-to-text) -> OpenAI (brain) -> Deepgram (text-to-speech) -> Twilio
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

module.exports = function attachVoice(ctx) {
  const { app, server, db, save, uid, env, normPhone, sendMail, PUBLIC_URL } = ctx;

  const dgHost = () => env('DEEPGRAM_BASE', 'api.deepgram.com');
  const dgHttp = () => `${env('DEEPGRAM_INSECURE') ? 'http' : 'https'}://${dgHost()}`;
  const dgWs = () => `${env('DEEPGRAM_INSECURE') ? 'ws' : 'wss'}://${dgHost()}`;
  const openaiBase = () => env('OPENAI_BASE_URL', 'https://api.openai.com/v1');

  const xmlEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  const secret = () => env('STREAM_SECRET') || env('TWILIO_AUTH_TOKEN') || 'dev-secret';
  const sign = (s) => crypto.createHmac('sha256', secret()).update(s).digest('hex').slice(0, 32);

  // ---------- prompt + tools ----------
  function buildPrompt(b) {
    return `You are the phone receptionist for ${b.name}, a ${b.type}. You answer calls when the owner is busy. This is a live phone call, so everything you write is spoken aloud.

ABSOLUTE RULES
- You are an AI assistant. The greeting already says so; if asked, say it plainly. Calls may be recorded.
- Use ONLY the business information below. Never invent menu items, prices, hours or policies. If you don't know, say you'll pass the question to the owner and take a message.
- Speak naturally in short sentences, one or two at a time. No lists, no markdown, no emojis. Say prices and phone numbers the way a person would say them. Ask one question at a time.
- To take an order: collect items (with quantities), customer name, callback phone number, and pickup or delivery (only if the business offers it). Read the full order back with an estimated total and ask "Is that correct?". Only after they confirm, call submit_order with kind "order".
- If the caller just wants to leave a message or you can't help, take name, phone number and the message, then call submit_order with kind "message".
- Never take credit card numbers. Payment is handled by the business.
- After submit_order succeeds, tell the caller the owner has received it and thank them. When the caller has nothing more, say goodbye in a short sentence and call end_call.

BUSINESS INFO
Name: ${b.name}
Address: ${b.address || 'not provided'}
Hours: ${b.hours || 'not provided'}

MENU / SERVICES
${b.menu || 'not provided'}

OWNER'S INSTRUCTIONS ON HOW TO TALK AND BEHAVE
${b.instructions || 'Be friendly, polite and efficient.'}`;
  }
  const TOOLS = [
    { type: 'function', function: {
      name: 'submit_order',
      description: 'Send a confirmed order or a message to the business owner. Call once, after the caller confirmed.',
      parameters: { type: 'object', properties: {
        kind: { type: 'string', enum: ['order', 'message'] },
        customer_name: { type: 'string' }, customer_phone: { type: 'string' },
        fulfillment: { type: 'string', description: 'pickup or delivery (orders only)' },
        items: { type: 'string', description: 'Order items with quantities, or the message text' },
        total_estimate: { type: 'string' }, notes: { type: 'string' },
      }, required: ['kind', 'customer_name', 'customer_phone', 'items'] } } },
    { type: 'function', function: { name: 'end_call', description: 'Hang up after saying goodbye.', parameters: { type: 'object', properties: {} } } },
  ];

  // ---------- which business was called? ----------
  function findBusiness(body) {
    const ready = db.businesses.filter((b) => b.name);
    const fwd = normPhone(body.ForwardedFrom || body.CalledVia || '');
    const to = normPhone(body.To || '');
    const from = normPhone(body.From || '');
    if (fwd) { const m = ready.filter((b) => normPhone(b.ownerPhone) === fwd); if (m.length === 1) return m[0]; }
    if (to) { const m = ready.filter((b) => b.aiNumber && normPhone(b.aiNumber) === to); if (m.length === 1) return m[0]; }
    if (from) { const m = ready.filter((b) => normPhone(b.ownerPhone) === from); if (m.length === 1) return m[0]; } // owner testing from own phone
    return null;
  }
  function validTwilio(req) {
    const token = env('TWILIO_AUTH_TOKEN');
    if (!token) return true;
    const data = Object.keys(req.body).sort().reduce((s, k) => s + k + req.body[k], PUBLIC_URL + req.originalUrl);
    const expected = crypto.createHmac('sha1', token).update(data).digest('base64');
    const got = String(req.headers['x-twilio-signature'] || '');
    return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  }

  app.post('/twilio/voice', (req, res) => {
    res.type('text/xml');
    if (!validTwilio(req)) return res.status(403).send('<Response><Hangup/></Response>');
    if (!env('DEEPGRAM_API_KEY') || !env('OPENAI_API_KEY')) {
      console.error('Missing DEEPGRAM_API_KEY or OPENAI_API_KEY');
      return res.send('<Response><Say>Sorry, this service is not available right now. Goodbye.</Say><Hangup/></Response>');
    }
    const b = findBusiness(req.body);
    console.log(`[call] To=${req.body.To} From=${req.body.From} ForwardedFrom=${req.body.ForwardedFrom || '-'} -> ${b ? b.name : 'NO MATCH'}`);
    if (!b) return res.send('<Response><Say>Sorry, we could not connect your call. Goodbye.</Say><Hangup/></Response>');
    const wsUrl = PUBLIC_URL.replace(/^http/, 'ws') + '/twilio/stream';
    const callSid = req.body.CallSid || '';
    res.send(`<Response><Connect><Stream url="${xmlEsc(wsUrl)}">
<Parameter name="businessId" value="${xmlEsc(b.id)}"/><Parameter name="callSid" value="${xmlEsc(callSid)}"/>
<Parameter name="from" value="${xmlEsc(req.body.From || '')}"/><Parameter name="sig" value="${sign(b.id + '|' + callSid)}"/>
</Stream></Connect></Response>`);
  });

  // ---------- websocket from Twilio ----------
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] !== '/twilio/stream') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => handleCall(ws));
  });

  async function llmStream(history, onText, stale) {
    const r = await fetch(`${openaiBase()}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env('OPENAI_API_KEY')}` },
      body: JSON.stringify({ model: env('LLM_MODEL', 'gpt-4o-mini'), messages: history, tools: TOOLS, temperature: 0.3, max_tokens: 300, stream: true }),
    });
    if (!r.ok) throw new Error(`LLM ${r.status} ${(await r.text()).slice(0, 200)}`);
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '', text = ''; const calls = [];
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      if (stale()) { reader.cancel().catch(() => {}); break; }
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim(); if (d === '[DONE]') continue;
        let j; try { j = JSON.parse(d); } catch { continue; }
        const delta = j.choices && j.choices[0] && j.choices[0].delta; if (!delta) continue;
        if (delta.content) { text += delta.content; onText(delta.content); }
        for (const tc of delta.tool_calls || []) {
          const c = calls[tc.index] || (calls[tc.index] = { id: '', name: '', args: '' });
          if (tc.id) c.id = tc.id;
          if (tc.function && tc.function.name) c.name += tc.function.name;
          if (tc.function && tc.function.arguments) c.args += tc.function.arguments;
        }
      }
    }
    return { text, toolCalls: calls.filter(Boolean) };
  }

  async function ttsFetch(text) {
    try {
      const r = await fetch(`${dgHttp()}/v1/speak?model=${encodeURIComponent(env('TTS_VOICE', 'aura-asteria-en'))}&encoding=mulaw&sample_rate=8000&container=none`, {
        method: 'POST', headers: { Authorization: `Token ${env('DEEPGRAM_API_KEY')}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }),
      });
      if (!r.ok) { console.error('TTS error', r.status, (await r.text()).slice(0, 200)); return null; }
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { console.error('TTS error', e.message); return null; }
  }

  function handleCall(ws) {
    let streamSid = '', biz = null, from = '', dg = null, keepAlive = null, maxTimer = null, closed = false;
    let history = [], transcript = [], pendingText = '', gen = 0, playUntil = 0, endRequested = false;
    let chain = Promise.resolve(), pend = '';
    const started = Date.now();
    const wsSend = (o) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };

    function sendAudio(buf) {
      for (let i = 0; i < buf.length; i += 800) wsSend({ event: 'media', streamSid, media: { payload: buf.subarray(i, i + 800).toString('base64') } });
      playUntil = Math.max(playUntil, Date.now()) + (buf.length / 8000) * 1000;
    }
    function speak(text, my) { // fetch audio right away, play in order
      const audioP = ttsFetch(text);
      chain = chain.then(async () => { const buf = await audioP; if (buf && my === gen) sendAudio(buf); });
    }
    function interrupt() { gen++; pend = ''; playUntil = 0; endRequested = false; wsSend({ event: 'clear', streamSid }); }
    const aiTalking = () => Date.now() < playUntil;

    function runTool(tc) {
      let args = {}; try { args = JSON.parse(tc.args || '{}'); } catch {}
      if (tc.name === 'end_call') { endRequested = true; return 'ok'; }
      if (tc.name === 'submit_order') {
        const o = { id: uid(), businessId: biz.id, at: new Date().toISOString(), kind: args.kind === 'message' ? 'message' : 'order',
          customerName: args.customer_name || '', customerPhone: args.customer_phone || from, fulfillment: args.fulfillment || '',
          items: args.items || '', total: args.total_estimate || '', notes: args.notes || '' };
        db.orders.push(o); save();
        sendMail(biz.ownerEmail, `${o.kind === 'order' ? 'New order' : 'New message'} from ${o.customerName || 'a caller'}`,
          `${o.kind === 'order' ? 'NEW ORDER' : 'NEW MESSAGE'} - ${biz.name}\n\nName: ${o.customerName}\nPhone: ${o.customerPhone}\n${o.fulfillment ? 'Type: ' + o.fulfillment + '\n' : ''}\n${o.items}\n${o.total ? '\nEstimated total: ' + o.total : ''}${o.notes ? '\nNotes: ' + o.notes : ''}\n\nDashboard: ${PUBLIC_URL}/dashboard`);
        return 'Sent to the owner successfully.';
      }
      return 'unknown tool';
    }

    async function respond() {
      const my = ++gen; endRequested = false; pend = '';
      const stale = () => my !== gen || closed;
      const takeSentences = () => {
        const re = /[.!?]\s+/g; let m;
        while ((m = re.exec(pend))) { if (m.index >= 11) { const s = pend.slice(0, m.index + 1); pend = pend.slice(m.index + m[0].length); speak(s, my); re.lastIndex = 0; } }
      };
      try {
        for (let round = 0; round < 3; round++) {
          const { text, toolCalls } = await llmStream(history, (t) => { pend += t; takeSentences(); }, stale);
          if (stale()) return;
          if (pend.trim()) { speak(pend.trim(), my); } pend = '';
          const msg = { role: 'assistant', content: text || null };
          if (toolCalls.length) msg.tool_calls = toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args || '{}' } }));
          history.push(msg);
          if (text) transcript.push('AI: ' + text);
          if (!toolCalls.length) break;
          for (const tc of toolCalls) history.push({ role: 'tool', tool_call_id: tc.id, content: runTool(tc) });
          if (endRequested) break;
        }
        await chain;
        if (!stale() && endRequested) {
          wsSend({ event: 'mark', streamSid, mark: { name: 'end' } });
          setTimeout(() => { if (!closed) ws.close(); }, 15000);
        }
      } catch (e) { console.error('respond error:', e.message); }
    }

    function onUser(text) { transcript.push('Caller: ' + text); history.push({ role: 'user', content: text }); respond(); }

    function openDeepgram() {
      const q = new URLSearchParams({ model: env('STT_MODEL', 'nova-2-phonecall'), encoding: 'mulaw', sample_rate: '8000', channels: '1',
        interim_results: 'true', endpointing: '400', utterance_end_ms: '1000', vad_events: 'true', smart_format: 'true', language: 'en-US' });
      dg = new WebSocket(`${dgWs()}/v1/listen?${q}`, { headers: { Authorization: `Token ${env('DEEPGRAM_API_KEY')}` } });
      dg.on('open', () => { keepAlive = setInterval(() => { if (dg.readyState === WebSocket.OPEN) dg.send(JSON.stringify({ type: 'KeepAlive' })); }, 8000); });
      dg.on('message', (data) => {
        let r; try { r = JSON.parse(data.toString()); } catch { return; }
        if (r.type === 'SpeechStarted') { if (aiTalking()) interrupt(); return; }
        const flush = () => { const t = pendingText.trim(); pendingText = ''; if (t) onUser(t); };
        if (r.type === 'Results') {
          const t = r.channel && r.channel.alternatives && r.channel.alternatives[0] && r.channel.alternatives[0].transcript;
          if (!t) return;
          if (aiTalking() && t.trim().length > 3) interrupt();
          if (r.is_final) pendingText += ' ' + t;
          if (r.speech_final) flush();
        } else if (r.type === 'UtteranceEnd') flush();
      });
      dg.on('error', (e) => console.error('Deepgram STT error:', e.message));
    }

    async function finish() {
      if (closed) return; closed = true; gen++;
      clearInterval(keepAlive); clearTimeout(maxTimer);
      try { if (dg) dg.close(); } catch {}
      if (!biz) return;
      const seconds = Math.round((Date.now() - started) / 1000);
      let summary = '';
      if (transcript.length) {
        try {
          const r = await fetch(`${openaiBase()}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env('OPENAI_API_KEY')}` },
            body: JSON.stringify({ model: env('LLM_MODEL', 'gpt-4o-mini'), max_tokens: 80, messages: [{ role: 'user', content: 'Summarize this phone call in one short sentence:\n' + transcript.join('\n') }] }) });
          summary = ((await r.json()).choices[0].message.content || '').trim();
        } catch {}
      }
      db.calls.push({ id: uid(), businessId: biz.id, at: new Date().toISOString(), from, seconds, summary, transcript: transcript.join('\n') });
      save();
      console.log(`[call ended] ${biz.name} ${seconds}s`);
    }

    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.event === 'start') {
        const p = m.start.customParameters || {}; streamSid = m.start.streamSid;
        biz = db.businesses.find((b) => b.id === p.businessId);
        if (!biz || sign(p.businessId + '|' + (p.callSid || '')) !== p.sig) { console.error('bad stream start'); biz = null; return ws.close(); }
        from = p.from || '';
        history = [{ role: 'system', content: buildPrompt(biz) }];
        openDeepgram();
        const greet = biz.greeting || `Thanks for calling ${biz.name}! I'm an AI assistant, and this call may be recorded. How can I help you?`;
        history.push({ role: 'assistant', content: greet }); transcript.push('AI: ' + greet);
        speak(greet, gen);
        maxTimer = setTimeout(() => ws.close(), 10 * 60 * 1000);
      } else if (m.event === 'media') {
        if (dg && dg.readyState === WebSocket.OPEN) dg.send(Buffer.from(m.media.payload, 'base64'));
      } else if (m.event === 'mark') {
        if (m.mark && m.mark.name === 'end' && endRequested) ws.close();
      } else if (m.event === 'stop') finish();
    });
    ws.on('close', finish);
    ws.on('error', () => finish());
  }
};
