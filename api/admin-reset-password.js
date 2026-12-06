// Vercel Serverless Function: /api/admin-reset-password
// Syncs Supabase Auth password so the same id/password works on new browsers/devices.
// Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (and SUPABASE_ANON_KEY for caller verification)

const crypto = require('crypto');

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}
function hex(buf) { return Buffer.from(buf).toString('hex'); }
async function pbkdf2Verify(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  if (stored.startsWith('pbkdf2$')) {
    const [, iterStr, saltHex, hashHex] = stored.split('$');
    const iterations = Number(iterStr) || 100000;
    const salt = Buffer.from(saltHex, 'hex');
    const dk = await new Promise((resolve, reject) => {
      crypto.pbkdf2(String(password), salt, iterations, 32, 'sha256', (e, d) => e ? reject(e) : resolve(d));
    });
    return hex(dk) === hashHex;
  }
  if (stored.startsWith('simple$')) {
    const [, salt, h] = stored.split('$');
    let x = 5381; const text = salt + String(password);
    for (let i = 0; i < text.length; i++) x = ((x << 5) + x + text.charCodeAt(i)) >>> 0;
    return x.toString(16).padStart(8, '0') === h;
  }
  try { return Buffer.from(String(password)).toString('base64') === stored; } catch { return false; }
}
async function supa(path, { method='GET', headers={}, body, serviceKey, bearer }) {
  const url = process.env.SUPABASE_URL.replace(/\/$/, '') + path;
  const res = await fetch(url, {
    method,
    headers: { apikey: serviceKey, Authorization: 'Bearer ' + (bearer || serviceKey), 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: res.ok, status: res.status, data };
}
async function findUserByUsername(serviceKey, username) {
  const q = encodeURIComponent(String(username || '').trim());
  const r = await supa('/rest/v1/users?select=id,username,email,auth_id,password_hash,status&username=ilike.' + q, { serviceKey });
  if (!r.ok || !Array.isArray(r.data)) return null;
  return r.data[0] || null;
}
async function findAuthUserByEmail(serviceKey, email) {
  if (!email) return null;
  const r = await supa('/auth/v1/admin/users?page=1&per_page=200', { serviceKey });
  if (!r.ok) return null;
  const users = Array.isArray(r.data?.users) ? r.data.users : (Array.isArray(r.data) ? r.data : []);
  return users.find(u => String(u.email || '').toLowerCase() === String(email).toLowerCase()) || null;
}
async function ensureAuthUser(serviceKey, appUser, password) {
  let authId = appUser.auth_id || null;
  if (authId) {
    const up = await supa('/auth/v1/admin/users/' + encodeURIComponent(authId), { method: 'PUT', serviceKey, body: { password: String(password), email_confirm: true } });
    if (up.ok) return { ok: true, authId };
  }
  const byEmail = await findAuthUserByEmail(serviceKey, appUser.email);
  if (byEmail?.id) {
    const up = await supa('/auth/v1/admin/users/' + encodeURIComponent(byEmail.id), { method: 'PUT', serviceKey, body: { password: String(password), email_confirm: true } });
    if (!up.ok) return { ok: false, error: up.data?.msg || up.data?.message || 'Auth password update failed' };
    await supa('/rest/v1/users?id=eq.' + encodeURIComponent(appUser.id), { method: 'PATCH', serviceKey, body: { auth_id: byEmail.id } });
    return { ok: true, authId: byEmail.id };
  }
  if (!appUser.email) return { ok: false, error: '사용자 이메일이 없어 Supabase Auth 계정을 만들 수 없습니다.' };
  const created = await supa('/auth/v1/admin/users', { method: 'POST', serviceKey, body: { email: appUser.email, password: String(password), email_confirm: true, user_metadata: { username: appUser.username } } });
  if (!created.ok) return { ok: false, error: created.data?.msg || created.data?.message || 'Auth user create failed' };
  const newId = created.data?.id;
  if (newId) await supa('/rest/v1/users?id=eq.' + encodeURIComponent(appUser.id), { method: 'PATCH', serviceKey, body: { auth_id: newId } });
  return { ok: true, authId: newId || null };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = process.env.SUPABASE_URL;
  if (!serviceKey || !url) return json(res, 500, { error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다.' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const action = body.action;
  try {
    if (action === 'sync_after_fallback') {
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) return json(res, 400, { error: 'username/password required' });
      const appUser = await findUserByUsername(serviceKey, username);
      if (!appUser) return json(res, 404, { error: 'user not found' });
      if (appUser.status !== 'active') return json(res, 403, { error: 'inactive user' });
      const ok = await pbkdf2Verify(password, appUser.password_hash);
      if (!ok) return json(res, 403, { error: 'password mismatch' });
      const r = await ensureAuthUser(serviceKey, appUser, password);
      if (!r.ok) return json(res, 500, { error: r.error });
      return json(res, 200, { ok: true, synced: true, authId: r.authId || null });
    }
    if (action === 'admin_reset') {
      const authz = req.headers.authorization || '';
      const token = authz.startsWith('Bearer ') ? authz.slice(7) : '';
      if (!token) return json(res, 401, { error: 'admin session required' });
      const callerRes = await supa('/auth/v1/user', { serviceKey, bearer: token, headers: { apikey: process.env.SUPABASE_ANON_KEY || serviceKey } });
      if (!callerRes.ok) return json(res, 401, { error: 'invalid session' });
      const callerAuthId = callerRes.data?.id;
      const callerRow = await supa('/rest/v1/users?select=id,role,status,auth_id&auth_id=eq.' + encodeURIComponent(callerAuthId || ''), { serviceKey });
      const caller = Array.isArray(callerRow.data) ? callerRow.data[0] : null;
      if (!caller || !['admin', 'manager'].includes(caller.role) || caller.status !== 'active') return json(res, 403, { error: 'admin/manager only' });
      const username = String(body.username || '').trim();
      const newPassword = String(body.newPassword || '');
      if (!username || newPassword.length < 4) return json(res, 400, { error: 'username/newPassword required' });
      const appUser = await findUserByUsername(serviceKey, username);
      if (!appUser) return json(res, 404, { error: 'user not found' });
      const r = await ensureAuthUser(serviceKey, appUser, newPassword);
      if (!r.ok) return json(res, 500, { error: r.error });
      return json(res, 200, { ok: true, synced: true, authId: r.authId || null });
    }
    return json(res, 400, { error: 'unknown action' });
  } catch (e) {
    return json(res, 500, { error: e.message || String(e) });
  }
};
