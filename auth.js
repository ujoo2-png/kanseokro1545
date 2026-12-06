/* Auth system — localStorage + Supabase Auth */
function esc(s) { return String(s).replace(/[<>&"']/g, function(m) { return {'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[m] }) }

let currentUser = null
let authListeners = []
let _sbAuth = null

function getSbAuth() {
  if (_sbAuth) return _sbAuth
  const sb = getSupabase()
  if (!sb) return null
  _sbAuth = sb.auth
  return _sbAuth
}

async function rpcResolveEmail(username) {
  try {
    const sb = getSupabase()
    if (!sb) return null
    const { data, error } = await sb.rpc('app_resolve_email', { p_username: username })
    if (error) return null
    return data && data[0] ? data[0].email : null
  } catch (e) { return null }
}

// 새 기기/캐시 없음 상황용 로그인 폴백 RPC (SECURITY DEFINER).
// v14 RLS로 anon이 users 테이블을 직접 읽을 수 없으므로, 로그인 검증에 필요한 최소 행만 서버가 반환한다.
async function rpcLoginFallback(username) {
  try {
    const sb = getSupabase()
    if (!sb) return []
    const { data, error } = await sb.rpc('app_login_fallback', { p_username: username })
    if (error || !data) return []
    return Store._toCamel(data)
  } catch (e) { return [] }
}

// 로컬 폴백 로그인 성공 시 Supabase Auth 비밀번호를 동일 비밀번호로 동기화 시도.
// 새 브라우저/기기에서 Auth 직접 로그인이 가능해지도록 한다.
async function syncAuthPasswordAfterFallback(username, password) {
  try {
    const res = await fetch('/api/admin-reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sync_after_fallback', username, password })
    })
    if (!res.ok) return { ok: false, status: res.status }
    return await res.json().catch(() => ({ ok: true }))
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

// 관리자 세션으로 대상 계정의 Auth 비밀번호를 강제 동기화 (비밀번호 초기화/관리자 변경용)
async function adminResetAuthPassword(target, newPassword) {
  try {
    const sb = getSupabase()
    const { data: { session } } = sb ? await sb.auth.getSession() : { data: { session: null } }
    const headers = { 'Content-Type': 'application/json' }
    if (session?.access_token) headers.Authorization = 'Bearer ' + session.access_token
    const res = await fetch('/api/admin-reset-password', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'admin_reset',
        username: target.username,
        authId: target.authId || target.auth_id || null,
        email: target.email || null,
        newPassword,
      })
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return { ok: false, error: body.error || ('HTTP ' + res.status) }
    return body
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

async function rpcProfile() {
  try {
    const sb = getSupabase()
    if (!sb) return null
    const { data } = await sb.rpc('app_profile')
    return data && data[0] ? Store._toCamel(data[0]) : null
  } catch (e) { return null }
}

function _hex(buf) { return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('') }
function _salt() {
  if (globalThis.crypto?.getRandomValues) return crypto.getRandomValues(new Uint8Array(16))
  return Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))
}
function _simpleHash(text) {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, '0')
}

async function hashPw(pw) {
  const salt = _hex(_salt())
  if (!globalThis.crypto?.subtle) return 'simple$' + salt + '$' + _simpleHash(salt + String(pw))
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pw)), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new Uint8Array(salt.match(/.{2}/g).map(x => parseInt(x, 16))), iterations: 100000, hash: 'SHA-256' }, key, 256)
  return 'pbkdf2$100000$' + salt + '$' + _hex(bits)
}

async function verifyPw(pw, hash) {
  if (!hash) return false
  if (hash.startsWith('pbkdf2$')) {
    const [, iter, saltHex, hashHex] = hash.split('$')
    const salt = new Uint8Array(saltHex.match(/.{2}/g).map(x => parseInt(x, 16)))
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pw)), 'PBKDF2', false, ['deriveBits'])
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: Number(iter), hash: 'SHA-256' }, key, 256)
    return _hex(bits) === hashHex
  }
  if (hash.startsWith('simple$')) {
    const [, salt, h] = hash.split('$')
    return _simpleHash(salt + String(pw)) === h
  }
  try { return btoa(String(pw)) === hash } catch (e) { return false }
}

// 첫 실행 시 기본 관리자 계정 생성
async function ensureAdmin() {
  if (!Store.getUsers().find(u => u.role === 'admin')) {
    Store.addUser({
      username: 'admin',
      passwordHash: await hashPw('admin1234'),
      name: '관리자',
      email: 'admin@kanseokro.com',
      phone: '',
      role: 'admin',
      unitId: null,
      status: 'active',
      securityQuestion: '가장 좋아하는 색깔은?',
      securityAnswer: btoa('admin'),
    })
  }
}

function onAuthChange(fn) { authListeners.push(fn) }

function getSession() {
  const raw = sessionStorage.getItem('kanseokro1545_session')
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

function setSession(user, sbSession) {
  if (user) {
    sessionStorage.setItem('kanseokro1545_session', JSON.stringify({ id: user.id, username: user.username, name: user.name, role: user.role, unitId: user.unitId }))
    if (sbSession?.refresh_token) {
      sessionStorage.setItem('kanseokro1545_sb_refresh', sbSession.refresh_token)
    }
  } else {
    sessionStorage.removeItem('kanseokro1545_session')
    sessionStorage.removeItem('kanseokro1545_sb_refresh')
  }
  currentUser = user
  authListeners.forEach(fn => fn(user))
}

async function checkAuth() {
  // Restore Supabase Auth session first
  const sbAuth = getSbAuth()
  if (sbAuth) {
    try {
      const { data: { session } } = await sbAuth.getSession()
      if (!session) {
        const refresh = sessionStorage.getItem('kanseokro1545_sb_refresh')
        if (refresh) {
          const { data, error } = await sbAuth.setSession({ refresh_token: refresh })
          if (error) sessionStorage.removeItem('kanseokro1545_sb_refresh')
        }
      }
    } catch (e) { /* ignore */ }
  }

  try {
    const { data } = await sbAuth.getSession()
    if (data?.session) {
      const profile = await rpcProfile()
      if (profile && profile.status === 'active') {
        sessionStorage.setItem('kanseokro1545_session', JSON.stringify({
          id: profile.id, username: profile.username, name: profile.name,
          role: profile.role, unitId: profile.unitId,
        }))
        currentUser = profile
        return profile
      }
    }
  } catch (e) { /* ignore */ }

  const s = getSession()
  if (!s) return null
  let user = Store.getUsers().find(u => u.id === s.id)
  if (!user) {
    user = await fetchRemoteUserById(s.id)
    if (user) Store.getUsers().push(user)
  }
  currentUser = user
  return user
}

async function fetchRemoteUserById(id) {
  try {
    const sb = getSupabase()
    if (!sb) return null
    const { data } = await sb.from('users').select(USER_SAFE_FIELDS).eq('id', id)
    return data && data[0] ? Store._toCamel(data[0]) : null
  } catch (e) { return null }
}

async function fetchRemoteUsers(username) {
  // 1순위: 로그인 전용 SECURITY DEFINER RPC (anon RLS에서도 동작)
  const viaRpc = await rpcLoginFallback(username)
  if (viaRpc.length) return viaRpc
  // 2순위: 인증된 세션에서만 가능한 직접 조회 (하위 호환)
  try {
    const sb = getSupabase()
    if (!sb) return []
    const { data, error } = await sb.from('users').select(USER_SAFE_FIELDS).ilike('username', username)
    if (error || !data) return []
    return Store._toCamel(data)
  } catch (e) { return [] }
}

async function logLoginAttempt(username, result, user, reason) {
  try {
    const sb = getSupabase()
    if (!sb) return
    await sb.from('login_logs').insert({
      username: String(username || '').slice(0, 100),
      user_id: user?.id || null,
      result,
      reason: reason || null,
      email: user?.email || null,
      user_agent: String(navigator.userAgent || '').slice(0, 300),
    })
  } catch (e) { /* ignore */ }
}

// --- API ---

async function register(data) {
  const users = Store.getUsers()
  const uname = String(data.username || '').trim().toLowerCase()
  const localDup = users.find(u => String(u.username || '').trim().toLowerCase() === uname)
  if (localDup) {
    // 로컬에 있지만 Supabase에 없는 경우 = 삭제된 계정 → 통과
    try {
      const sb = getSupabase()
      if (sb) {
        const { data: dup } = await sb.from('users').select('id').ilike('username', String(data.username || '').trim())
        if (dup && dup.length > 0) return { error: '이미 사용 중인 아이디입니다.' }
      } else return { error: '이미 사용 중인 아이디입니다.' }
    } catch (e) { return { error: '이미 사용 중인 아이디입니다.' } }
  }
  if (data.email && users.find(u => u.email === data.email)) return { error: '이미 사용 중인 이메일입니다.' }
  // Supabase Auth 회원가입 후 SECURITY DEFINER RPC로 앱 사용자 생성
  let authId = null
  const sbAuth = getSbAuth()
  if (sbAuth && data.email) {
    try {
      const { data: authData, error } = await sbAuth.signUp({ email: data.email, password: data.password })
      if (error) return { error: error.message }
      authId = authData?.user?.id
    } catch (e) { return { error: e.message } }
  }
  const sb = getSupabase()
  if (sb && authId) {
    const { error } = await sb.rpc('app_register', {
      p_username: data.username,
      p_password: data.password,
      p_name: data.name,
      p_email: data.email,
      p_phone: data.phone || '',
      p_auth_id: authId,
    })
    if (error) return { error: error.message }
    return { ok: true }
  }
  Store.addUser({
    username: data.username,
    passwordHash: await hashPw(data.password),
    name: data.name,
    email: data.email,
    phone: data.phone,
    role: data.role || 'tenant',
    unitId: data.unitId || null,
    status: 'pending',
    authId,
  })
  return { ok: true }
}

function checkUsername(username) {
  const uname = String(username || '').trim().toLowerCase()
  return !Store.getUsers().find(u => String(u.username || '').trim().toLowerCase() === uname)
}

async function login(username, password) {
  const uname = String(username || '').trim()
  const unameLower = uname.toLowerCase()
  let user = null
  let sbSession = null
  const sbAuth = getSbAuth()

  // 1순위: Supabase Auth (아이디 → 이메일은 SECURITY DEFINER RPC로만 조회)
  const email = await rpcResolveEmail(uname)
  if (sbAuth && email) {
    try {
      const { data } = await sbAuth.signInWithPassword({ email, password })
      sbSession = data?.session
    } catch (e) { console.warn('Supabase Auth login:', e.message) }
    if (sbSession) {
      user = await rpcProfile()
      if (user) {
        const existing = Store.getUsers().find(u => u.id === user.id)
        if (existing) {
          // Auth 프로필에는 password_hash가 없다. 기존 로컬 해시를 유지해야
          // Auth 비밀번호가 어긋났을 때 폴백 로그인이 살아남는다.
          user = { ...existing, ...user }
        } else {
          Store.getUsers().push(user)
        }
        if (!user.passwordHash && !user.password) {
          // Auth 로그인에 성공한 바로 그 비밀번호로 폴백 해시를 재생성한다.
          // 이후 Auth 비밀번호가 바뀌어도 같은 비밀번호로 앱 로그인이 가능하다.
          const regenerated = await hashPw(password)
          user.passwordHash = regenerated
          Store.updateUser(user.id, { passwordHash: regenerated, password: null })
        }
      }
    }
  }

  // 2순위: Auth 미전환 계정용 로컬/원격 캐시 폴백
  let fallbackAuthed = false
  if (!user) {
    // v1.26에서 인증 전 Store.init()을 제거하면서 로컬 캐시가 비어 있을 수 있다.
    // 로그인 직전에 사용자 캐시만 복원해 구계정 폴백을 복구한다.
    if (!Store.getUsers().length) {
      try { await Store.loadLocalUsers() } catch (e) { /* 캐시 없으면 무시 */ }
    }
    const matches = (Store.getUsers() || []).filter(u => String(u.username || '').trim().toLowerCase() === unameLower)
    if (!matches.length) {
      const remote = await fetchRemoteUsers(uname)
      let added = false
      for (const r of remote) {
        if (!Store.getUsers().find(u => u.id === r.id)) { Store.getUsers().push(r); added = true }
      }
      if (added) Store.save()
      matches.push(...remote.filter(r => String(r.username || '').trim().toLowerCase() === unameLower))
    }
    const active = matches.filter(u => u.status === 'active')
    const pool = active.length ? active : matches
    for (const candidate of pool) {
      if (await verifyPw(password, candidate.passwordHash || candidate.password)) { user = candidate; fallbackAuthed = true; break }
    }
  }

  // 계정 존재/승인 여부와 관계없이 동일한 오류 메시지 반환
  if (!user) {
    await logLoginAttempt(uname, 'fail', null, 'invalid_credentials')
    return { error: '아이디 또는 비밀번호가 일치하지 않습니다.' }
  }
  if (user.status !== 'active') {
    await logLoginAttempt(uname, 'fail', user, 'not_approved')
    return { error: '아이디 또는 비밀번호가 일치하지 않습니다.' }
  }
  if (user.password && !user.passwordHash) {
    Store.updateUser(user.id, { passwordHash: await hashPw(password), password: null })
  }
  let authSyncWarning = null
  if (fallbackAuthed && !sbSession) {
    // 로컬 폴백으로만 성공한 경우: 새 브라우저/기기에서도 같은 비밀번호로 로그인되도록 Auth 비밀번호를 동기화한다.
    const sync = await syncAuthPasswordAfterFallback(uname, password)
    if (sync && sync.ok) {
      try {
        const sbAuth2 = getSbAuth()
        const email2 = user.email || await rpcResolveEmail(uname)
        if (sbAuth2 && email2) {
          const { data } = await sbAuth2.signInWithPassword({ email: email2, password })
          if (data?.session) {
            sbSession = data.session
            const profile = await rpcProfile().catch(() => null)
            if (profile) user = { ...user, ...profile, passwordHash: user.passwordHash }
          }
        }
      } catch (e) { /* 동기화는 best-effort, 로컬 로그인은 유지 */ }
    } else {
      authSyncWarning = '현재 기기 로그인은 성공했지만 Supabase Auth 비밀번호 자동 동기화는 완료되지 않았습니다. 새 브라우저/기기 로그인 문제를 막으려면 Vercel 환경변수(SUPABASE_SERVICE_ROLE_KEY) 설정 후 비밀번호를 한 번 더 변경해 주세요.'
    }
  }

  await logLoginAttempt(uname, 'success', user, sbSession ? 'supabase_auth' : 'local_fallback')

  setSession(user, sbSession)
  return { ok: true, user, mustChangePassword: !!user.mustChangePassword, authSyncWarning }
}

async function logout() {
  const sbAuth = getSbAuth()
  if (sbAuth) {
    try { await sbAuth.signOut() } catch (e) { /* ignore */ }
  }
  setSession(null)
}

function findId(email) {
  const user = Store.findUserByEmail(email)
  if (!user) return { error: '등록된 이메일이 없습니다.' }
  // 보안: 사용자명 마스킹 (앞 2글자만 표시)
  const u = user.username
  const masked = u.length <= 2 ? u[0] + '*'.repeat(u.length - 1) : u.slice(0, 2) + '*'.repeat(u.length - 2)
  return { ok: true, username: masked, createdAt: user.createdAt }
}

function findPassword(name, email) {
  const user = Store.findUserByEmail(email)
  if (!user || user.name !== name) {
    return { ok: true }
  }
  const pending = Store.getPasswordResetRequests().find(r => r.username === user.username && r.status === 'pending')
  if (pending) {
    return { ok: true, pending: true }
  }
  Store.addPasswordResetRequest({ username: user.username, name: user.name, email: user.email })
  return { ok: true, requested: true }
}

function isAdmin() { return currentUser && currentUser.role === 'admin' }
function isManager() { return currentUser && (currentUser.role === 'admin' || currentUser.role === 'manager') }
function isTenant() { return currentUser && currentUser.role === 'tenant' }

// --- UI ---

function showAuthModal(tab) {
  closeAuthModal()
  const page = document.createElement('div')
  page.id = 'auth-page'
  page.style.cssText = `
    position: fixed; inset: 0; z-index: 9999;
    background: linear-gradient(135deg, #0f0c29 0%, #302b63 50%, #24243e 100%);
    display: flex; align-items: center; justify-content: center;
    overflow: hidden;
  `
  // Animated floating orbs
  const orbs = document.createElement('div')
  orbs.innerHTML = `
    <div style="position:absolute;width:400px;height:400px;border-radius:50%;background:radial-gradient(circle,rgba(124,58,237,.3) 0%,transparent 70%);top:-100px;left:-100px;animation:orbFloat 8s ease-in-out infinite"></div>
    <div style="position:absolute;width:350px;height:350px;border-radius:50%;background:radial-gradient(circle,rgba(236,72,153,.25) 0%,transparent 70%);bottom:-80px;right:-80px;animation:orbFloat 10s ease-in-out infinite reverse"></div>
    <div style="position:absolute;width:250px;height:250px;border-radius:50%;background:radial-gradient(circle,rgba(59,130,246,.2) 0%,transparent 70%);top:50%;left:50%;transform:translate(-50%,-50%);animation:orbFloat 12s ease-in-out infinite 2s"></div>
    <style>
      @keyframes orbFloat {
        0%,100%{transform:translate(0,0) scale(1)}
        33%{transform:translate(30px,-30px) scale(1.05)}
        66%{transform:translate(-20px,20px) scale(.95)}
      }
    </style>`
  page.appendChild(orbs)
  // Subtle grid overlay
  const grid = document.createElement('div')
  grid.style.cssText = 'position:absolute;inset:0;pointer-events:none;opacity:.03'
  grid.innerHTML = `<svg width="100%" height="100%" xmlns="http://www.w3.org/2000/svg"><defs><pattern id="lg" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0L0 0 0 40" fill="none" stroke="white" stroke-width=".5"/></pattern></defs><rect width="100%" height="100%" fill="url(#lg)"/></svg>`
  page.appendChild(grid)
  document.body.appendChild(page)
  switchAuthTab(tab || 'login')
}

function closeAuthModal(showApp) {
  const el = document.getElementById('auth-page')
  if (el) el.remove()
  if (showApp) {
    const app = document.getElementById('app')
    if (app) app.style.display = 'flex'
  }
}

function switchAuthTab(tab) {
  const container = document.getElementById('auth-page')
  if (!container) return
  const html = {
    login: `
      <div style="background:rgba(255,255,255,.95);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-radius:20px;padding:36px 32px 28px;width:380px;box-shadow:0 8px 40px rgba(0,0,0,.3),0 0 0 1px rgba(255,255,255,.1);max-height:90vh;overflow-y:auto">
        <div style="text-align:center;margin-bottom:24px">
          <div style="width:56px;height:56px;border-radius:16px;background:linear-gradient(135deg,#7C3AED,#EC4899);display:flex;align-items:center;justify-content:center;margin:0 auto 14px;font-size:28px;color:#fff;box-shadow:0 4px 16px rgba(124,58,237,.4)">K</div>
          <h1 style="margin:0;font-size:20px;font-weight:700;color:#1a1a2e;letter-spacing:-.3px">간석로1545</h1>
          <p style="margin:4px 0 0;font-size:11px;color:#999;letter-spacing:.5px">관리자 시스템 ${Store.version}</p>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px">
          <input id="af-id" type="text" placeholder="아이디" style="width:100%;padding:12px 14px;border:2px solid #e8e8ec;border-radius:12px;font-size:14px;outline:none;transition:border-color .2s;box-sizing:border-box" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'" onkeydown="if(event.key==='Enter') document.getElementById('af-pw').focus()">
          <input id="af-pw" type="password" placeholder="비밀번호" style="width:100%;padding:12px 14px;border:2px solid #e8e8ec;border-radius:12px;font-size:14px;outline:none;transition:border-color .2s;box-sizing:border-box" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'" onkeydown="if(event.key==='Enter') doLogin()">
          <button onclick="doLogin()" style="padding:12px;background:linear-gradient(135deg,#7C3AED,#EC4899);color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;transition:transform .15s,box-shadow .15s;box-shadow:0 4px 16px rgba(124,58,237,.3)" onmouseover="this.style.transform='translateY(-1px)';this.style.boxShadow='0 6px 20px rgba(124,58,237,.4)'" onmouseout="this.style.transform='';this.style.boxShadow='0 4px 16px rgba(124,58,237,.3)'" ontouchstart="">로그인</button>
          <p id="af-err" style="color:#d32f2f;font-size:13px;margin:0;display:none;text-align:center;padding:4px 0"></p>
          <div style="display:flex;justify-content:space-between;font-size:12px;margin-top:6px">
            <a href="#" onclick="switchAuthTab('register');return false" style="color:#7C3AED;text-decoration:none;font-weight:500">회원가입</a>
            <span>
              <a href="#" onclick="switchAuthTab('findId');return false" style="color:#7C3AED;text-decoration:none;font-weight:500">아이디찾기</a>
              <span style="color:#ddd;margin:0 6px">|</span>
              <a href="#" onclick="switchAuthTab('findPw');return false" style="color:#7C3AED;text-decoration:none;font-weight:500">비밀번호찾기</a>
            </span>
          </div>
        </div>
      </div>`,
    register: `
      <div style="background:rgba(255,255,255,.95);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-radius:20px;padding:32px;width:420px;box-shadow:0 8px 40px rgba(0,0,0,.3),0 0 0 1px rgba(255,255,255,.1);max-height:90vh;overflow-y:auto">
        <div style="text-align:center;margin-bottom:20px">
          <div style="width:48px;height:48px;border-radius:14px;background:linear-gradient(135deg,#7C3AED,#EC4899);display:flex;align-items:center;justify-content:center;margin:0 auto 12px;font-size:22px;color:#fff;box-shadow:0 4px 16px rgba(124,58,237,.4)">+</div>
          <h2 style="margin:0;font-size:18px;font-weight:700;color:#1a1a2e;letter-spacing:-.3px">회원가입</h2>
          <p style="margin:4px 0 0;font-size:12px;color:#999">관리자 승인 후 로그인이 가능합니다</p>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px">
          <div><label style="font-size:11px;font-weight:600;color:#666;margin-bottom:4px;display:block">아이디 *</label>
            <div style="display:flex;gap:6px">
              <input id="af-reg-id" type="text" style="flex:1;padding:10px 12px;border:2px solid #e8e8ec;border-radius:10px;font-size:14px;outline:none;transition:border-color .2s" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'">
              <button onclick="checkIdDup()" style="padding:8px 12px;background:#f3f0ff;color:#7C3AED;border:1px solid #d4c8f0;border-radius:10px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap">중복확인</button>
            </div>
            <p id="af-reg-id-msg" style="font-size:11px;margin:3px 0 0;display:none"></p>
          </div>
          <div><label style="font-size:11px;font-weight:600;color:#666;margin-bottom:4px;display:block">비밀번호 *</label><input id="af-reg-pw" type="password" style="width:100%;padding:10px 12px;border:2px solid #e8e8ec;border-radius:10px;font-size:14px;outline:none;box-sizing:border-box;transition:border-color .2s" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'"></div>
          <div><label style="font-size:11px;font-weight:600;color:#666;margin-bottom:4px;display:block">비밀번호 확인 *</label><input id="af-reg-pw2" type="password" style="width:100%;padding:10px 12px;border:2px solid #e8e8ec;border-radius:10px;font-size:14px;outline:none;box-sizing:border-box;transition:border-color .2s" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'"></div>
          <div><label style="font-size:11px;font-weight:600;color:#666;margin-bottom:4px;display:block">이름 *</label><input id="af-reg-name" type="text" style="width:100%;padding:10px 12px;border:2px solid #e8e8ec;border-radius:10px;font-size:14px;outline:none;box-sizing:border-box;transition:border-color .2s" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'"></div>
          <div><label style="font-size:11px;font-weight:600;color:#666;margin-bottom:4px;display:block">이메일 * <span style="font-weight:400;color:#999">(아이디/비번 찾기)</span></label><input id="af-reg-email" type="email" style="width:100%;padding:10px 12px;border:2px solid #e8e8ec;border-radius:10px;font-size:14px;outline:none;box-sizing:border-box;transition:border-color .2s" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'"></div>
          <div><label style="font-size:11px;font-weight:600;color:#666;margin-bottom:4px;display:block">연락처</label><input id="af-reg-phone" type="text" style="width:100%;padding:10px 12px;border:2px solid #e8e8ec;border-radius:10px;font-size:14px;outline:none;box-sizing:border-box;transition:border-color .2s" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'"></div>
          <button onclick="doRegister()" style="margin-top:4px;padding:12px;background:linear-gradient(135deg,#7C3AED,#EC4899);color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;transition:transform .15s,box-shadow .15s;box-shadow:0 4px 16px rgba(124,58,237,.3)" onmouseover="this.style.transform='translateY(-1px)';this.style.boxShadow='0 6px 20px rgba(124,58,237,.4)'" onmouseout="this.style.transform='';this.style.boxShadow='0 4px 16px rgba(124,58,237,.3)'">가입 신청</button>
          <p id="af-reg-err" style="color:#d32f2f;font-size:13px;margin:0;display:none;text-align:center;padding:4px 0"></p>
          <div style="text-align:center;font-size:12px;color:#888">이미 계정이 있으신가요? <a href="#" onclick="switchAuthTab('login');return false" style="color:#7C3AED;text-decoration:none;font-weight:600">로그인</a></div>
        </div>
      </div>`,
    findId: `
      <div style="background:rgba(255,255,255,.95);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-radius:20px;padding:32px;width:380px;box-shadow:0 8px 40px rgba(0,0,0,.3),0 0 0 1px rgba(255,255,255,.1)">
        <div style="text-align:center;margin-bottom:20px">
          <div style="width:48px;height:48px;border-radius:14px;background:linear-gradient(135deg,#7C3AED,#EC4899);display:flex;align-items:center;justify-content:center;margin:0 auto 12px;font-size:22px;color:#fff;box-shadow:0 4px 16px rgba(124,58,237,.4)">?</div>
          <h2 style="margin:0;font-size:18px;font-weight:700;color:#1a1a2e;letter-spacing:-.3px">아이디 찾기</h2>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px">
          <p style="font-size:13px;color:#888;margin:0;text-align:center">가입 시 등록한 이메일을 입력하세요.</p>
          <input id="af-findid-email" type="email" placeholder="example@email.com" style="width:100%;padding:12px 14px;border:2px solid #e8e8ec;border-radius:12px;font-size:14px;outline:none;transition:border-color .2s;box-sizing:border-box" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'">
          <button onclick="doFindId()" style="padding:12px;background:linear-gradient(135deg,#7C3AED,#EC4899);color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;transition:transform .15s,box-shadow .15s;box-shadow:0 4px 16px rgba(124,58,237,.3)" onmouseover="this.style.transform='translateY(-1px)';this.style.boxShadow='0 6px 20px rgba(124,58,237,.4)'" onmouseout="this.style.transform='';this.style.boxShadow='0 4px 16px rgba(124,58,237,.3)'">아이디 찾기</button>
          <p id="af-findid-rs" style="font-size:13px;margin:0;display:none;text-align:center;padding:6px 10px;border-radius:8px"></p>
          <div style="text-align:center;font-size:12px"><a href="#" onclick="switchAuthTab('login');return false" style="color:#7C3AED;text-decoration:none;font-weight:600">로그인으로 돌아가기</a></div>
        </div>
      </div>`,
    findPw: `
      <div style="background:rgba(255,255,255,.95);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-radius:20px;padding:32px;width:380px;box-shadow:0 8px 40px rgba(0,0,0,.3),0 0 0 1px rgba(255,255,255,.1)">
        <div style="text-align:center;margin-bottom:20px">
          <div style="width:48px;height:48px;border-radius:14px;background:linear-gradient(135deg,#7C3AED,#EC4899);display:flex;align-items:center;justify-content:center;margin:0 auto 12px;font-size:22px;color:#fff;box-shadow:0 4px 16px rgba(124,58,237,.4)">!</div>
          <h2 style="margin:0;font-size:18px;font-weight:700;color:#1a1a2e;letter-spacing:-.3px">비밀번호 찾기</h2>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px">
          <p style="font-size:13px;color:#888;margin:0;text-align:center">가입 시 등록한 이름과 이메일을 입력하세요.</p>
          <input id="af-findpw-name" type="text" placeholder="이름" style="width:100%;padding:12px 14px;border:2px solid #e8e8ec;border-radius:12px;font-size:14px;outline:none;transition:border-color .2s;box-sizing:border-box" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'">
          <input id="af-findpw-email" type="email" placeholder="example@email.com" style="width:100%;padding:12px 14px;border:2px solid #e8e8ec;border-radius:12px;font-size:14px;outline:none;transition:border-color .2s;box-sizing:border-box" onfocus="this.style.borderColor='#7C3AED'" onblur="this.style.borderColor='#e8e8ec'">
          <button onclick="doFindPw()" style="padding:12px;background:linear-gradient(135deg,#7C3AED,#EC4899);color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;transition:transform .15s,box-shadow .15s;box-shadow:0 4px 16px rgba(124,58,237,.3)" onmouseover="this.style.transform='translateY(-1px)';this.style.boxShadow='0 6px 20px rgba(124,58,237,.4)'" onmouseout="this.style.transform='';this.style.boxShadow='0 4px 16px rgba(124,58,237,.3)'">확인</button>
          <div id="af-findpw-rs" style="font-size:13px;margin:0;display:none;padding:10px;background:#f5f5f5;border-radius:8px;word-break:break-all;text-align:center"></div>
          <div style="text-align:center;font-size:12px"><a href="#" onclick="switchAuthTab('login');return false" style="color:#7C3AED;text-decoration:none;font-weight:600">로그인으로 돌아가기</a></div>
        </div>
      </div>`,
  }[tab]
  if (!html) return
  container.innerHTML = html
  if (tab === 'register') {
    // register form has no special handlers now
  }
}

// --- Actions ---

async function doLogin() {
  const id = document.getElementById('af-id').value.trim()
  const pw = document.getElementById('af-pw').value
  const err = document.getElementById('af-err')
  if (!id || !pw) { err.textContent = '아이디와 비밀번호를 입력하세요.'; err.style.display = 'block'; return }
  const r = await login(id, pw)
  if (r.error) { err.textContent = r.error; err.style.display = 'block'; return }
  await Store.init()
  closeAuthModal(true)
  applyAuthUI()
  restorePageState()
  renderAll()
  updateStats()
  if (typeof initKeepAlive === 'function') initKeepAlive()
  if (r.authSyncWarning) {
    setTimeout(() => alert(r.authSyncWarning), 200)
  }
  if (r.mustChangePassword) {
    setTimeout(() => showForcePasswordChange(), 300)
  } else {
    setTimeout(() => showLoginAlerts(), 350)
  }
}

async function doRegister() {
  const id = document.getElementById('af-reg-id').value.trim()
  const pw = document.getElementById('af-reg-pw').value
  const pw2 = document.getElementById('af-reg-pw2').value
  const name = document.getElementById('af-reg-name').value.trim()
  const email = document.getElementById('af-reg-email').value.trim()
  const phone = document.getElementById('af-reg-phone').value.trim()
  const err = document.getElementById('af-reg-err')
  if (!id) { err.textContent = '아이디를 입력하세요.'; err.style.display = 'block'; return }
  if (!pw || pw.length < 4) { err.textContent = '비밀번호는 4자리 이상 입력하세요.'; err.style.display = 'block'; return }
  if (pw !== pw2) { err.textContent = '비밀번호가 일치하지 않습니다.'; err.style.display = 'block'; return }
  if (!name) { err.textContent = '이름을 입력하세요.'; err.style.display = 'block'; return }
  if (!email) { err.textContent = '이메일을 입력하세요.'; err.style.display = 'block'; return }
  const r = await register({ username: id, password: pw, name, email, phone, role: 'tenant', unitId: null })
  if (r.error) { err.textContent = r.error; err.style.display = 'block'; return }
  err.style.color = '#137333'
  err.textContent = '가입 신청이 완료되었습니다. 관리자 승인 후 로그인 가능합니다.'
  err.style.display = 'block'
  document.querySelector('#auth-page > div > div > button')?.remove()
}

async function checkIdDup() {
  const id = document.getElementById('af-reg-id').value.trim()
  const msg = document.getElementById('af-reg-id-msg')
  if (!id) { msg.textContent = '아이디를 입력하세요.'; msg.style.color = '#d32f2f'; msg.style.display = 'block'; return }
  let ok
  const local = Store.getUsers().find(u => u.username === id)
  if (!local) { ok = true }
  else {
    try {
      const sb = getSupabase()
      if (sb) {
        const { data } = await sb.from('users').select('id').eq('username', id)
        ok = !data || data.length === 0
      } else { ok = false }
    } catch (e) { ok = false }
  }
  msg.textContent = ok ? '사용 가능한 아이디입니다.' : '이미 사용 중인 아이디입니다.'
  msg.style.color = ok ? '#137333' : '#d32f2f'
  msg.style.display = 'block'
}

function doFindId() {
  const email = document.getElementById('af-findid-email').value.trim()
  const rs = document.getElementById('af-findid-rs')
  if (!email) { rs.textContent = '이메일을 입력하세요.'; rs.style.color = '#d32f2f'; rs.style.display = 'block'; return }
  const r = findId(email)
  if (r.error) { rs.textContent = r.error; rs.style.color = '#d32f2f'; rs.style.display = 'block'; return }
  rs.innerHTML = `회원님의 아이디는 <strong>${esc(r.username)}</strong>입니다. (가입일: ${esc(r.createdAt)})`
  rs.style.color = '#137333'; rs.style.display = 'block'
}

let _findPwUsername = ''

function doFindPw() {
  const name = document.getElementById('af-findpw-name').value.trim()
  const email = document.getElementById('af-findpw-email').value.trim()
  const rs = document.getElementById('af-findpw-rs')
  if (!name) { rs.textContent = '이름을 입력하세요.'; rs.style.color = '#d32f2f'; rs.style.display = 'block'; return }
  if (!email) { rs.textContent = '이메일을 입력하세요.'; rs.style.color = '#d32f2f'; rs.style.display = 'block'; return }
  const r = findPassword(name, email)
  if (r.error) { rs.textContent = r.error; rs.style.color = '#d32f2f'; rs.style.display = 'block'; return }
  if (r.pending) {
    rs.innerHTML = '이미 초기화 요청이 진행중입니다. 관리자 승인을 기다려주세요.'
    rs.style.color = '#e65100'; rs.style.display = 'block'
    return
  }
  rs.innerHTML = '초기화 요청이 접수되었습니다. 관리자 승인 후 새 비밀번호로 로그인할 수 있습니다.'
  rs.style.color = '#137333'; rs.style.display = 'block'
}

// --- UI integration ---

function applyAuthUI() {
  const user = currentUser
  const app = document.getElementById('app')
  if (app) app.style.display = user ? 'flex' : 'none'
  document.getElementById('user-info').textContent = user ? (user.name + (user.role === 'admin' ? ' (관리자)' : user.role === 'manager' ? ' (매니저)' : ' (입주자)')) : '로그인 필요'
  document.getElementById('login-btn-top').style.display = user ? 'none' : 'inline-block'
  document.getElementById('logout-btn-top').style.display = user ? 'inline-block' : 'none'
  // Role-based menu visibility
  document.querySelectorAll('#nav a').forEach(a => {
    const page = a.dataset.page
    if (!user) { a.style.display = 'none'; return }
    if (user.role === 'admin') { a.style.display = 'block'; return }
    if (user.role === 'manager') {
      a.style.display = ['dashboard', 'meter', 'billing', 'payment', 'report', 'maintenance', 'notice', 'inquiry', 'library', 'settings'].includes(page) ? 'block' : 'none'
      return
    }
    if (user.role === 'tenant') {
      a.style.display = ['dashboard', 'inquiry'].includes(page) ? 'block' : 'none'
      return
    }
  })
}
