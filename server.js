// Zapic AI Receptionist - prototype
// Website (signup, plans, business setup, dashboard) + our own phone-call pipeline (voice.js).
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

try { // tiny .env loader (no extra dependency)
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch (_) {}

const env = (k, d = '') => process.env[k] || d;
const PORT = env('PORT', '3000');
const PUBLIC_URL = env('PUBLIC_URL', `http://localhost:${PORT}`);

// ---------- plans ----------
const PLANS = {
  starter:  { name: 'Starter',  price: 29, minutes: 150 },
  standard: { name: 'Standard', price: 49, minutes: 400 },
  pro:      { name: 'Pro',      price: 79, minutes: 600 },
};

// ---------- tiny JSON database ----------
const DATA_DIR = env('DATA_DIR', path.join(__dirname, 'data'));
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { users: [], businesses: [], orders: [], calls: [], sessions: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (_) {}
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
const uid = () => crypto.randomBytes(8).toString('hex');

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const digits = (s) => String(s || '').replace(/\D/g, '');
const normPhone = (s) => digits(s).slice(-10); // compare US numbers by last 10 digits
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
const checkPw = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex'), b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

let transporter = null;
if (env('SMTP_USER')) {
  transporter = nodemailer.createTransport({
    host: env('SMTP_HOST', 'smtp.gmail.com'),
    port: Number(env('SMTP_PORT', '465')),
    secure: Number(env('SMTP_PORT', '465')) === 465,
    auth: { user: env('SMTP_USER'), pass: env('SMTP_PASS') },
  });
}
async function sendMail(to, subject, text) {
  if (!to) return;
  if (!transporter) { console.log(`[email not configured] To: ${to}\nSubject: ${subject}\n${text}\n`); return; }
  try { await transporter.sendMail({ from: env('MAIL_FROM', env('SMTP_USER')), to, subject, text }); }
  catch (e) { console.error('email failed:', e.message); }
}

// ---------- app + sessions ----------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1)); });
  return out;
}
app.use((req, res, next) => {
  const sid = parseCookies(req).sid;
  req.user = sid && db.sessions[sid] ? db.users.find((u) => u.id === db.sessions[sid]) : null;
  next();
});
function login(res, user) {
  const sid = crypto.randomBytes(24).toString('hex');
  db.sessions[sid] = user.id; save();
  const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`);
}
const requireUser = (req, res, next) => (req.user ? next() : res.redirect('/login'));
const myBiz = (req) => db.businesses.find((b) => b.userId === req.user.id);

// ---------- page layout ----------
const css = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7fb;color:#1c2333}
a{color:#4338ca}header{background:#fff;border-bottom:1px solid #e5e7ee;padding:14px 24px;display:flex;justify-content:space-between;align-items:center}
header b{font-size:18px}nav a{margin-left:16px;text-decoration:none;font-weight:500}
main{max-width:860px;margin:28px auto;padding:0 18px}.card{background:#fff;border:1px solid #e5e7ee;border-radius:12px;padding:22px;margin-bottom:18px}
h1{margin:0 0 6px;font-size:26px}h2{margin:0 0 10px;font-size:19px}p.sub{color:#5b6478;margin-top:0}
label{display:block;font-weight:600;margin:14px 0 4px;font-size:14px}input,textarea,select{width:100%;padding:10px;border:1px solid #cdd2de;border-radius:8px;font:inherit;background:#fff}
textarea{min-height:120px}small{color:#6b7385}button,.btn{background:#4338ca;color:#fff;border:0;padding:11px 18px;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block;margin-top:16px}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}.plan{border:2px solid #e5e7ee;border-radius:12px;padding:18px;background:#fff}
.plan.sel{border-color:#4338ca}.price{font-size:30px;font-weight:700}.err{background:#fee2e2;color:#991b1b;padding:10px;border-radius:8px;margin-bottom:12px}
.ok{background:#dcfce7;color:#166534;padding:10px;border-radius:8px;margin-bottom:12px}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px;border-bottom:1px solid #eef0f5;font-size:14px;vertical-align:top}
.bar{height:10px;background:#e5e7ee;border-radius:6px;overflow:hidden}.bar i{display:block;height:100%;background:#4338ca}pre{white-space:pre-wrap;background:#f1f2f8;padding:10px;border-radius:8px;font-size:13px}
`;
function page(req, title, body) {
  const nav = req.user
    ? `<a href="/dashboard">Dashboard</a><a href="/setup">Setup</a><a href="/plans">Plan</a><a href="/logout">Log out</a>`
    : `<a href="/login">Log in</a><a href="/signup">Sign up</a>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} - Zapic AI Receptionist</title><style>${css}</style></head><body><header><b>📞 Zapic AI Receptionist</b><nav>${nav}</nav></header><main>${body}</main></body></html>`;
}

// ---------- public pages ----------
app.get('/', (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.send(page(req, 'Home', `
  <div class="card"><h1>Never miss a call or an order again.</h1>
  <p class="sub">When you're busy, our AI answers your phone, tells callers about your business, takes orders and messages, and sends them straight to you.</p>
  <a class="btn" href="/signup">Get started</a></div>
  <div class="card"><h2>How it works</h2><ol>
  <li>Create an account and pick a plan</li><li>Enter your business info, menu and how you want the AI to talk</li>
  <li>Forward your missed calls to your AI line (we show you how)</li><li>Get every order by email, with call transcripts in your dashboard</li></ol></div>
  <div class="plans">${Object.values(PLANS).map((p) => `<div class="plan"><b>${p.name}</b><div class="price">$${p.price}<small>/mo</small></div><small>${p.minutes} AI minutes included</small></div>`).join('')}</div>`));
});

app.get('/signup', (req, res) => res.send(page(req, 'Sign up', authForm('Create your account', '/signup', req.query.err))));
app.post('/signup', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email) || pw.length < 8) return res.redirect('/signup?err=' + encodeURIComponent('Enter a valid email and a password of at least 8 characters.'));
  if (db.users.find((u) => u.email === email)) return res.redirect('/signup?err=' + encodeURIComponent('That email already has an account. Log in instead.'));
  const user = { id: uid(), email, pw: hashPw(pw), createdAt: new Date().toISOString() };
  db.users.push(user); save(); login(res, user); res.redirect('/plans');
});
app.get('/login', (req, res) => res.send(page(req, 'Log in', authForm('Log in', '/login', req.query.err))));
app.post('/login', (req, res) => {
  const user = db.users.find((u) => u.email === String(req.body.email || '').trim().toLowerCase());
  if (!user || !checkPw(String(req.body.password || ''), user.pw)) return res.redirect('/login?err=' + encodeURIComponent('Wrong email or password.'));
  login(res, user); res.redirect('/dashboard');
});
app.get('/logout', (req, res) => {
  const sid = parseCookies(req).sid; if (sid) { delete db.sessions[sid]; save(); }
  res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0'); res.redirect('/');
});
function authForm(title, action, err) {
  return `<div class="card" style="max-width:420px;margin:auto"><h1>${title}</h1>${err ? `<div class="err">${esc(err)}</div>` : ''}
  <form method="post" action="${action}"><label>Email</label><input name="email" type="email" required>
  <label>Password</label><input name="password" type="password" required minlength="8"><button>${title}</button></form></div>`;
}

// ---------- plans ----------
app.get('/plans', requireUser, (req, res) => {
  const biz = myBiz(req);
  res.send(page(req, 'Choose a plan', `<h1>Choose your plan</h1><p class="sub">Free trial during testing. Billing (Stripe) gets added later.</p>
  <form method="post" action="/plans"><div class="plans">${Object.entries(PLANS).map(([k, p]) => `
  <label class="plan ${biz && biz.plan === k ? 'sel' : ''}" style="cursor:pointer;margin:0"><input type="radio" name="plan" value="${k}" ${(biz ? biz.plan : 'standard') === k ? 'checked' : ''} style="width:auto"> <b>${p.name}</b>
  <div class="price">$${p.price}<small>/mo</small></div><small>${p.minutes} AI minutes per month</small></label>`).join('')}</div>
  <button>Continue</button></form>`));
});
app.post('/plans', requireUser, (req, res) => {
  const plan = PLANS[req.body.plan] ? req.body.plan : 'standard';
  let biz = myBiz(req);
  if (!biz) {
    biz = { id: uid(), userId: req.user.id, name: '', type: 'restaurant', ownerPhone: '', ownerEmail: req.user.email, aiNumber: '',
      greeting: '', instructions: '', hours: '', address: '', menu: '', active: true, createdAt: new Date().toISOString() };
    db.businesses.push(biz);
  }
  biz.plan = plan; save(); res.redirect('/setup');
});

// ---------- business setup ----------
app.get('/setup', requireUser, (req, res) => {
  const b = myBiz(req); if (!b) return res.redirect('/plans');
  const f = (k) => esc(b[k]);
  res.send(page(req, 'Setup', `<h1>Set up your AI receptionist</h1><p class="sub">Tell the AI about your business and how you want it to talk. Changes apply to the very next call.</p>
  ${req.query.saved ? '<div class="ok">Saved.</div>' : ''}
  <form method="post" action="/setup" class="card">
  <label>Business name</label><input name="name" value="${f('name')}" required>
  <label>Business type</label><select name="type">${['restaurant', 'salon', 'auto shop', 'other'].map((t) => `<option ${b.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select>
  <label>Your business phone number (the one customers call)</label><input name="ownerPhone" value="${f('ownerPhone')}" placeholder="(253) 555-0123" required>
  <label>Where should orders and messages be emailed?</label><input name="ownerEmail" type="email" value="${f('ownerEmail')}" required>
  <label>Address</label><input name="address" value="${f('address')}">
  <label>Opening hours</label><textarea name="hours" style="min-height:70px" placeholder="Mon-Sat 11am-9pm, Sun closed">${f('hours')}</textarea>
  <label>Menu / products / services with prices</label><textarea name="menu" style="min-height:220px" placeholder="Chicken Biryani - $14&#10;Garlic Naan - $3&#10;...">${f('menu')}</textarea>
  <label>Greeting (what the AI says first)</label><input name="greeting" value="${f('greeting')}" placeholder="Thanks for calling Spice Garden! I'm the AI assistant. How can I help?">
  <label>How should the AI talk and behave?</label><textarea name="instructions" placeholder="Friendly and short. Pickup only, ready in 20 minutes. No delivery. Never offer discounts. Spanish is fine if the caller prefers it.">${f('instructions')}</textarea>
  <button>Save</button></form>`));
});
app.post('/setup', requireUser, (req, res) => {
  const b = myBiz(req); if (!b) return res.redirect('/plans');
  for (const k of ['name', 'type', 'ownerPhone', 'ownerEmail', 'address', 'hours', 'menu', 'greeting', 'instructions']) b[k] = String(req.body[k] || '').slice(0, 8000).trim();
  save(); res.redirect('/setup?saved=1');
});

// ---------- dashboard ----------
app.get('/dashboard', requireUser, (req, res) => {
  const b = myBiz(req); if (!b) return res.redirect('/plans');
  const plan = PLANS[b.plan] || PLANS.standard;
  const month = new Date().toISOString().slice(0, 7);
  const calls = db.calls.filter((c) => c.businessId === b.id).sort((x, y) => y.at.localeCompare(x.at));
  const used = Math.ceil(calls.filter((c) => c.at.startsWith(month)).reduce((s, c) => s + (c.seconds || 0), 0) / 60);
  const orders = db.orders.filter((o) => o.businessId === b.id).sort((x, y) => y.at.localeCompare(x.at));
  const pct = Math.min(100, Math.round((used / plan.minutes) * 100));
  const line = b.aiNumber || env('SHARED_AI_NUMBER');
  const fwd = line
    ? `<p>Forward your missed calls to <b>${esc(line)}</b>. Typical codes (they vary by carrier, so confirm with yours):</p>
       <pre>AT&amp;T / T-Mobile - when busy:      **67*${esc(digits(line))}#
AT&amp;T / T-Mobile - no answer:      **61*${esc(digits(line))}#
Verizon - no answer:             *71${esc(digits(line))}
Verizon - busy:                  *90${esc(digits(line))}
Turn off: ##67#  ##61#  (Verizon: *73 / *91)</pre>`
    : `<p>We're assigning your AI phone line. You'll get an email when it's ready, and it will show here.</p>`;
  res.send(page(req, 'Dashboard', `<h1>${esc(b.name || 'Your business')}</h1><p class="sub">${esc(plan.name)} plan - ${plan.minutes} minutes/month</p>
  ${!b.name || !b.menu ? '<div class="err">Finish your <a href="/setup">setup</a> so the AI knows your business.</div>' : ''}
  <div class="card"><h2>Minutes used this month: ${used} / ${plan.minutes}</h2><div class="bar"><i style="width:${pct}%"></i></div></div>
  <div class="card"><h2>Your AI line</h2>${fwd}</div>
  <div class="card"><h2>Orders &amp; messages</h2>${orders.length ? `<table><tr><th>When</th><th>Type</th><th>Customer</th><th>Details</th></tr>${orders.slice(0, 50).map((o) => `<tr><td>${esc(new Date(o.at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))}</td><td>${esc(o.kind)}</td><td>${esc(o.customerName)}<br><small>${esc(o.customerPhone)}</small></td><td>${esc(o.items)}${o.total ? `<br><b>${esc(o.total)}</b>` : ''}${o.notes ? `<br><small>${esc(o.notes)}</small>` : ''}</td></tr>`).join('')}</table>` : '<p>No orders yet.</p>'}</div>
  <div class="card"><h2>Recent calls</h2>${calls.length ? `<table><tr><th>When</th><th>From</th><th>Length</th><th>Summary</th></tr>${calls.slice(0, 30).map((c) => `<tr><td>${esc(new Date(c.at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))}</td><td>${esc(c.from)}</td><td>${Math.ceil((c.seconds || 0) / 60)} min</td><td>${esc(c.summary)}<details><summary>Transcript</summary><pre>${esc(c.transcript)}</pre></details></td></tr>`).join('')}</table>` : '<p>No calls yet.</p>'}</div>`));
});

// ---------- admin (you) ----------
function adminAuth(req, res, next) {
  const [u, p] = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString().split(':');
  if (u && p && safeEq(u, env('ADMIN_USER', 'admin')) && safeEq(p, env('ADMIN_PASSWORD', 'change-me'))) return next();
  res.set('WWW-Authenticate', 'Basic realm="admin"').status(401).send('Login required');
}
app.get('/admin', adminAuth, (req, res) => {
  res.send(page(req, 'Admin', `<h1>Admin</h1><div class="card"><table><tr><th>Business</th><th>Account</th><th>Plan</th><th>Their number</th><th>AI line assigned</th></tr>
  ${db.businesses.map((b) => { const u = db.users.find((x) => x.id === b.userId); return `<tr><td>${esc(b.name || '(not set up)')}</td><td>${esc(u && u.email)}</td><td>${esc(b.plan)}</td><td>${esc(b.ownerPhone)}</td>
  <td><form method="post" action="/admin/assign" style="display:flex;gap:6px"><input type="hidden" name="id" value="${b.id}"><input name="aiNumber" value="${esc(b.aiNumber)}" placeholder="+12065550123"><button style="margin:0">Save</button></form></td></tr>`; }).join('')}</table></div>
  <p class="sub">Optional. If you leave a business's box empty, it uses the shared line (SHARED_AI_NUMBER in your settings) and is recognised by the number that forwards the call. Give a customer their own Twilio number here if forwarding doesn't pass their number through.</p>`));
});
app.post('/admin/assign', adminAuth, async (req, res) => {
  const b = db.businesses.find((x) => x.id === req.body.id);
  if (b) {
    const was = b.aiNumber; b.aiNumber = String(req.body.aiNumber || '').trim(); save();
    if (b.aiNumber && b.aiNumber !== was) await sendMail(b.ownerEmail, 'Your AI phone line is ready', `Your AI line is ${b.aiNumber}. Log in to your dashboard for call-forwarding instructions: ${PUBLIC_URL}/dashboard`);
  }
  res.redirect('/admin');
});

// ---------- phone calls (Twilio + Deepgram + OpenAI) ----------
app.get('/health', (req, res) => res.send('ok'));
const server = app.listen(PORT, () => console.log(`Zapic AI Receptionist running on ${PUBLIC_URL} (port ${PORT})`));
require('./voice')({ app, server, db, save, uid, env, normPhone, sendMail, PUBLIC_URL });
