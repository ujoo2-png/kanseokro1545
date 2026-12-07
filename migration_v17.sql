-- migration_v17.sql
-- 로그인 관제/보안 강화
-- 1) login_logs에 IP/국가 컬럼 추가
ALTER TABLE login_logs ADD COLUMN IF NOT EXISTS ip text;
ALTER TABLE login_logs ADD COLUMN IF NOT EXISTS country text;

-- 2) 조회 성능 인덱스 (브루트포스 카운트/최근 조회)
CREATE INDEX IF NOT EXISTS idx_login_logs_created_at ON login_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_logs_username_created_at ON login_logs(username, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_logs_ip_created_at ON login_logs(ip, created_at DESC);

-- 3) RLS: login_logs는 클라이언트 직접 insert 금지(서버 service role만 기록).
--    관리자/매니저는 조회만 가능.
ALTER TABLE login_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "login_logs_select_admin" ON login_logs;
DROP POLICY IF EXISTS "login_logs_insert_none" ON login_logs;
DROP POLICY IF EXISTS "login_logs_no_direct_insert" ON login_logs;
DROP POLICY IF EXISTS "login_logs_admin_read" ON login_logs;
CREATE POLICY "login_logs_admin_read" ON login_logs
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM users u
    WHERE u.auth_id = auth.uid() AND u.status = 'active' AND u.role IN ('admin','manager')
  ));

-- service role은 RLS를 우회하므로 insert 정책 불필요. (anon/authenticated insert 차단)
REVOKE ALL ON login_logs FROM anon;
GRANT SELECT ON login_logs TO authenticated;
GRANT INSERT, SELECT ON login_logs TO service_role;

-- 4) (권장) users 테이블 민감 컬럼 직접 조회 최소화는 앱 코드로 처리.
--    기존 RLS 정책(migration_v14)이 authenticated만 허용하는 상태를 유지한다.
