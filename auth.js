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

async function rpcProfile() {
  try {
    const sb = getSupabase()
    if (!sb) return null
    const { data } = await sb.rpc('app_profile')
    return data && data[0] ? Store._toCamel(data[0]) : null
  } catch (e) { return null }
}

// (로컬 비밀번호 해시/검증 제거: Supabase Auth 단일 인증)

function getSession() {
  try {
    const raw = sessionStorage.getItem('kanseokro1545_session')
    return raw ? JSON.parse(raw) : null
  } catch (e) { return null }
}

function setSession(user, sbSession) {
  if (user) {
    currentUser = user
    const safe = {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      unitId: user.unitId ?? null,
    }
    try { sessionStorage.setItem('kanseokro1545_session', JSON.stringify(safe)) } catch (e) {}
    if (sbSession?.refresh_token) {
      try { sessionStorage.setItem('kanseokro1545_sb_refresh', String(sbSession.refresh_token)) } catch (e) {}
    }
  } else {
    currentUser = null
    try { sessionStorage.removeItem('kanseokro1545_session') } catch (e) {}
    try { sessionStorage.removeItem('kanseokro1545_sb_refresh') } catch (e) {}
  }
  for (const fn of authListeners) {
    try { fn(currentUser) } catch (e) { console.error('auth listener error:', e) }
  }
}

function onAuthChange(fn) {
  if (typeof fn === 'function') authListeners.push(fn)
  return () => { authListeners = authListeners.filter(f => f !== fn) }
}

// 첫 실행 시 기본 관리자 계정 생성
// 기본 admin 자동생성 제거 (Supabase Auth 단일 인증)

async function checkAuth() {
  // Restore Supabase Auth session first
  const sbAuth = getSbAuth()
  if (sbAuth) {
    try {
      const { data: { session } } = await sbAuth.getSession()
      if (!session) {
        const refresh = sessionStorage.getItem('kanseokro1545_sb_refresh')
        if (refresh) {
          const { error } = await sbAuth.setSession({ refresh_token: refresh })
          if (error) sessionStorage.removeItem('kanseokro1545_sb_refresh')
        }
      }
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
  }

  // 보안: 로컬 사용자 캐시/해시 기반 세션 복원 금지 (Supabase Auth 단일 인증)
  setSession(null)
  currentUser = null
  return null
}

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
  if (!sbAuth || !data.email) return { error: 'Supabase 인증 연결이 필요합니다. 네트워크/설정을 확인하세요.' }
  try {
    const { data: authData, error } = await sbAuth.signUp({ email: data.email, password: data.password })
    if (error) return { error: error.message }
    authId = authData?.user?.id
  } catch (e) { return { error: e.message } }
  const sb = getSupabase()
  if (!sb || !authId) return { error: '회원가입 처리에 실패했습니다. 다시 시도하세요.' }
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

async function checkUsername(username) {
  const uname = String(username || '').trim().toLowerCase()
  if (!uname) return false
  // 보안: 클라이언트에서 app_resolve_email/users 직접 조회하지 않음.
  // 서버 단일 인증 구조에서는 가입 전 중복확인은 서버/DB에서 최종 검증한다.
  return true
}

async function login(username, password) {
  const uname = String(username || '').trim()
  if (!uname || !password) return { error: '아이디와 비밀번호를 입력하세요.' }

  // 보안 강화: 로그인은 서버(/api/login)에서만 처리.
  // - Supabase Auth 검증/실패횟수/로그 기록/IP·국가 저장 서버 처리
  // - Supabase Auth 단일 인증 (로컬 해시/폴백 제거)
  let res, body
  try {
    res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: uname, password: String(password) })
    })
    body = await res.json().catch(() => ({}))
  } catch (e) {
    return { error: '로그인 서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.' }
  }

  if (!res.ok || !body.ok) {
    return { error: body.error || '아이디 또는 비밀번호가 일치하지 않습니다.' }
  }

  const sbSession = body.session || null
  const sbAuth = getSbAuth()
  if (sbAuth && sbSession?.access_token && sbSession?.refresh_token) {
    try { await sbAuth.setSession({ access_token: sbSession.access_token, refresh_token: sbSession.refresh_token }) } catch (e) { /* ignore */ }
  }

  let user = body.user ? { ...body.user } : null
  if (!user) user = await rpcProfile().catch(() => null)
  if (!user) return { error: '로그인 프로필을 확인할 수 없습니다. 관리자에게 문의하세요.' }

  // 민감정보(다른 사용자 목록/해시) 로컬 캐시 정리
  try { localStorage.removeItem('kanseokro1545_users') } catch (e) {}
  if (typeof Store.upsertUser === 'function') Store.upsertUser(user)
  if (typeof Store.save === 'function') Store.save()

  setSession(user, sbSession)
  return { ok: true, user, mustChangePassword: !!user.mustChangePassword }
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

let _authScene = null

function showAuthModal(tab) {
  closeAuthModal()
  const page = document.createElement('div')
  page.id = 'auth-page'

  const hero = document.createElement('div')
  hero.className = 'auth-hero'
  const scene = document.createElement('div')
  scene.id = 'auth-scene'
  hero.innerHTML = `
    <div class="auth-hero-top">
      <div class="auth-hero-mark">간</div>
      <div>
        <div class="auth-hero-name">간석로1545</div>
        <div class="auth-hero-sub">BUILDING MANAGEMENT SYSTEM</div>
      </div>
    </div>
    <div class="auth-hero-bottom">
      <div class="auth-hero-line"></div>
      <div class="auth-hero-caption">임대 · 검침 · 청구 · 유지보수<br>하나로 관리하는 건물 운영</div>
      <div style="margin-top:14px;display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:999px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.16);font-size:11px;color:rgba(244,247,241,0.82);letter-spacing:0.04em">
        <span style="width:6px;height:6px;border-radius:50%;background:#bfe08a;box-shadow:0 0 0 4px rgba(191,224,138,0.12);display:inline-block"></span>
        3D 건물 뷰
      </div>
      <div class="auth-hero-ver">관리자 시스템 ${esc(Store.version)}</div>
    </div>
  `
  hero.insertBefore(scene, hero.firstChild)

  const panel = document.createElement('div')
  panel.className = 'auth-panel'
  const card = document.createElement('div')
  card.id = 'auth-card'
  card.className = 'auth-card'
  panel.appendChild(card)

  page.appendChild(hero)
  page.appendChild(panel)
  document.body.appendChild(page)
  renderAuthTab(tab)
  if (scene.clientWidth > 0 && typeof Scene3D !== 'undefined' && Scene3D.mountAuth) {
    Scene3D.mountAuth(scene).then(inst => {
      if (document.getElementById('auth-page') !== page) { if (inst) inst.dispose(); return }
      _authScene = inst
    }).catch(() => {})
  }
}

function renderAuthTab(tab) {
  const card = document.getElementById('auth-card')
  if (!card) return
  const html = {
    login: `
      <div style="margin-bottom:26px">
        <h1 class="auth-title" style="font-size:22px">관리자 로그인</h1>
        <p class="auth-subtitle">업무용 계정으로 로그인하세요.</p>
      </div>
      <div style="display:flex;flex-direction:column;gap:16px">
        <div>
          <label class="auth-label" for="af-id">아이디</label>
          <input id="af-id" class="auth-input" type="text" autocomplete="username" placeholder="아이디를 입력하세요" onkeydown="if(event.key==='Enter')document.getElementById('af-pw').focus()">
        </div>
        <div>
          <label class="auth-label" for="af-pw">비밀번호</label>
          <input id="af-pw" class="auth-input" type="password" autocomplete="current-password" placeholder="비밀번호를 입력하세요" onkeydown="if(event.key==='Enter')doLogin()">
        </div>
        <p id="af-err" class="auth-error" role="alert" aria-live="polite"></p>
        <button onclick="doLogin()" id="af-login-btn" class="auth-primary" type="button">로그인</button>
        <div style="display:flex;justify-content:space-between;font-size:13px;margin-top:2px;gap:8px">
          <a href="#" onclick="switchAuthTab('findId');return false" class="auth-link">아이디 찾기</a>
          <a href="#" onclick="switchAuthTab('findpw');return false" class="auth-link">비밀번호 찾기</a>
          <a href="#" onclick="switchAuthTab('register');return false" class="auth-link">회원가입</a>
        </div>
        <div class="auth-divider"></div>
        <div style="text-align:center">
          <a href="javascript:openTenantPage()" style="color:#667062;text-decoration:none;font-size:13px;display:inline-flex;align-items:center;gap:6px">세입자 모바일 접속 <span aria-hidden="true" style="color:#8a9486">→</span></a>
        </div>
      </div>`,
    register: `
      <div style="text-align:center;margin-bottom:24px">
        <h1 class="auth-title" style="font-size:22px">회원가입</h1>
        <p class="auth-subtitle">가입 후 관리자 승인이 필요합니다.</p>
      </div>
      <div style="display:flex;flex-direction:column;gap:14px">
        <div>
          <label class="auth-label" for="af-reg-id">아이디 <span style="color:#c0352b">*</span></label>
          <div style="display:flex;gap:8px">
            <input id="af-reg-id" class="auth-input" type="text" autocomplete="username" placeholder="아이디" style="flex:1">
            <button onclick="checkIdDup()" class="btn btn-secondary" type="button" style="white-space:nowrap">중복확인</button>
          </div>
          <div id="af-reg-id-msg" style="font-size:12px;margin-top:6px;min-height:16px;color:#667062"></div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div>
            <label class="auth-label" for="af-reg-pw">비밀번호 <span style="color:#c0352b">*</span></label>
            <input id="af-reg-pw" class="auth-input" type="password" autocomplete="new-password" placeholder="4자리 이상">
          </div>
          <div>
            <label class="auth-label" for="af-reg-pw2">비밀번호 확인 <span style="color:#c0352b">*</span></label>
            <input id="af-reg-pw2" class="auth-input" type="password" autocomplete="new-password" placeholder="다시 입력">
          </div>
        </div>
        <div>
          <label class="auth-label" for="af-reg-name">이름 <span style="color:#c0352b">*</span></label>
          <input id="af-reg-name" class="auth-input" type="text" autocomplete="name" placeholder="실명">
        </div>
        <div>
          <label class="auth-label" for="af-reg-email">이메일 <span style="color:#c0352b">*</span></label>
          <input id="af-reg-email" class="auth-input" type="email" autocomplete="email" placeholder="email@example.com">
        </div>
        <div>
          <label class="auth-label" for="af-reg-phone">연락처</label>
          <input id="af-reg-phone" class="auth-input" type="text" autocomplete="tel" placeholder="010-0000-0000">
        </div>
        <p id="af-reg-err" class="auth-error" role="alert" aria-live="polite"></p>
        <button onclick="doRegister()" class="auth-primary" type="button">가입 신청</button>
        <div style="text-align:center;font-size:13px;margin-top:2px"><a href="#" onclick="switchAuthTab('login');return false" class="auth-link">로그인으로 돌아가기</a></div>
      </div>`,
    findId: `
      <div style="text-align:center;margin-bottom:24px">
        <h1 class="auth-title" style="font-size:22px">아이디 찾기</h1>
        <p class="auth-subtitle">가입 시 등록한 이메일을 입력하세요.</p>
      </div>
      <div style="display:flex;flex-direction:column;gap:16px">
        <div>
          <label class="auth-label" for="af-findid-email">이메일</label>
          <input id="af-findid-email" class="auth-input" type="email" placeholder="email@example.com">
        </div>
        <button onclick="doFindId()" class="auth-primary" type="button">아이디 찾기</button>
        <p id="af-findid-rs" class="auth-result" role="alert"></p>
        <div style="text-align:center;font-size:13px"><a href="#" onclick="switchAuthTab('login');return false" class="auth-link">로그인으로 돌아가기</a></div>
      </div>`,
    findpw: `
      <div style="text-align:center;margin-bottom:24px">
        <h1 class="auth-title" style="font-size:22px">비밀번호 찾기</h1>
        <p class="auth-subtitle">가입 시 등록한 이름과 이메일을 입력하세요.</p>
      </div>
      <div style="display:flex;flex-direction:column;gap:16px">
        <div>
          <label class="auth-label" for="af-findpw-name">이름</label>
          <input id="af-findpw-name" class="auth-input" type="text" placeholder="가입한 이름">
        </div>
        <div>
          <label class="auth-label" for="af-findpw-email">이메일</label>
          <input id="af-findpw-email" class="auth-input" type="email" placeholder="가입한 이메일">
        </div>
        <button onclick="doFindPw()" class="auth-primary" type="button">확인</button>
        <p id="af-findpw-rs" class="auth-result" role="alert"></p>
        <div style="text-align:center;font-size:13px"><a href="#" onclick="switchAuthTab('login');return false" class="auth-link">로그인으로 돌아가기</a></div>
      </div>`,
  }[tab]
  if (!html) return
  card.innerHTML = html
  const first = card.querySelector('input')
  if (first) setTimeout(() => first.focus(), 60)
}

function closeAuthModal(showApp) {
  if (_authScene) { try { _authScene.dispose() } catch (e) {} _authScene = null }
  const el = document.getElementById('auth-page')
  if (el) el.remove()
  if (showApp) {
    const app = document.getElementById('app')
    if (app) app.style.display = 'flex'
  }
}

function switchAuthTab(tab) {
  renderAuthTab(tab)
}

async function doLogin() {
  const id = document.getElementById('af-id').value.trim()
  const pw = document.getElementById('af-pw').value
  const err = document.getElementById('af-err')
  const idInput = document.getElementById('af-id')
  const pwInput = document.getElementById('af-pw')
  const showErr = (msg) => { err.textContent = msg; err.style.display = 'block' }
  err.style.display = 'none'
  if (idInput) idInput.style.borderColor = ''
  if (pwInput) pwInput.style.borderColor = ''
  if (!id) { showErr('아이디를 입력하세요.'); if (idInput) { idInput.style.borderColor = '#d9827d'; idInput.focus() } return }
  if (!pw) { showErr('비밀번호를 입력하세요.'); if (pwInput) { pwInput.style.borderColor = '#d9827d'; pwInput.focus() } return }

  const btn = document.getElementById('af-login-btn')
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="auth-spinner"></span>로그인 중...' }

  let r
  try {
    r = await login(id, pw)
  } catch (e) {
    showErr('로그인 처리 중 오류가 발생했습니다. 새로고침 후 다시 시도해주세요.')
    if (btn) { btn.disabled = false; btn.textContent = '로그인' }
    return
  }
  if (r.error) {
    showErr(r.error)
    if (pwInput) pwInput.style.borderColor = '#d9827d'
    if (btn) { btn.disabled = false; btn.textContent = '로그인' }
    return
  }
  // 인증 성공 즉시 앱 셸을 표시하고, 데이터 로드는 백그라운드로 진행
  closeAuthModal(true)
  applyAuthUI()
  if (typeof showAppLoading === 'function') showAppLoading()
  try { await Store.init() } catch (e) { console.warn('Store init failed:', e) }
  restorePageState()
  renderAll()
  updateStats()
  if (typeof hideAppLoading === 'function') hideAppLoading()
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
  document.querySelector('#auth-card .auth-primary')?.remove()
}

async function checkIdDup() {
  const id = document.getElementById('af-reg-id').value.trim()
  const msg = document.getElementById('af-reg-id-msg')
  if (!id) { msg.textContent = '아이디를 입력하세요.'; msg.style.color = '#d32f2f'; msg.style.display = 'block'; return }
  // 보안: users 테이블 직접 조회/로컬 캐시 기반 중복확인 제거.
  msg.textContent = '중복 여부는 가입 신청 시 서버에서 최종 확인됩니다. 아이디를 입력해 계속 진행하세요.'
  msg.style.color = '#555'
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
