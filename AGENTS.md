# Versioning Convention — 절대 규칙

**버전 표시는 `init()` 하나만 존재한다. 그 외에 어떤 버전 표시 코드도 있으면 안 된다.**

- **단일 소스**: `store.js`의 `APP_VERSION`이 유일한 진실 공급원이다.
- **단일 표시점**: `app.js`의 `init()`에서 `document.getElementById('version-label').textContent = '관리자 시스템 ' + Store.version` 한 줄만으로 표시한다.
- **DOMContentLoaded 금지**: `index.html`에 inline `<script>`로 버전을 설정하지 않는다. `init()`이 항상 실행된다.
- **fallback 금지**: 어떤 경우에도 `v1.x.x`를 하드코딩하지 않는다. `Store.version`이 유일한 값이다.
- **로그인창**: `auth.js`에서 `${Store.version}`으로 동적 표시한다. 마찬가지로 하드코딩 금지.
- **버전 범프 시**: `store.js`의 `APP_VERSION` 한 줄만 수정한다. 그 외 어떤 파일도 건드리지 않는다.
- **검증**: `git diff`로 `store.js`만 변경되었는지 확인한다. `index.html`/`auth.js`/기타 파일이 변경되면 잘못된 것이다.

## 버전 범프 절대 규칙 ( 사용자 지침 / 메모리 고정 )

- **모든 수정·개선 요청이 끝나면 반드시 버전을 +1 한다.** 예: `v1.26.0` → `v1.27.0`.
- **기존 버전과 중복 금지.** 같은 버전으로 재배포/재압축하지 않는다.
- 버전 범프 자체는 `store.js`의 `APP_VERSION` 한 줄만 수정한다.
- 범프 후 전용 버전 폴더를 만들고 바탕화면에 `kanseokro1545_v{새버전}.zip`을 생성한다.
- 사용자가 "버전 +1"을 요청하지 않아도 매 변경마다 자동 적용한다.

# Supabase Merge Convention

- **로컬 우선 병합**: `_loadFromSupabase()`에서 Supabase 데이터를 로컬에 병합할 때는 `{ ...remote, ...local }` 순서로 병합하여 로컬 값이 우선한다. Supabase에 없는 필드(예: `hasAC`)가 로컬에서 삭제되는 것을 방지한다.
- **컬럼 추가 SQL**: 재실행 가능해야 하며 (`ADD COLUMN IF NOT EXISTS`), 누락된 컬럼이 있으면 `migration_v7.sql`에 추가한다.

# Date Type Safety

- **검침 날짜는 항상 문자열**: `Store._migrateMeterDates()`가 `init()` 시 number→string 변환을 수행한다.
- **`.slice()`/`.localeCompare()` 호출 전 `String()` 래핑**: `m.date`가 number일 수 있으므로 `String(m.date || '').slice(...)` / `String(a.date).localeCompare(String(b.date))` 패턴을 강제한다.
- **`_myear(m)` 헬퍼**: `report.js`에서 `String(m.date || '').slice(0, 7)`를 추상화한 공용 함수. 새 차트 추가 시 이 헬퍼를 사용한다.

# 배포 파일 위치 (zip 등)

- **바탕화면 = Windows 데스크톱**: `/mnt/c/Users/user/Desktop/` 이다. (`~/Desktop`은 사용자가 안 보므로 사용하지 않는다)
- zip 생성 시 경로: `/mnt/c/Users/user/Desktop/kanseokro1545_v{버전}.zip`

# Auth / Login / Performance Lessons (2026-04 incident)

## 증상-원인 매핑
- **`/auth/v1/token?grant_type=password` 400 invalid_credentials 반복**: Supabase Auth 비밀번호와 앱 계정 비밀번호 불일치. `app_resolve_email` 200이어도 Auth 비밀번호가 다르면 실패한다.
- **Auth도 폴백도 둘 다 실패**: v1.26 버그로 Auth 로그인/비밀번호 변경 성공 시 `users.password_hash`를 `null`로 덮어씀. 원격 `password_hash`가 null이고 로컬 캐시도 비어 있으면 폴백 불가.
- **로그인 후 첫 화면 느림**: `Store.init()` 중복 호출, 15개 테이블 직렬 `select *`, 첨부파일(`file_data`) 전체 로드, 로드 직후 전체 테이블 재upsert가 결합된 문제.

## 인증 구조 원칙
- **이중 경로 유지**: Supabase Auth 성공 경로와 앱 로컬 PBKDF2(`users.password_hash`) 폴백 경로를 모두 살아 있게 유지한다. 한쪽 성공이 다른 쪽 자격을 지우면 안 된다.
- **Auth 성공 시 해시 재생성**: `rpcProfile()`은 `password_hash`를 반환하지 않는다. Auth 로그인 성공 시 입력한 비밀번호로 `hashPw()`를 다시 만들어 `Store.updateUser()`로 저장한다. 기존 로컬 레코드와 병합할 때 `passwordHash`를 보존한다.
- **비밀번호 변경 시 해시 보존**: 관리자 변경/사용자 변경/초기화 승인 모두 `authDone ? null : hash` 금지. 항상 `passwordHash = await hashPw(...)`를 저장한다. `app_set_password` RPC 실패(PGRST202/세션 없음) 시 로컬 해시 폴백으로 완료한다.
- **로그인 전 전체 init 금지**: 인증 전에는 `Store.loadLocalUsers()`만 수행해 폴백 캐시를 복원한다. 원격 15개 테이블 로드는 로그인 확인 후 `Store.init()` 1회만.

## 성능 구조 원칙
- **경량 필드 조회**: `contracts/documents/notices`는 `LIGHT_FIELDS`로 조회하고 `file_data`는 제외한다. 미리보기 시 `fetchFileData(table, id)`로 개별 조회.
- **fileData 업로드 규칙**: `fileData`는 변경 감지 스냅샷에서 제외한다. 파일 추가/삭제 시 `update*()`에서 `this._queueSync(table, id)`를 명시 호출한다. 로컬 캐시의 `fileData`를 원격 빈 필드로 보고 재업로드하지 않는다.
- **변경 행만 upsert**: `_pendingSync` + `_stampUpdatedAt()` 스냅샷으로 변경된 행만 전송한다. 성공한 테이블만 큐에서 제거해 실패 건 재시도.
- **병렬 조회**: 15개 테이블은 `Promise.all`로 병렬 조회한다.

## 복구/운영 체크리스트
- Auth 비밀번호 불일치가 의심되면 SQL Editor에서 `auth.users.encrypted_password`를 임시 비밀번호로 맞추고, 로그인 후 앱이 폴백 해시를 재생성하게 한다.
- anon RLS 환경에서는 `users`를 직접 조회해 진단할 수 없다. 진단은 `rpc_resolve_email`, 브라우저 Network의 `/auth/v1/token` 응답, 배포된 JS의 fix 문자열 포함 여부로 한다.
- 배포 확인은 `store.js`의 `APP_VERSION`과 핵심 fix 문자열(`loadLocalUsers`, `regenerated = await hashPw(password)`, `LIGHT_FIELDS`)로 한다. Ctrl+F5 캐시 무효화 후 확인.

## 2026-12 새 기기 로그인 실패 (진단→수정)
- **증상**: 승인된 계정이 기존 노트북에서는 로그인되지만 다른 기기/브라우저에서는 "아이디 또는 비밀번호가 일치하지 않습니다."(사용자 체감: 없는 아이디).
- **재현(로컬 harness)**: 로컬 캐시 없음 + Supabase Auth `invalid_credentials` + anon이 `users` 테이블 직접 select 시 0행(RLS)인 상황을 vm으로 재현 → `login()`이 `{error:"아이디 또는 비밀번호가 일치하지 않습니다."}` 반환.
- **Root cause**: `migration_v14`가 `users`를 `authenticated` 전용으로 잠근 뒤, `auth.js` 폴백이 `users` 테이블 직접 `ilike` 조회(`fetchRemoteUsers`)에 의존했다. 새 기기에는 로컬 IndexedDB/localStorage 캐시가 없고, Auth 비밀번호가 불일치/미전환이면 폴백에 필요한 `password_hash`를 얻지 못해 로그인 불가. `app_resolve_email`은 성공해도 비밀번호 검증 데이터가 없었다.
- **수정**: `migration_v16.sql`에 `public.app_login_fallback(p_username)` SECURITY DEFINER RPC 추가(로그인 검증 최소 컬럼만 반환, anon/authenticated EXECUTE 허용). `auth.js`에 `rpcLoginFallback()` 추가하고 `fetchRemoteUsers()`가 RPC 우선 → 인증 세션 직접 조회로 폴백.
- **검증**: 동일 harness에서 RPC fallback + 저장된 PBKDF2 해시로 로그인 성공(`ok:true, role:admin, status:active`) 확인. `app_resolve_email` GET은 200 유지.
- **운영 주의**: 코드만 배포하면 안 되고 `migration_v16.sql`을 Supabase SQL Editor에서 실행해야 새 기기 로그인 복구가 실제 반영된다.
