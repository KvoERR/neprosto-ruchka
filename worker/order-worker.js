const ALLOWED_ORIGINS = [
  'https://neprostoruchka.ru',
  'https://www.neprostoruchka.ru',
  'https://kvoerr.github.io'
];

const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60 * 1000;
const hits = new Map();

function corsHeaders(origin, env) {
  const allowed = isAllowedOrigin(origin, env) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function isAllowedOrigin(origin, env) {
  if (env.ALLOW_ANY_ORIGIN === 'true') return true;
  return ALLOWED_ORIGINS.includes(origin);
}

function json(body, status, origin, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders(origin, env))
  });
}

function allowRequest(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_LIMIT) {
    hits.set(ip, list);
    return false;
  }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return true;
}

function formatOrder(data) {
  const lines = ['Заказ с сайта'];
  if (data.corp) lines.push('Корпус: ' + data.corp);
  if (data.color) lines.push('Цвет: ' + data.color);
  if (data.funcs) lines.push('Функции: ' + data.funcs);
  if (data.total) lines.push('Итого: ' + data.total + ' ₽');
  if (data.contact) lines.push('Контакт: ' + data.contact);
  return lines.join('\n');
}

function parseImage(image) {
  if (typeof image !== 'string') return null;
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(image);
  if (!match) return null;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { type: match[1], blob: new Blob([bytes], { type: match[1] }) };
  } catch (_) {
    return null;
  }
}

async function callTelegram(env, method, body) {
  const res = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_TOKEN + '/' + method, {
    method: 'POST',
    body
  });
  let data = null;
  try { data = await res.json(); } catch (_) { }
  return { ok: res.ok && data && data.ok === true, data };
}

async function sendOrder(env, text, image) {
  const pic = parseImage(image);
  if (pic) {
    const form = new FormData();
    form.append('chat_id', env.TELEGRAM_CHAT_ID);
    form.append('caption', text);
    form.append('photo', pic.blob, 'order.jpg');
    const photo = await callTelegram(env, 'sendPhoto', form);
    if (photo.ok) return { ok: true };
  }
  const plain = new URLSearchParams({ chat_id: env.TELEGRAM_CHAT_ID, text: text, disable_web_page_preview: 'true' });
  const msg = await callTelegram(env, 'sendMessage', plain);
  if (msg.ok) return { ok: true };
  return { ok: false, error: (msg.data && msg.data.description) || 'telegram error' };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }

    if (request.method === 'GET' && url.pathname === '/chat-id') {
      if (!env.DEBUG_KEY || url.searchParams.get('key') !== env.DEBUG_KEY) {
        return json({ ok: false, error: 'forbidden' }, 403, origin, env);
      }
      const res = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_TOKEN + '/getUpdates');
      const data = await res.json();
      const ids = (data.result || [])
        .map(u => (u.message && u.message.chat) || (u.my_chat_member && u.my_chat_member.chat))
        .filter(Boolean)
        .map(c => ({ id: c.id, name: c.username || c.first_name || c.title || '' }));
      return json({ ok: true, chats: ids }, 200, origin, env);
    }

    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method not allowed' }, 405, origin, env);
    }

    if (!isAllowedOrigin(origin, env)) {
      return json({ ok: false, error: 'origin not allowed' }, 403, origin, env);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!allowRequest(ip)) {
      return json({ ok: false, error: 'too many requests' }, 429, origin, env);
    }

    let data;
    try {
      data = await request.json();
    } catch (_) {
      return json({ ok: false, error: 'bad json' }, 400, origin, env);
    }

    if (data.hp) {
      return json({ ok: true }, 200, origin, env);
    }

    const contact = String(data.contact || '').trim().slice(0, 200);
    if (!contact) {
      return json({ ok: false, error: 'contact required' }, 400, origin, env);
    }

    if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT_ID) {
      return json({ ok: false, error: 'not configured' }, 500, origin, env);
    }

    const text = formatOrder({
      corp: String(data.corp || '').slice(0, 100),
      color: String(data.color || '').slice(0, 100),
      funcs: String(data.funcs || '').slice(0, 300),
      total: String(data.total || '').slice(0, 20),
      contact: contact
    });

    try {
      const result = await sendOrder(env, text, data.image);
      if (!result.ok) return json({ ok: false, error: result.error }, 502, origin, env);
      return json({ ok: true }, 200, origin, env);
    } catch (err) {
      return json({ ok: false, error: String(err && err.message || err) }, 500, origin, env);
    }
  }
};
