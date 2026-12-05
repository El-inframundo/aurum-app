const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const T = (s, st = 200) => new Response(s, { status: st });

async function hmac(keyBytes, msg) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}

async function verify(initData, token) {
  if (!initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac(enc.encode(token), 'WebAppData');
  if (hex(await hmac(secret, dcs)) !== hash) return null;
  if (Date.now() / 1000 - (+p.get('auth_date') || 0) > 86400) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}

const UP = { pick: { b: 120, m: 1.65, c: 'tap_lvl' }, crew: { b: 220, m: 1.75, c: 'en_lvl' },
             drill: { b: 480, m: 1.85, c: 'auto_lvl' }, lamp: { b: 340, m: 1.7, c: 'lamp_lvl' } };
const TASKS = { t1: 2500, t2: 10000, t3: 1000 };
const maxEn = u => 500 + (u.en_lvl - 1) * 250;
const perTap = u => 5 + (u.tap_lvl - 1) * 3;
const regenMs = u => 1500 / (1 + (u.lamp_lvl - 1) * 0.5);

function settle(u) {
  const now = Date.now(), last = u.last_tap || now;
  const gained = Math.floor((now - last) / regenMs(u));
  if (gained > 0) { u.energy = Math.min(maxEn(u), u.energy + gained); u.last_tap = last + gained * regenMs(u); }
  return u;
}

const out = u => ({ gold: u.gold, energy: Math.floor(u.energy), maxEnergy: maxEn(u), perTap: perTap(u),
  auto: u.auto_lvl * 2, taps: u.taps, friends: u.friends, wallet: u.wallet,
  claimed: u.claimed ? u.claimed.split(',').filter(Boolean) : [],
  levels: { pick: u.tap_lvl, crew: u.en_lvl, drill: u.auto_lvl, lamp: u.lamp_lvl } });

const save = (env, u) => env.DB.prepare(
  'UPDATE users SET gold=?,energy=?,tap_lvl=?,en_lvl=?,auto_lvl=?,lamp_lvl=?,taps=?,wallet=?,claimed=?,last_tap=? WHERE tg_id=?'
).bind(u.gold, u.energy, u.tap_lvl, u.en_lvl, u.auto_lvl, u.lamp_lvl, u.taps, u.wallet, u.claimed || '', u.last_tap || Date.now(), u.tg_id).run();

async function api(request, env, path) {
  const user = await verify(request.headers.get('X-Init-Data'), env.BOT_TOKEN);
  if (!user) return J({ error: 'auth' }, 401);

  let u = await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(user.id).first();
  if (!u) {
    await env.DB.prepare('INSERT INTO users (tg_id,username,created_at,last_tap) VALUES (?,?,?,?)')
      .bind(user.id, user.username || '', Date.now(), Date.now()).run();
    u = await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(user.id).first();
  }
  settle(u);

  if (path === 'state') return J(out(u));

  if (path === 'tap' && request.method === 'POST') {
    const { n } = await request.json().catch(() => ({ n: 0 }));
    const allowed = Math.min(Math.max(0, Math.min(Math.floor(n) || 0, 80)), Math.floor(u.energy));
    u.gold += allowed * perTap(u); u.energy -= allowed; u.taps += allowed;
    await save(env, u); return J(out(u));
  }

  if (path === 'buy' && request.method === 'POST') {
    const { id } = await request.json().catch(() => ({}));
    const up = UP[id]; if (!up) return J({ error: 'id' }, 400);
    const cost = Math.floor(up.b * Math.pow(up.m, u[up.c] - 1));
    if (u.gold < cost) return J({ error: 'gold' }, 400);
    u.gold -= cost; u[up.c] += 1;
    if (id === 'crew') u.energy = maxEn(u);
    await save(env, u); return J(out(u));
  }

  if (path === 'claim' && request.method === 'POST') {
    const { id } = await request.json().catch(() => ({}));
    if (!TASKS[id]) return J({ error: 'id' }, 400);
    const list = u.claimed ? u.claimed.split(',').filter(Boolean) : [];
    if (list.includes(id)) return J({ error: 'done' }, 400);
    list.push(id); u.claimed = list.join(','); u.gold += TASKS[id];
    await save(env, u); return J(out(u));
  }

  if (path === 'wallet' && request.method === 'POST') {
    const { addr } = await request.json().catch(() => ({}));
    if (!/^[EU]Q[A-Za-z0-9_-]{40,46}$/.test(addr || '')) return J({ error: 'addr' }, 400);
    u.wallet = addr; await save(env, u); return J(out(u));
  }

  if (path === 'withdraw' && request.method === 'POST') {
    if (!u.wallet || u.gold < 100000) return J({ error: 'min' }, 400);
    const amt = u.gold; u.gold = 0;
    await env.DB.prepare('INSERT INTO withdrawals (tg_id,amount,addr,created_at) VALUES (?,?,?,?)')
      .bind(u.tg_id, amt, u.wallet, Date.now()).run();
    await save(env, u); return J(out(u));
  }

  return J({ error: 'not found' }, 404);
}

const tgCall = (t, m, body) => fetch(`https://api.telegram.org/bot${t}/${m}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function tg(request, env, secret) {
  if (secret !== env.WEBHOOK_SECRET) return T('bad secret', 401);
  if (request.method === 'GET') return T('webhook alive');

  const upd = await request.json().catch(() => ({}));
  const msg = upd.message;
  if (!msg || !msg.text) return T('ok');

  if (msg.text === '/rules') {
    await tgCall(env.BOT_TOKEN, 'sendMessage', { chat_id: msg.chat.id,
      text: 'Minimum 100,000 AU (~0.5 TON). Platform fee 0%. Network fee ~0.01 TON, paid by you to the chain. Manual review under 48h. Rejected payouts return the gold with the reason stated.' });
    return T('ok');
  }

  if (!msg.text.startsWith('/start')) return T('ok');

  const ref = (msg.text.split(' ')[1] || '').replace('r_', '');
  const id = msg.from.id;
  const exists = await env.DB.prepare('SELECT 1 FROM users WHERE tg_id=?').bind(id).first();
  if (!exists) {
    await env.DB.prepare('INSERT INTO users (tg_id,username,ref_by,created_at,last_tap) VALUES (?,?,?,?,?)')
      .bind(id, msg.from.username || '', ref ? +ref : null, Date.now(), Date.now()).run();
    if (ref && +ref) await env.DB.prepare('UPDATE users SET friends=friends+1 WHERE tg_id=?').bind(+ref).run();
  }

  await tgCall(env.BOT_TOKEN, 'sendMessage', {
    chat_id: msg.chat.id, parse_mode: 'HTML',
    text: 'Welcome to <b>Aurum</b>.\n\nThis is a game, not real mining — no phone hashes anything. You tap, you buy gear, your rate goes up.\n\nAt 100,000 AU you can withdraw about 0.5 TON. The rate is fixed and published: 200,000 AU = 1 TON. Platform fee 0%.\n\nRead the rules with /rules before you start.',
    reply_markup: { inline_keyboard: [[{ text: 'Open Aurum', web_app: { url: env.APP_URL } }]] }
  });
  return T('ok');
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/')) return api(request, env, path.slice(5));
    if (path.startsWith('/tg/')) return tg(request, env, path.slice(4));
    return env.ASSETS.fetch(request);
  }
};