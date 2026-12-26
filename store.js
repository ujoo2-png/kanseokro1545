/*
 * store.js — IndexedDB + Supabase 하이브리드 저장소
 * 간석로1545 관리자 시스템 v1.17.2
 * IndexedDB에 캐싱 + Supabase에 실시간 동기화
 */
const APP_VERSION = 'v1.36.0'

const IDB_DB_NAME = 'kanseokro1545_db'
const IDB_STORE_NAME = 'app_data'
const IDB_VERSION = 1
// password_hash는 클라이언트/로컬 캐시에 저장하지 않는다(보안).
const USER_SAFE_FIELDS = 'id,username,name,email,phone,role,unit_id,status,created_at,auth_id,must_change_password,last_password_change,updated_at,security_question'

// 초기 로드에서는 무거운 첨부파일(file_data)을 제외한다. 미리보기 열 때만 개별 요청한다.
const LIGHT_FIELDS = {
  contracts: 'id,unit_id,tenant,phone,email,emergency,emergency_rel,agency,bank_name,account_number,account_holder,welfare,rent,maintenance_fee,deposit,due_date,contract_start,contract_end,status,file_name,file_type,updated_at,change_reason,change_history',
  documents: 'id,title,category,description,file_name,file_type,created_at,updated_at',
  notices: 'id,title,content,date,sent,file_name,file_type,updated_at',
}
// 위 표에 있는 테이블은 초기 로드에서 file_data를 제외하므로 로컬 캐시의 첨부파일을 다시 업로드하지 않는다.
const HEAVY_FIELDS = Object.keys(LIGHT_FIELDS)

const Store = {
  version: APP_VERSION,
  _data: null,
  _key: 'kanseokro1545_data',
  _delKey: 'kanseokro1545_deleted_ids',
  _idCounter: 0,
  _idSalt: Math.floor(Math.random() * 1000000),
  _db: null,
  _lastSnapshot: null,

  /** 다음 동기화에서 전송할 행 ID 등록 */
  _queueSync(table, id) {
    if (!id) return
    const pending = this._pendingSync || (this._pendingSync = {})
    if (!pending[table]) pending[table] = []
    if (!pending[table].includes(id)) pending[table].push(id)
  },

  /** 비교용 스냅샷 (updatedAt/첨부파일은 변경 감지에서 제외) */
  _snapshot() {
    const tables = ['buildings','units','contracts','meters','bills','payments','users','notices','prepaids','depositDeductions','inquiries','maintenanceCategories','maintenanceRecords','notifications','documents']
    const plain = obj => {
      if (!obj || typeof obj !== 'object') return obj
      const { updatedAt, fileData, ...rest } = obj
      return rest
    }
    const snap = {}
    for (const t of tables) snap[t] = (this._data[t] || []).map(item => ({ id: item.id, json: JSON.stringify(plain(item)) }))
    this._lastSnapshot = snap
  },

  /** 첨부파일은 미리보기 요청 시에만 개별 조회 */
  async fetchFileData(table, id) {
    const sb = getSupabase()
    if (!sb) return null
    try {
      const { data } = await sb.from(this._sbTable(table)).select('file_data').eq('id', id).maybeSingle()
      if (data) {
        const row = (this._data[table] || []).find(x => x.id === id)
        if (row) row.fileData = data.file_data || null
        return data.file_data || null
      }
    } catch (e) { console.warn('파일 로드 실패:', table, e.message) }
    return null
  },

  _stampUpdatedAt() {
    const prev = this._lastSnapshot || {}
    const now = new Date().toISOString()
    const pending = this._pendingSync || {}
    const tables = ['buildings','units','contracts','meters','bills','payments','users','notices','prepaids','depositDeductions','inquiries','maintenanceCategories','maintenanceRecords','notifications','documents']
    const plain = obj => {
      if (!obj || typeof obj !== 'object') return obj
      const { updatedAt, fileData, ...rest } = obj
      return rest
    }
    for (const t of tables) {
      const prevMap = new Map()
      for (const row of (prev[t] || [])) prevMap.set(row.id, row.json)
      for (const item of (this._data[t] || [])) {
        if (!item || typeof item !== 'object') continue
        const json = JSON.stringify(plain(item))
        if (prevMap.get(item.id) !== json) {
          item.updatedAt = now
          if (!pending[t]) pending[t] = []
          if (!pending[t].includes(item.id)) pending[t].push(item.id)
        }
      }
    }
    const snap = {}
    for (const t of tables) snap[t] = (this._data[t] || []).map(item => ({ id: item.id, json: JSON.stringify(plain(item)) }))
    this._lastSnapshot = snap
  },

  // ===== IndexedDB Helpers =====
  _openDB() {
    if (this._db) return Promise.resolve(this._db)
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_DB_NAME, IDB_VERSION)
      req.onupgradeneeded = (e) => {
        const db = e.target.result
        if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
          db.createObjectStore(IDB_STORE_NAME)
        }
      }
      req.onsuccess = (e) => {
        this._db = e.target.result
        resolve(this._db)
      }
      req.onerror = (e) => reject(e.target.error)
    })
  },

  async _idbGet(key) {
    const db = await this._openDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, 'readonly')
      const store = tx.objectStore(IDB_STORE_NAME)
      const req = store.get(key)
      req.onsuccess = () => resolve(req.result)
      req.onerror = (e) => reject(e.target.error)
    })
  },

  async _idbSet(key, value) {
    const db = await this._openDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, 'readwrite')
      const store = tx.objectStore(IDB_STORE_NAME)
      const req = store.put(value, key)
      req.onsuccess = () => resolve()
      req.onerror = (e) => reject(e.target.error)
    })
  },

  _getDeletedIds() {
    try { return JSON.parse(localStorage.getItem(this._delKey) || '{}') } catch { return {} }
  },
  _saveDeletedIds(map) {
    localStorage.setItem(this._delKey, JSON.stringify(map))
  },
  _addDeletedId(table, id) {
    const map = this._getDeletedIds()
    if (!map[table]) map[table] = []
    if (!map[table].includes(id)) {
      map[table].push(id)
      this._saveDeletedIds(map)
    }
    this._logDeletedId(table, id)
  },

  _nextId() {
    this._idCounter++
    return Date.now() * 1000000 + this._idSalt + this._idCounter
  },

  _sbTable(name) {
    const map = { buildings:'buildings', units:'units', contracts:'contracts', meters:'meters', bills:'bills', payments:'payments', users:'users', notices:'notices', prepaids:'prepaids', depositDeductions:'deposit_deductions', inquiries:'inquiries', maintenanceCategories:'maintenance_categories', maintenanceRecords:'maintenance_records', notifications:'notifications', documents:'documents' }
    return map[name]
  },

  _toSnake(obj) {
    const convert = k => k.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase()
    // Supabase의 date/timestamptz 컬럼은 빈 문자열('')을 거부한다. DB 전송 시에만 null로 정규화.
    const norm = v => {
      if (v === '') return null
      if (Array.isArray(v)) return v.map(x => typeof x === 'object' && x ? this._toSnake(x) : (x === '' ? null : x))
      if (v && typeof v === 'object') return this._toSnake(v)
      return v
    }
    if (Array.isArray(obj)) return obj.map(v => typeof v === 'object' && v ? this._toSnake(v) : norm(v))
    if (obj && typeof obj === 'object') {
      const out = {}
      for (const k of Object.keys(obj)) {
        if (k === 'id') { out.id = obj[k]; continue }
        out[convert(k)] = norm(obj[k])
      }
      return out
    }
    return norm(obj)
  },

  _toCamel(obj) {
    const convert = k => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
    if (Array.isArray(obj)) return obj.map(v => typeof v === 'object' && v ? this._toCamel(v) : v)
    if (obj && typeof obj === 'object') {
      const out = {}
      for (const k of Object.keys(obj)) {
        if (k === 'id') { out.id = obj[k]; continue }
        out[convert(k)] = obj[k]
      }
      return out
    }
    return obj
  },

  async _sbSync(table, data) {
    const sb = getSupabase()
    if (!sb) return
    try {
      const snake = this._toSnake(data)
      if (table === 'users') delete snake.password
      if (snake.id && snake.id > 0) {
        const { id, ...rest } = snake
        await sb.from(this._sbTable(table)).upsert({ id, ...rest })
      } else {
        const { data: inserted } = await sb.from(this._sbTable(table)).insert(snake).select()
        if (inserted && inserted[0]) Object.assign(data, this._toCamel(inserted[0]))
      }
    } catch (e) { console.warn('Supabase sync error:', table, e) }
  },

  async _sbDelete(table, id) {
    const sb = getSupabase()
    if (!sb) return
    try { await sb.from(this._sbTable(table)).delete().eq('id', id) } catch (e) { console.warn('Supabase delete error:', table, e) }
  },

  _resetData() {
    return {
      users: [], buildings: [], units: [], contracts: [], meters: [], bills: [], payments: [],
      prepaids: [], depositDeductions: [], notices: [], inquiries: [], maintenanceCategories: [],
      maintenanceRecords: [], notifications: [], passwordResetRequests: [], documents: [],
    }
  },

  async _readLocalData() {
    try {
      const idbData = await this._idbGet(this._key)
      if (idbData) return idbData
    } catch (e) { /* ignore */ }
    try {
      const raw = localStorage.getItem(this._key)
      if (raw) return JSON.parse(raw)
    } catch (e) { /* ignore */ }
    return this._resetData()
  },

  /** 로그인 전 사용자 캐시만 복원 (Supabase 조회/업로드 없음) — Auth 비밀번호가 다른 구계정 폴백용 */
  async loadLocalUsers() {
    // 보안: 사용자/해시 로컬 복원 금지
    try { localStorage.removeItem('kanseokro1545_users') } catch (e) {}
    if (this._data) this._data.users = []
    return []
  },

  async _loadTombstones() {
    const sb = getSupabase()
    if (!sb) return
    try {
      const { data } = await sb.from('deleted_ids').select('table_name,record_id')
      if (!data) return
      const map = this._getDeletedIds()
      for (const row of data) {
        if (!map[row.table_name]) map[row.table_name] = []
        if (!map[row.table_name].includes(row.record_id)) map[row.table_name].push(row.record_id)
      }
      this._saveDeletedIds(map)
    } catch (e) { /* 테이블 미적용 시 무시 */ }
  },

  async _logDeletedId(table, id) {
    const sb = getSupabase()
    if (!sb) return
    try { await sb.from('deleted_ids').upsert({ table_name: table, record_id: id }) } catch (e) { /* ignore */ }
  },

  async _migratePasswords() {
    // 보안: 레거시 평문 비밀번호 필드만 제거(해시 생성/저장 안 함)
    for (const u of (this._data.users || [])) {
      if (u.password) u.password = null
      if (u.passwordHash) u.passwordHash = null
    }
  },

  async init() {
    // 로컬 캐시 읽기와 tombstone 조회를 병렬로 수행
    const [local] = await Promise.all([this._readLocalData(), this._loadTombstones()])
    if (local && Array.isArray(local.users)) local.users = [] // 보안: 사용자 캐시 제거
    try { localStorage.removeItem('kanseokro1545_users') } catch (e) {}
    this._data = this._resetData()
    this._pendingSync = {}
    await this._loadFromSupabase(local)
    this._ensureArrays()
    this._dedupeById()
    await this._migratePasswords()
    this._dedupeUsers()
    this._dedupeMaintenanceCategories()
    this._migrateMeterDates()
    // 이미 Supabase에 있는 데이터를 다시 올리지 않도록 현재 상태를 스냅샷으로 확정
    this._snapshot()
    this.save()
    return this._data
  },

  _ensureArrays() {
    const tables = ['buildings','contracts','users','prepaids','depositDeductions','inquiries','units','meters','bills','payments','notices','maintenanceCategories','maintenanceRecords','notifications','passwordResetRequests','documents']
    for (const t of tables) if (!this._data[t]) this._data[t] = []
  },

  async _loadFromSupabase(local) {
    const sb = getSupabase()
    const tables = ['buildings','units','contracts','meters','bills','payments','users','notices','prepaids','depositDeductions','inquiries','maintenanceCategories','maintenanceRecords','notifications','documents']
    const deletedIds = this._getDeletedIds()

    // 15개 테이블을 직렬로 기다리지 않고 병렬 조회
    const loaded = await Promise.all(tables.map(async table => {
      let remote = null
      if (sb) {
        try {
          const fields = table === 'users' ? USER_SAFE_FIELDS : (LIGHT_FIELDS[table] || '*')
          const { data } = await sb.from(this._sbTable(table)).select(fields)
          if (data) remote = this._toCamel(data)
        } catch (e) { console.warn('Supabase load error:', table, e) }
      }
      return { table, remote }
    }))

    for (const { table, remote } of loaded) {
      const skip = deletedIds[table] || []
      const merged = remote ? remote.filter(r => !skip.includes(r.id)) : []
      const localRows = (table === 'users') ? [] : ((local && local[table]) ? local[table] : [])
      for (const l of localRows) {
        if (skip.includes(l.id)) continue
        const idx = merged.findIndex(x => x.id === l.id)
        if (idx > -1) {
          const r = merged[idx]
          const combined = { ...r }
          let filled = false
          for (const [k, v] of Object.entries(l)) {
            // 경량 조회 테이블의 fileData는 로컬 캐시값일 뿐이다. 이를 다시 업로드하면
            // 수 MB짜리 Base64가 매 로그인마다 재전송되어 첫 화면이 매우 느려진다.
            if (HEAVY_FIELDS.includes(table) && k === 'fileData') continue
            if (r[k] === undefined || r[k] === null || r[k] === '') { combined[k] = v; filled = true }
          }
          merged[idx] = combined
          if (filled) this._queueSync(table, l.id)
        } else {
          merged.push(l)
          this._queueSync(table, l.id) // 원격에 없는 로컬 행만 업로드
        }
      }
      this._data[table] = merged
    }
  },

  /** 같은 ID 행은 필드 단위로 합침 (새 ID를 만들지 않음) */
  _dedupeById() {
    const keys = ['bills','payments','units','buildings','contracts','meters','notices','prepaids','depositDeductions','users','inquiries','maintenanceCategories','maintenanceRecords','notifications','documents']
    for (const key of keys) {
      const arr = this._data[key]
      if (!arr) continue
      const byId = new Map()
      for (const item of arr) {
        if (!byId.has(item.id)) { byId.set(item.id, { ...item }); continue }
        const target = byId.get(item.id)
        for (const [k, v] of Object.entries(item)) {
          if (target[k] === undefined || target[k] === null || target[k] === '') target[k] = v
        }
      }
      this._data[key] = [...byId.values()]
    }
  },

  /** 같은 아이디 계정을 하나로 합침 (기기별로 생긴 중복 로그인 장애 방지) */
  _dedupeUsers() {
    const users = this._data.users || []
    const groups = new Map()
    for (const u of users) {
      const key = String(u.username || '').trim().toLowerCase() || String(u.id)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(u)
    }
    const kept = []
    for (const group of groups.values()) {
      group.sort((a, b) => {
        const aa = a.status === 'active' ? 0 : 1
        const bb = b.status === 'active' ? 0 : 1
        return aa - bb || Number(a.id) - Number(b.id)
      })
      const primary = { ...group[0] }
      // 중복이 없으면 매 로그인마다 users 테이블을 불필요하게 upsert하지 않는다.
      if (group.length > 1) this._queueSync('users', primary.id)
      for (const dup of group.slice(1)) {
        for (const [k, v] of Object.entries(dup)) {
          if (primary[k] === undefined || primary[k] === null || primary[k] === '') primary[k] = v
        }
        if (Number(dup.id) > 0) this._sbDelete('users', dup.id)
      }
      kept.push(primary)
    }
    this._data.users = kept
  },

  /** 같은 이름의 유지보수 카테고리 중복 제거 (name unique 제약 409 방지) */
  _dedupeMaintenanceCategories() {
    const cats = this._data.maintenanceCategories || []
    const keepByKey = new Map()
    const removeIds = []
    for (const c of cats) {
      const key = String(c.name || '').trim().toLowerCase()
      if (!key) continue
      if (keepByKey.has(key)) removeIds.push(c.id)
      else keepByKey.set(key, c.id)
    }
    if (!removeIds.length) return
    for (const rec of (this._data.maintenanceRecords || [])) {
      if (!removeIds.includes(rec.categoryId)) continue
      const old = cats.find(c => c.id === rec.categoryId)
      const key = String((old && old.name) || '').trim().toLowerCase()
      if (keepByKey.has(key)) {
        rec.categoryId = keepByKey.get(key)
        this._queueSync('maintenanceRecords', rec.id)
      }
    }
    this._data.maintenanceCategories = cats.filter(c => !removeIds.includes(c.id))
    removeIds.forEach(id => this._sbDelete('maintenanceCategories', id))
  },

  /** 검침 날짜가 number면 문자열(yyyy-mm-dd)로 변환 (엑셀 serial number 방어) */
  _migrateMeterDates() {
    const meters = this._data.meters
    if (!meters) return
    let changed = false
    for (const m of meters) {
      if (typeof m.date === 'number') {
        const d = new Date((m.date - 25569) * 86400 * 1000)
        m.date = isNaN(d.getTime()) ? String(m.date) : d.toISOString().slice(0, 10)
        changed = true
      }
    }
    // init() 마지막 save()에서 한 번만 반영한다. 여기서 save()를 또 부르면 초기화 중 불필요한 업로드가 발생한다.
    return changed
  },

  /** 모든 데이터를 빈 배열로 초기화 */
  _reset() {
    this._data = {
      users: [],
      buildings: [],
      units: [],
      contracts: [],
      meters: [],
      bills: [],
      payments: [],
      prepaids: [],
      depositDeductions: [],
      notices: [],
      inquiries: [],
      maintenanceCategories: [],
      maintenanceRecords: [],
      notifications: [],
      passwordResetRequests: [],
      documents: [],
    }
    // save() 호출하지 않음 (init()에서 호출)
  },

  /** IndexedDB 저장 + Supabase 동기화 */
  save() {
    this._invalidateUnitMap()
    this._stampUpdatedAt()
    // 보안: 다른 사용자 목록/비밀번호 해시/개인정보를 로컬 캐시에 남기지 않는다.
    const cacheData = { ...this._data, users: [] }
    try { localStorage.removeItem('kanseokro1545_users') } catch(e) {}
    // IndexedDB에 비동기로 저장 (백그라운드). 실패 시에만 localStorage 폴백.
    this._idbSet(this._key, cacheData).catch(e => {
      console.warn('IndexedDB save failed:', e)
      try { localStorage.setItem(this._key, JSON.stringify(cacheData)) } catch (le) {}
    })
    // 초기 화면 블로킹을 막기 위해 localStorage 폴백 쓰기는 유휴 시점으로 지연
    if (typeof setTimeout === 'function') {
      clearTimeout(this._lsTimer)
      this._lsTimer = setTimeout(() => {
        try { localStorage.setItem(this._key, JSON.stringify(cacheData)) } catch (le) {}
      }, 1500)
    }
    this._sbSaveAll()
  },

  async _sbSaveAll() {
    const sb = getSupabase()
    if (!sb) return
    // 변경된 행만 전송한다. 전체 테이블을 매번 upsert하면 documents의 큰 파일 때문에 500/타임아웃이 난다.
    const pending = this._pendingSync || {}
    const tables = ['buildings','units','contracts','meters','bills','payments','users','notices','prepaids','depositDeductions','inquiries','maintenanceCategories','maintenanceRecords','notifications','documents']
    for (const table of tables) {
      const ids = pending[table]
      const all = this._data[table] || []
      const items = ids && ids.length ? all.filter(x => ids.includes(x.id)) : []
      if (!items.length) continue
      const snake = this._toSnake(items)
      if (table === 'users') snake.forEach(u => { delete u.password; delete u.password_hash; })
      try {
        await sb.from(this._sbTable(table)).upsert(snake, { onConflict: 'id' })
        delete pending[table] // 성공한 테이블만 큐에서 제거 → 실패 건은 다음 save()에서 재시도
      } catch (e) { console.warn('Supabase save:', table, e.message) }
    }
  },

  // Users (Auth)
  /** @returns {Array} 사용자 목록 */
  getUsers() { return this._data.users || [] },
  /** 사용자 추가 */
  addUser(u) {
    const users = this.getUsers()
    const user = { id: this._nextId(), createdAt: new Date().toISOString().slice(0, 10), ...u }
    users.push(user)
    this._data.users = users
    this._sbSync('users', user)
    this.save()
  },
  /** 사용자 수정 */
  updateUser(id, data) {
    const idx = this._data.users.findIndex(x => x.id === id)
    if (idx > -1) this._data.users[idx] = { ...this._data.users[idx], ...data }
    this._sbSync('users', id ? this._data.users?.find(x => x.id === id) : null)
    this.save()
  },
  /** 사용자 삭제 */
  deleteUser(id) {
    this._addDeletedId('users', id)
    this._data.users = (this._data.users || []).filter(x => x.id !== id)
    this._sbDelete('users', id)
    this.save()
  },
  /** username으로 사용자 찾기 */
  findUserByUsername(username) {
    return (this._data.users || []).find(u => u.username === username)
  },
  /** email로 사용자 찾기 */
  findUserByEmail(email) {
    return (this._data.users || []).find(u => u.email === email)
  },
  /** phone으로 사용자 찾기 */
  findUserByPhone(phone) {
    return (this._data.users || []).find(u => u.phone === phone)
  },

  // Password Reset Requests
  /** @returns {Array} 비밀번호 초기화 요청 목록 */
  getPasswordResetRequests() { return this._data.passwordResetRequests || [] },
  /** 비밀번호 초기화 요청 추가 */
  addPasswordResetRequest(req) {
    const request = { id: this._nextId(), status: 'pending', createdAt: new Date().toISOString(), ...req }
    this._data.passwordResetRequests.push(request)
    this.save()
    return request
  },
  /** 비밀번호 초기화 요청 승인 (임시 비밀번호 반환) */
  async approvePasswordResetRequest(id) {
    const req = (this._data.passwordResetRequests || []).find(r => r.id === id)
    if (!req || req.status !== 'pending') return null
    const tempPw = 'pw' + Math.random().toString(36).slice(-8)
    req.status = 'approved'
    req.tempPassword = tempPw
    req.resolvedAt = new Date().toISOString()
    const user = this.findUserByUsername(req.username)
    let authSyncError = null
    if (user) {
      let authDone = false
      try {
        const sb = getSupabase()
        if (sb && user.authId) {
          const { data: sessionData } = await sb.auth.getSession()
          if (sessionData?.session) {
            const { error } = await sb.rpc('app_set_password', { p_auth_id: user.authId, p_password: tempPw })
            authDone = !error
          }
        }
      } catch (e) { /* RPC 미배포/세션 없음 → 로컬 해시로 처리 */ }
      // 서버리스(서비스 롤) 경로로 Supabase Auth 비밀번호도 동기화 시도 (새 브라우저 로그인 보장)
      if (!authDone && typeof adminResetAuthPassword === 'function') {
        const r = await adminResetAuthPassword(user, tempPw)
        authDone = !!(r && r.ok)
        if (!authDone) authSyncError = (r && r.error) || 'Auth 비밀번호 동기화 실패'
      }
      // 보안: 비밀번호 해시는 로컬에 저장하지 않는다 (Supabase Auth 단일 인증)
      this.updateUser(user.id, { passwordHash: null, password: null, mustChangePassword: true })
    }
    this.save()
    return { tempPw, authSyncError }
  },
  /** 비밀번호 초기화 요청 거절 */
  rejectPasswordResetRequest(id) {
    const req = (this._data.passwordResetRequests || []).find(r => r.id === id)
    if (!req || req.status !== 'pending') return false
    req.status = 'rejected'
    req.resolvedAt = new Date().toISOString()
    this.save()
    return true
  },
  /** 비밀번호 변경 */
  async changePassword(userId, currentPw, newPw) {
    const user = (this._data.users || []).find(u => u.id === userId)
    if (!user) return { error: '사용자를 찾을 수 없습니다.' }
    try {
      const sb = getSupabase()
      if (!sb || !user.email) return { error: 'Supabase 인증 연결이 필요합니다.' }
      const { error: signError } = await sb.auth.signInWithPassword({ email: user.email, password: currentPw })
      if (signError) return { error: '현재 비밀번호가 일치하지 않습니다.' }
      const { error } = await sb.auth.updateUser({ password: newPw })
      if (error) return { error: error.message }
    } catch (e) { return { error: e.message || '비밀번호 변경 실패' } }
    // 보안: 비밀번호 해시는 로컬에 저장하지 않는다 (Supabase Auth 단일 인증)
    this.updateUser(userId, { passwordHash: null, password: null, mustChangePassword: false, lastPasswordChange: new Date().toISOString() })
    return { ok: true }
  },
  /** 프로필 수정 */
  updateProfile(userId, data) {
    const user = (this._data.users || []).find(u => u.id === userId)
    if (!user) return { error: '사용자를 찾을 수 없습니다.' }
    if (data.email && data.email !== user.email) {
      const dup = this.findUserByEmail(data.email)
      if (dup && dup.id !== userId) return { error: '이미 사용 중인 이메일입니다.' }
    }
    this.updateUser(userId, data)
    return { ok: true }
  },

  // Buildings
  /** @returns {Array} 건물 목록 */
  getBuildings() { return this._data.buildings },
  /** 건물 추가 (id=Date.now) */
  addBuilding(b) { this._data.buildings.push({ id: this._nextId(), ...b }); this.save() },
  /** 건물 수정 (id 기준 병합) */
  updateBuilding(id, data) {
    const idx = this._data.buildings.findIndex(x => x.id === id)
    if (idx > -1) { this._data.buildings[idx] = { ...this._data.buildings[idx], ...data }; this.save() }
  },
  /** 건물 삭제 (관련 데이터 유지) */
  deleteBuilding(id) {
    this._addDeletedId('buildings', id)
    this._data.buildings = this._data.buildings.filter(x => x.id !== id)
    this._sbDelete('buildings', id)
    this.save()
  },

  // Units
  /** @returns {Array} 세대 목록 */
  getUnits() { return this._data.units },
  /** @returns {Map<number, object>} 세대 ID → 세대 객체 Map (O(1) 조회) */
  getUnitMap() {
    if (!this._unitMap) {
      this._unitMap = new Map()
      for (const u of (this._data.units || [])) this._unitMap.set(u.id, u)
    }
    return this._unitMap
  },
  /** 세대 Map 초기화 (데이터 변경 시 호출) */
  _invalidateUnitMap() { this._unitMap = null },
  /** 세대 추가 */
  addUnit(u) { const unit = { id: this._nextId(), ...u }; this._data.units.push(unit); this._invalidateUnitMap(); this._sbSync('units', unit); this.save() },
  /** 세대 수정 */
  updateUnit(id, data) {
    const idx = this._data.units.findIndex(u => u.id === id)
    if (idx > -1) { this._data.units[idx] = { ...this._data.units[idx], ...data }; this._invalidateUnitMap(); this._sbSync('units', this._data.units[idx]); this.save() }
  },
  /** 세대 삭제 + 연결된 검침/청구/수납/계약 모두 제거 */
  deleteUnit(id) {
    const forDelete = ['meters','bills','payments','prepaids','depositDeductions','contracts'].map(t => {
      const items = (this._data[t] || []).filter(x => x.unitId === id)
      items.forEach(item => { this._addDeletedId(t, item.id); this._sbDelete(t, item.id) })
      return t
    })
    this._data.units = this._data.units.filter(u => u.id !== id)
    this._data.meters = this._data.meters.filter(m => m.unitId !== id)
    this._data.bills = this._data.bills.filter(b => b.unitId !== id)
    this._data.payments = this._data.payments.filter(p => p.unitId !== id)
    this._data.prepaids = (this._data.prepaids || []).filter(p => p.unitId !== id)
    this._data.depositDeductions = (this._data.depositDeductions || []).filter(d => d.unitId !== id)
    this._data.contracts = this._data.contracts.filter(c => c.unitId !== id)
    this._addDeletedId('units', id)
    this._invalidateUnitMap()
    this._sbDelete('units', id)
    this.save()
  },

  // Contracts
  /** @returns {Array} 계약 목록 */
  getContracts() { return this._data.contracts },
  /** 계약 추가 */
  addContract(c) { this._data.contracts.push({ id: this._nextId(), ...c }); this.save() },
  /** 계약 수정 */
  updateContract(id, data) {
    const idx = this._data.contracts.findIndex(x => x.id === id)
    if (idx > -1) {
      this._data.contracts[idx] = { ...this._data.contracts[idx], ...data }
      // 첨부파일은 변경 감지에서 제외했으므로 명시적으로 동기화 큐에 넣는다.
      if ('fileData' in data) this._queueSync('contracts', id)
      this.save()
    }
  },
  /** 계약 삭제 */
  deleteContract(id) {
    this._addDeletedId('contracts', id)
    this._data.contracts = this._data.contracts.filter(x => x.id !== id)
    this._sbDelete('contracts', id)
    this.save()
  },
  /** 만료된 계약 자동 상태 전환 (ended) — 처리된 건수 반환 */
  expireOldContracts() {
    const today = new Date().toISOString().slice(0, 10)
    let count = 0
    for (const c of (this._data.contracts || [])) {
      if (c.status === 'active' && c.contractEnd && c.contractEnd < today) {
        c.status = 'ended'
        count++
      }
    }
    if (count) this.save()
    return count
  },

  // Meters
  /** @returns {Array} 검침 데이터 목록 */
  getMeters() { return this._data.meters },
  /** 검침 추가 */
  addMeter(m) { this._data.meters.push({ id: this._nextId(), ...m }); this.save() },
  /** 검침 수정 */
  updateMeter(id, data) {
    const idx = this._data.meters.findIndex(m => m.id === id)
    if (idx > -1) { this._data.meters[idx] = { ...this._data.meters[idx], ...data }; this.save() }
  },
  /** 검침 삭제 */
  deleteMeter(id) {
    this._addDeletedId('meters', id)
    this._data.meters = this._data.meters.filter(m => m.id !== id)
    this._sbDelete('meters', id)
    this.save()
  },
  /** 검침 일괄 삭제 (save 호출 없음) */
  deleteMeters(ids) {
    ids.forEach(id => this._addDeletedId('meters', id))
    this._data.meters = (this._data.meters || []).filter(m => !ids.includes(m.id))
  },

  // Bills
  /** @returns {Array} 청구 목록 */
  getBills() { return this._data.bills },
  /** 청구 추가 */
  addBill(b) { this._data.bills.push({ id: this._nextId(), ...b }); this.save() },
  /** 청구 일괄 추가 (save 호출 없음 — 호출 후 save() 필요) */
  addBillNoSave(b) { this._data.bills.push({ id: this._nextId(), ...b }) },
  /** 청구 수정 (주로 status 업데이트) */
  updateBill(id, data) {
    const idx = this._data.bills.findIndex(b => b.id === id)
    if (idx > -1) { this._data.bills[idx] = { ...this._data.bills[idx], ...data }; this.save() }
  },
  /** 청구 삭제 */
  deleteBill(id) {
    this._addDeletedId('bills', id)
    this._data.bills = (this._data.bills || []).filter(b => b.id !== id)
    this._sbDelete('bills', id)
    this.save()
  },
  /** 청구 일괄 삭제 (save 호출 없음) */
  deleteBills(ids) {
    ids.forEach(id => this._addDeletedId('bills', id))
    this._data.bills = (this._data.bills || []).filter(b => !ids.includes(b.id))
  },
  /** 년월로 청구 일괄 삭제 (save 호출 없음) */
  deleteBillsByYearMonth(ym) {
    const ids = (this._data.bills || []).filter(b => b.yearMonth === ym).map(b => b.id)
    ids.forEach(id => this._addDeletedId('bills', id))
    this._data.bills = (this._data.bills || []).filter(b => b.yearMonth !== ym)
  },
  /** 전체 청구 삭제 */
  deleteAllBills() {
    (this._data.bills || []).forEach(b => this._addDeletedId('bills', b.id))
    this._data.bills = []
    this.save()
  },

  // Payments
  /** @returns {Array} 수납 목록 */
  getPayments() { return this._data.payments },
  /** 수납 등록 */
  addPayment(p) { this._data.payments.push({ id: this._nextId(), ...p }); this.save() },
  /** 수납 추가 (save 호출 없음 — 호출 후 save() 필요) */
  addPaymentNoSave(p) { this._data.payments.push({ id: this._nextId(), ...p }) },
  /** 수납 삭제 */
  deletePayment(id) {
    this._addDeletedId('payments', id)
    this._data.payments = this._data.payments.filter(p => p.id !== id)
    this._sbDelete('payments', id)
    this.save()
  },
  /**
   * 특정 청구건의 총 납부액 계산
   * @param {number} billId
   * @returns {number}
   */
  getPaidTotal(billId) {
    return this._data.payments.filter(p => p.billId === billId).reduce((s, p) => s + p.amount, 0)
  },
  /**
   * 미납/부분납 청구 목록 (연체일 계산 포함)
   * @param {number} [unitId] - 특정 세대 필터
   * @returns {Array} { bill, paid, unpaid, overdueDays }
   */
  getOverdueBills(unitId) {
    const today = new Date()
    const bills = this._data.bills.filter(b => {
      if (b.status === 'paid') return false
      if (unitId && b.unitId !== unitId) return false
      return true
    })
    return bills.map(b => {
      const paid = this.getPaidTotal(b.id)
      const unpaid = b.total - paid
      const dueDate = b.yearMonth + '-' + String(b.dueDate || 10).padStart(2, '0')
      const due = new Date(dueDate + 'T23:59:59')
      const overdueDays = Math.max(0, Math.floor((today - due) / (1000 * 60 * 60 * 24)))
      return { bill: b, paid, unpaid, overdueDays }
    }).filter(item => item.unpaid > 0)
  },

  // Prepaids (선수금)
  /** @returns {Array} 선수금 목록 */
  getPrepaids() { return this._data.prepaids || [] },
  /** 선수금 등록 */
  addPrepaid(p) {
    this._data.prepaids.push({ id: this._nextId(), balance: p.amount, createdAt: new Date().toISOString().slice(0, 10), ...p })
    this.save()
  },
  /** 특정 세대 선수금 총 잔액 */
  getPrepaidBalance(unitId) {
    if (!this._data.prepaids) this._data.prepaids = []
    return this._data.prepaids.filter(p => p.unitId === unitId).reduce((s, p) => s + p.balance, 0)
  },
  /** 선수금 차감 (generateBills에서 호출). 차감 후 남은 잔액 반환 */
  deductPrepaid(unitId, amount) {
    let remaining = amount
    const entries = (this._data.prepaids || []).filter(p => p.unitId === unitId && p.balance > 0)
    for (const entry of entries) {
      if (remaining <= 0) break
      const deduct = Math.min(entry.balance, remaining)
      entry.balance -= deduct
      remaining -= deduct
    }
    this.save()
    return remaining
  },
  /** 선수금 삭제 */
  deletePrepaid(id) {
    this._addDeletedId('prepaids', id)
    this._data.prepaids = (this._data.prepaids || []).filter(p => p.id !== id)
    this._sbDelete('prepaids', id)
    this.save()
  },

  // Deposit Deductions (보증금 차감)
  /** @returns {Array} 보증금 차감 목록 */
  getDepositDeductions() { return this._data.depositDeductions || [] },
  /** 보증금 차감 등록 (payment 생성 포함) */
  addDepositDeduction(d) {
    this._data.depositDeductions.push({ id: this._nextId(), createdAt: new Date().toISOString().slice(0, 10), ...d })
    this.save()
  },
  /** 보증금 차감 내역 삭제 */
  deleteDepositDeduction(id) {
    this._addDeletedId('depositDeductions', id)
    this._data.depositDeductions = (this._data.depositDeductions || []).filter(d => d.id !== id)
    this._sbDelete('depositDeductions', id)
    this.save()
  },

  // Inquiries
  getInquiries() { return this._data.inquiries || [] },
  addInquiry(n) { this._data.inquiries.push({ id: this._nextId(), createdAt: new Date().toISOString().slice(0, 10), ...n }); this.save() },
  updateInquiry(id, data) {
    const idx = this._data.inquiries.findIndex(x => x.id === id)
    if (idx > -1) { this._data.inquiries[idx] = { ...this._data.inquiries[idx], ...data }; this.save() }
  },
  deleteInquiry(id) {
    this._addDeletedId('inquiries', id)
    this._data.inquiries = (this._data.inquiries || []).filter(x => x.id !== id)
    this._sbDelete('inquiries', id)
    this.save()
  },

  // Notices
  /** @returns {Array} 공지 목록 */
  getNotices() { return this._data.notices },
  /** 공지 추가 */
  addNotice(n) { this._data.notices.push({ id: this._nextId(), ...n }); this.save() },
  /** 공지 수정 (sent/발송시간) */
  updateNotice(id, data) {
    const idx = this._data.notices.findIndex(n => n.id === id)
    if (idx > -1) {
      this._data.notices[idx] = { ...this._data.notices[idx], ...data }
      if ('fileData' in data) this._queueSync('notices', id)
      this.save()
    }
  },
  /** 공지 삭제 */
  deleteNotice(id) {
    this._addDeletedId('notices', id)
    this._data.notices = (this._data.notices || []).filter(n => n.id !== id)
    this._sbDelete('notices', id)
    this.save()
  },

  // Maintenance Categories
  getMaintenanceCategories() { return this._data.maintenanceCategories || [] },
  addMaintenanceCategory(c) { this._data.maintenanceCategories.push({ id: this._nextId(), ...c }); this.save() },
  deleteMaintenanceCategory(id) {
    this._addDeletedId('maintenanceCategories', id)
    this._data.maintenanceCategories = (this._data.maintenanceCategories || []).filter(x => x.id !== id)
    this._sbDelete('maintenanceCategories', id)
    this.save()
  },

  // Maintenance Records
  getMaintenanceRecords() { return this._data.maintenanceRecords || [] },
  addMaintenanceRecord(r) { this._data.maintenanceRecords.push({ id: this._nextId(), ...r }); this.save() },
  updateMaintenanceRecord(id, data) {
    const idx = this._data.maintenanceRecords.findIndex(x => x.id === id)
    if (idx > -1) { this._data.maintenanceRecords[idx] = { ...this._data.maintenanceRecords[idx], ...data }; this.save() }
  },
  deleteMaintenanceRecord(id) {
    this._addDeletedId('maintenanceRecords', id)
    this._data.maintenanceRecords = (this._data.maintenanceRecords || []).filter(x => x.id !== id)
    this._sbDelete('maintenanceRecords', id)
    this.save()
  },

  // Notifications
  getNotifications() { return this._data.notifications || [] },
  addNotification(n) { this._data.notifications.push({ id: this._nextId(), ...n }); this.save() },
  updateNotification(id, data) {
    const idx = this._data.notifications.findIndex(x => x.id === id)
    if (idx > -1) { this._data.notifications[idx] = { ...this._data.notifications[idx], ...data }; this.save() }
  },
  deleteNotification(id) {
    this._addDeletedId('notifications', id)
    this._data.notifications = (this._data.notifications || []).filter(x => x.id !== id)
    this._sbDelete('notifications', id)
    this.save()
  },

  // Documents (자료실)
  /** @returns {Array} 자료실 파일 목록 */
  getDocuments() { return this._data.documents || [] },
  /** 자료실 파일 추가 */
  addDocument(d) { this._data.documents.push({ id: this._nextId(), createdAt: new Date().toISOString().slice(0, 10), ...d }); this.save() },
  /** 자료실 파일 수정 */
  updateDocument(id, data) {
    const idx = this._data.documents.findIndex(x => x.id === id)
    if (idx > -1) {
      this._data.documents[idx] = { ...this._data.documents[idx], ...data }
      if ('fileData' in data) this._queueSync('documents', id)
      this.save()
    }
  },
  /** 자료실 파일 삭제 */
  deleteDocument(id) {
    this._addDeletedId('documents', id)
    this._data.documents = (this._data.documents || []).filter(x => x.id !== id)
    this._sbDelete('documents', id)
    this.save()
  },
}
