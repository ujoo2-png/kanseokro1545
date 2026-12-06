-- migration_v16.sql
-- v1.28.x: 새 기기/캐시 없음에서도 승인 계정 로그인 가능하게 하는 폴백 RPC
-- 배경: migration_v14 이후 users 테이블은 authenticated만 SELECT 가능.
--       auth.js의 fetchRemoteUsers()가 anon에서 users를 직접 조회하면 0행이 되어
--       (Auth 비밀번호 불일치/미전환 계정인 경우) 로컬 폴백 로그인이 실패한다.
--       이 RPC는 로그인 검증에 필요한 최소 컬럼만 username 기준으로 반환한다.

CREATE OR REPLACE FUNCTION public.app_login_fallback(p_username text)
RETURNS TABLE(
  id bigint,
  username text,
  name text,
  email text,
  phone text,
  role text,
  unit_id bigint,
  status text,
  password_hash text,
  password text,
  must_change_password boolean,
  last_password_change timestamptz,
  created_at timestamptz,
  auth_id uuid
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id, u.username, u.name, u.email, u.phone, u.role, u.unit_id, u.status,
         u.password_hash, u.password, u.must_change_password, u.last_password_change,
         u.created_at, u.auth_id
  FROM users u
  WHERE lower(u.username) = lower(p_username);
$$;

REVOKE ALL ON FUNCTION public.app_login_fallback(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_login_fallback(text) TO anon, authenticated;

-- 검증:
-- SELECT username, status, (password_hash IS NOT NULL) AS has_hash FROM public.app_login_fallback('ejaeyoung');
