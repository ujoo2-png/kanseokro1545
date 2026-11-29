-- migration_v14.sql
-- v1.24.0: Supabase Auth 단일 인증 + RLS 강화
--
-- [적용 전 필수]
-- 1) Supabase Dashboard → Authentication → Users 에 아래 4명을 같은 이메일/비밀번호로 생성
--    admin@kanseokro.com / ejaeyoung@naver.com / kejung1023@hanmail.net / tenant1(이메일 등록 시)
-- 2) 아래 SQL로 auth_id 백필 (남은 행이 0이어야 함)
--      UPDATE users u SET auth_id = a.id FROM auth.users a WHERE lower(a.email) = lower(u.email);
--      SELECT count(*) FROM users WHERE auth_id IS NULL;  -- 0 이어야 함
-- 3) 그 다음 이 파일을 실행할 것. auth_id가 남아 있으면 강제로 중단됨.

DO $$
DECLARE remaining integer;
BEGIN
  SELECT count(*) INTO remaining FROM users WHERE auth_id IS NULL;
  IF remaining > 0 THEN
    RAISE EXCEPTION 'auth_id가 없는 계정이 %건 있습니다. Auth 계정 생성/백필 먼저 필요.', remaining;
  END IF;
END;
$$;

-- ===== SECURITY DEFINER RPC =====

CREATE OR REPLACE FUNCTION public.app_resolve_email(p_username text)
RETURNS TABLE(email text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.email FROM users u
  WHERE lower(u.username) = lower(p_username) AND u.status = 'active';
$$;
GRANT EXECUTE ON FUNCTION public.app_resolve_email(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.app_profile()
RETURNS TABLE(id bigint, username text, name text, email text, phone text, role text, unit_id bigint, status text, must_change_password boolean, created_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.username, u.name, u.email, u.phone, u.role, u.unit_id, u.status,
         u.must_change_password, u.created_at
  FROM users u
  WHERE u.auth_id = auth.uid() AND u.status = 'active';
$$;
GRANT EXECUTE ON FUNCTION public.app_profile() TO authenticated;

CREATE OR REPLACE FUNCTION public.app_register(
  p_username text, p_password text, p_name text, p_email text, p_phone text, p_auth_id uuid
)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE lower(username) = lower(p_username)) THEN
    RAISE EXCEPTION '이미 사용 중인 아이디입니다.';
  END IF;
  IF p_email IS NOT NULL AND EXISTS (SELECT 1 FROM users WHERE lower(email) = lower(p_email)) THEN
    RAISE EXCEPTION '이미 사용 중인 이메일입니다.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_auth_id) THEN
    RAISE EXCEPTION 'Supabase Auth 계정이 없습니다.';
  END IF;
  INSERT INTO users (username, name, email, phone, role, status, auth_id, created_at)
  VALUES (p_username, p_name, p_email, p_phone, 'tenant', 'pending', p_auth_id, now())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
GRANT EXECUTE ON FUNCTION public.app_register(text,text,text,text,text,uuid) TO anon, authenticated;

-- 비밀번호 초기화 승인 시 Supabase Auth 비밀번호도 변경
CREATE OR REPLACE FUNCTION public.app_set_password(p_auth_id uuid, p_password text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  UPDATE auth.users
  SET encrypted_password = crypt(p_password, gen_salt('bf', 10)), updated_at = now()
  WHERE id = p_auth_id;
END;
$$;
GRANT EXECUTE ON FUNCTION public.app_set_password(uuid,text) TO authenticated;

-- 관리자가 앱에서 바로 사용자를 만들면 Auth 계정도 함께 생성
CREATE OR REPLACE FUNCTION public.app_admin_create_user(
  p_username text, p_password text, p_name text, p_email text, p_phone text, p_role text, p_unit_id bigint
)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE caller_role text; v_auth_id uuid; v_id bigint;
BEGIN
  SELECT u.role INTO caller_role FROM users u WHERE u.auth_id = auth.uid();
  IF caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION '관리자만 사용자를 생성할 수 있습니다.';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE lower(username) = lower(p_username)) THEN
    RAISE EXCEPTION '이미 사용 중인 아이디입니다.';
  END IF;
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated',
          p_email, crypt(p_password, gen_salt('bf', 10)), now(), now(), now())
  RETURNING id INTO v_auth_id;
  INSERT INTO users (username, name, email, phone, role, unit_id, status, auth_id, created_at)
  VALUES (p_username, p_name, p_email, p_phone, p_role, p_unit_id, 'active', v_auth_id, now())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
GRANT EXECUTE ON FUNCTION public.app_admin_create_user(text,text,text,text,text,text,bigint) TO authenticated;

-- 관리자/매니저가 일반 사용자의 role/status를 임의로 바꾸지 못하게 하는 가드
CREATE OR REPLACE FUNCTION public.guard_user_changes()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE caller_role text;
BEGIN
  SELECT u.role INTO caller_role FROM users u WHERE u.auth_id = auth.uid();
  IF caller_role IS DISTINCT FROM 'admin'
     AND (NEW.role IS DISTINCT FROM OLD.role OR NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION '권한 변경은 관리자만 할 수 있습니다.';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_guard_user_changes ON users;
CREATE TRIGGER trg_guard_user_changes BEFORE UPDATE ON users
FOR EACH ROW EXECUTE FUNCTION public.guard_user_changes();

-- ===== RLS: anon 전체 허용 정책 제거 → authenticated 전용 =====

DO $$
DECLARE
  t text;
  r record;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users','buildings','units','contracts','meters','bills','payments',
    'notices','prepaids','deposit_deductions','inquiries',
    'maintenance_categories','maintenance_records','notifications','documents'
  ] LOOP
    FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY %I ON %I', r.policyname, t);
    END LOOP;
    EXECUTE format('CREATE POLICY auth_manage_%I ON %I FOR ALL TO authenticated USING (true) WITH CHECK (true)', t, t);
  END LOOP;
END;
$$;

-- 로그인 이력: 기록은 anon/archived 모두 허용, 조회는 인증 사용자만
ALTER TABLE login_logs ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='login_logs' LOOP
    EXECUTE format('DROP POLICY %I ON login_logs', r.policyname);
  END LOOP;
END $$;
CREATE POLICY login_log_insert_anon ON login_logs FOR INSERT TO anon WITH CHECK (true);
CREATE POLICY login_log_insert_auth ON login_logs FOR INSERT TO authenticated WITH CHECK (true);
CREATE POLICY login_log_select_auth ON login_logs FOR SELECT TO authenticated USING (true);

-- 삭제 tombstone / 알림 닫기: 인증 사용자만
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='deleted_ids' LOOP
    EXECUTE format('DROP POLICY %I ON deleted_ids', r.policyname);
  END LOOP;
  FOR r IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='alert_dismissals' LOOP
    EXECUTE format('DROP POLICY %I ON alert_dismissals', r.policyname);
  END LOOP;
END $$;
CREATE POLICY deleted_ids_auth ON deleted_ids FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY alert_dismissals_auth ON alert_dismissals FOR ALL TO authenticated USING (true) WITH CHECK (true);
