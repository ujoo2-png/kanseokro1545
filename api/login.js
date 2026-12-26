// Vercel Serverless Function: /api/login
// 서버 경유 로그인: 아이디->이메일 해석, Supabase Auth 검증, 브루트포스 차단, login_logs 기록/알림
// Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Optional env: SUPABASE_ANON_KEY, LOGIN_ALERT_WEBHOOK_URL, LOGIN_ALERT_EMAIL, LOGIN_ALERT_FROM

const WINDOW_MIN = 5;
const MAX_FAILS = 5;

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}
function getIp(req) {
  const h = req.headers || {};
  const xff = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || String(h['x-real-ip'] || '').trim() || '';
}
function getCountry(req) {
  const h = req.headers || {};
  return String(h['x-vercel-ip-country'] || h['cf-ipcountry'] || '').trim().toUpperCase();
}
function getUa(req) { return String((req.headers || {})['user-agent'] || '').slice(0, 300); }
async function supa(path, { method='GET', headers={}, body, serviceKey, bearer, prefer } = {}) {
  const url = process.env.SUPABASE_URL.replace(/\/$/, '') + path;
  const res = await fetch(url, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: 'Bearer ' + (bearer || serviceKey),
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: res.ok, status: res.status, data, text };
}
async function findUserByUsername(serviceKey, username) {
  const q = encodeURIComponent(String(username || '').trim().toLowerCase());
  const r = await supa('/rest/v1/users?select=id,username,name,email,phone,role,unit_id,status,created_at,auth_id,must_change_password,last_password_change&username=ilike.' + q, { serviceKey });
  if (!r.ok || !Array.isArray(r.data)) return null;
  return r.data.find(u => String(u.username||'').toLowerCase() === String(username||'').trim().toLowerCase()) || r.data[0] || null;
}
async function recentFailures(serviceKey, username, ip) {
  const since = new Date(Date.now() - WINDOW_MIN * 60 * 1000).toISOString();
  const userQ = encodeURIComponent(String(username||'').trim().toLowerCase());
  const ipQ = encodeURIComponent(ip || '');
  const filters = [];
  filters.push(`username=ilike.${userQ}`);
  if (ip) filters.push(`ip=eq.${ipQ}`);
  // PostgREST OR filter
  const or = ip ? `(username.ilike.${userQ},ip.eq.${ipQ})` : `(username.ilike.${userQ})`;
  const r = await supa('/rest/v1/login_logs?select=id,created_at,username,ip,result&result=eq.fail&created_at=gte.' + encodeURIComponent(since) + '&or=' + encodeURIComponent(or) + '&order=created_at.desc&limit=20', { serviceKey });
  const rows = (r.ok && Array.isArray(r.data)) ? r.data : [];
  return rows;
}
function remainingMinutes(rows) {
  if (rows.length < MAX_FAILS) return 0;
  // block until WINDOW_MIN after the MAX_FAILS-th most recent failure (index MAX_FAILS-1 in desc)
  const ref = rows[Math.min(rows.length, MAX_FAILS) - 1] || rows[rows.length - 1];
  const until = new Date(ref.created_at).getTime() + WINDOW_MIN * 60 * 1000;
  const remMs = until - Date.now();
  return remMs > 0 ? Math.ceil(remMs / 60000) : 0;
}
async function writeLog(serviceKey, row) {
  try { await supa('/rest/v1/login_logs', { method: 'POST', serviceKey, body: row, prefer: 'return=minimal' }); } catch (e) { /* ignore */ }
}
async function sendAlert(text) {
  const webhook = process.env.LOGIN_ALERT_WEBHOOK_URL;
  const emailTo = process.env.LOGIN_ALERT_EMAIL;
  const from = process.env.LOGIN_ALERT_FROM || 'no-reply@kanseokro1545.local';
  const tasks = [];
  if (webhook) {
    tasks.push(fetch(webhook, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ text, content: text }) }).catch(()=>{}));
  }
  if (emailTo && process.env.RESEND_API_KEY) {
    tasks.push(fetch('https://api.resend.com/emails', {
      method:'POST',
      headers:{ 'Authorization':'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type':'application/json' },
      body: JSON.stringify({ from, to: [emailTo], subject: '[kanseokro1545] 로그인 보안 알림', text })
    }).catch(()=>{}));
  }
  if (tasks.length) await Promise.all(tasks);
}
async function hasSeenIpOrUa(serviceKey, username, ip, ua) {
  if (!ip && !ua) return true;
  const userQ = encodeURIComponent(String(username||'').trim().toLowerCase());
  // Look for any previous success for same username
  const r = await supa('/rest/v1/login_logs?select=ip,user_agent,created_at&result=eq.success&username=ilike.' + userQ + '&order=created_at.desc&limit=50', { serviceKey });
  const rows = (r.ok && Array.isArray(r.data)) ? r.data : [];
  if (!rows.length) return false; // first success ever
  return rows.some(row => (ip && String(row.ip||'') === ip) || (ua && String(row.user_agent||'').slice(0,80) === String(ua||'').slice(0,80)));
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = process.env.SUPABASE_URL;
  if (!serviceKey || !url) return json(res, 500, { error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다.' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const ip = getIp(req);
  const country = getCountry(req);
  const ua = getUa(req);
  if (!username || !password) return json(res, 400, { error: '아이디와 비밀번호를 입력하세요.' });

  try {
    // 1) 브루트포스 차단 (동일 아이디 또는 IP, 최근 WINDOW_MIN분 실패 MAX_FAILS회 이상)
    const failures = await recentFailures(serviceKey, username, ip);
    const rem = remainingMinutes(failures);
    if (rem > 0) {
      await writeLog(serviceKey, { username, result: 'fail', reason: 'bruteforce_blocked', ip: ip || null, country: country || null, user_agent: ua || null });
      await sendAlert(`[로그인 차단] 아이디=${username} IP=${ip||'-'} 국가=${country||'-'} 최근 ${WINDOW_MIN}분 실패 ${failures.length}/${MAX_FAILS}회로 차단(남은 ${rem}분)`);
      return json(res, 429, { error: `로그인 실패 ${failures.length}회로 일시 차단되었습니다. ${rem}분 후 다시 시도하세요. (최대 ${MAX_FAILS}회)`, blocked: true, remainingMinutes: rem, failCount: failures.length, maxFails: MAX_FAILS });
    }

    // 2) 사용자 조회 (아이디 -> 이메일)
    const appUser = await findUserByUsername(serviceKey, username);
    if (!appUser || !appUser.email) {
      await writeLog(serviceKey, { username, result: 'fail', reason: 'user_not_found', ip: ip || null, country: country || null, user_agent: ua || null });
      // 실패 횟수 재계산 후 차단/횟수 안내
      const failsAfter = await recentFailures(serviceKey, username, ip);
      const blockedNow = failsAfter.length >= MAX_FAILS;
      if (blockedNow) {
        const remAfter = remainingMinutes(failsAfter) || WINDOW_MIN;
        await sendAlert(`[연속 로그인 실패] 아이디=${username} IP=${ip||'-'} 국가=${country||'-'} 최근 ${WINDOW_MIN}분 실패 ${failsAfter.length}/${MAX_FAILS}회 (차단 ${remAfter}분)`);
        return json(res, 429, { error: `로그인 실패 ${failsAfter.length}회로 일시 차단되었습니다. ${remAfter}분 후 다시 시도하세요. (최대 ${MAX_FAILS}회)`, blocked: true, remainingMinutes: remAfter, failCount: failsAfter.length, maxFails: MAX_FAILS });
      }
      return json(res, 401, { error: `아이디 또는 비밀번호가 일치하지 않습니다. (로그인 실패 ${failsAfter.length}/${MAX_FAILS}회)`, failCount: failsAfter.length, maxFails: MAX_FAILS });
    }
    if (appUser.status !== 'active') {
      await writeLog(serviceKey, { username, user_id: appUser.id, email: appUser.email, result: 'fail', reason: 'inactive_' + (appUser.status || 'unknown'), ip: ip || null, country: country || null, user_agent: ua || null });
      const failsAfter = await recentFailures(serviceKey, username, ip);
      const blockedNow = failsAfter.length >= MAX_FAILS;
      if (blockedNow) {
        const remAfter = remainingMinutes(failsAfter) || WINDOW_MIN;
        await sendAlert(`[연속 로그인 실패] 아이디=${username} IP=${ip||'-'} 국가=${country||'-'} 최근 ${WINDOW_MIN}분 실패 ${failsAfter.length}/${MAX_FAILS}회 (차단 ${remAfter}분)`);
        return json(res, 429, { error: `로그인 실패 ${failsAfter.length}회로 일시 차단되었습니다. ${remAfter}분 후 다시 시도하세요. (최대 ${MAX_FAILS}회)`, blocked: true, remainingMinutes: remAfter, failCount: failsAfter.length, maxFails: MAX_FAILS });
      }
      return json(res, 403, { error: `아이디 또는 비밀번호가 일치하지 않습니다. (로그인 실패 ${failsAfter.length}/${MAX_FAILS}회)`, failCount: failsAfter.length, maxFails: MAX_FAILS });
    }

    // 신규 IP/기기 판별은 Auth 검증과 병렬로 미리 시작해 대기 시간을 숨긴다.
    const knownPromise = hasSeenIpOrUa(serviceKey, username, ip, ua).catch(() => true);

    // 3) Supabase Auth 검증
    const authRes = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY || serviceKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email: appUser.email, password })
    });
    const authData = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authData?.access_token) {
      const reason = authData?.error_description || authData?.msg || authData?.error || 'invalid_credentials';
      await writeLog(serviceKey, { username, user_id: appUser.id, email: appUser.email, result: 'fail', reason: String(reason).slice(0, 120), ip: ip || null, country: country || null, user_agent: ua || null });
      const failsAfter = await recentFailures(serviceKey, username, ip);
      const blockedNow = failsAfter.length >= MAX_FAILS;
      if (blockedNow) {
        const remAfter = remainingMinutes(failsAfter) || WINDOW_MIN;
        await sendAlert(`[연속 로그인 실패] 아이디=${username} IP=${ip||'-'} 국가=${country||'-'} 최근 ${WINDOW_MIN}분 실패 ${failsAfter.length}/${MAX_FAILS}회 (차단 ${remAfter}분)`);
        return json(res, 429, { error: `로그인 실패 ${failsAfter.length}회로 일시 차단되었습니다. ${remAfter}분 후 다시 시도하세요. (최대 ${MAX_FAILS}회)`, blocked: true, remainingMinutes: remAfter, failCount: failsAfter.length, maxFails: MAX_FAILS });
      }
      return json(res, 401, { error: `아이디 또는 비밀번호가 일치하지 않습니다. (로그인 실패 ${failsAfter.length}/${MAX_FAILS}회)`, failCount: failsAfter.length, maxFails: MAX_FAILS });
    }

    // 4) 성공: 로그 기록과 알림을 병렬로 처리해 응답 지연 최소화
    const known = await knownPromise;
    const reason = known ? 'supabase_auth' : 'new_ip_or_device';
    const role = String(appUser.role || '');
    const tasks = [writeLog(serviceKey, { username, user_id: appUser.id, email: appUser.email, result: 'success', reason, ip: ip || null, country: country || null, user_agent: ua || null })];
    if (role === 'admin' || role === 'manager') {
      tasks.push(sendAlert(`[관리자 로그인 성공] 역할=${role} 아이디=${username} IP=${ip||'-'} 국가=${country||'-'} UA=${ua.slice(0,120)}`));
    } else if (!known) {
      tasks.push(sendAlert(`[신규 IP/기기 로그인] 아이디=${username} 역할=${role||'-'} IP=${ip||'-'} 국가=${country||'-'} UA=${ua.slice(0,120)}`));
    } else {
      const upperCountry = String(country||'').toUpperCase();
      if (upperCountry && upperCountry !== 'KR') {
        tasks.push(sendAlert(`[해외 로그인 성공] 아이디=${username} 역할=${role||'-'} IP=${ip||'-'} 국가=${upperCountry} UA=${ua.slice(0,120)}`));
      }
    }
    await Promise.all(tasks);

    // 5) 안전한 프로필 + 세션 반환 (password_hash 제외)
    const safeUser = {
      id: appUser.id,
      username: appUser.username,
      name: appUser.name,
      email: appUser.email,
      phone: appUser.phone,
      role: appUser.role,
      unitId: appUser.unit_id,
      status: appUser.status,
      createdAt: appUser.created_at,
      authId: appUser.auth_id,
      mustChangePassword: !!appUser.must_change_password,
      lastPasswordChange: appUser.last_password_change,
    };
    const session = {
      access_token: authData.access_token,
      refresh_token: authData.refresh_token,
      expires_in: authData.expires_in,
      token_type: authData.token_type,
      user: authData.user,
    };
    return json(res, 200, { ok: true, user: safeUser, session });
  } catch (e) {
    return json(res, 500, { error: e.message || String(e) });
  }
};
