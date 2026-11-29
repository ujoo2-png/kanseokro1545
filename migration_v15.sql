-- migration_v15.sql
-- v1.25.0: 콘솔 400/409/500 및 계약 기간 중복의 DB 측 근본 수정
-- 재실행 가능. 적용 순서: v12 → v13 → v15 → Auth 계정 생성/백필 → v14

-- 1) 앱이 참조하지만 DB에 없던 컬럼 보충
--    users.must_change_password / last_password_change 누락 → users select/upsert 400
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_password_change TIMESTAMPTZ;

-- 2) 계약 수정사유/이력 컬럼 (앱의 changeReason/changeHistory와 대응)
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS change_reason TEXT;
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS change_history JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 3) 유지보수 카테고리 이름 중복 정리 → upsert 409 방지
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT lower(trim(name)) AS k, min(id) AS keep_id
    FROM maintenance_categories
    GROUP BY 1 HAVING count(*) > 1
  LOOP
    UPDATE maintenance_records m
       SET category_id = r.keep_id
     WHERE m.category_id IN (
       SELECT id FROM maintenance_categories WHERE lower(trim(name)) = r.k AND id <> r.keep_id
     );
    DELETE FROM maintenance_categories
     WHERE lower(trim(name)) = r.k AND id <> r.keep_id;
  END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS maintenance_categories_name_lower_key
  ON maintenance_categories (lower(trim(name)));

-- 4) 기존 중복 계약 정리: 더 오래된 진행중 계약만 '종료'로 변경
--    (먼저 아래 SELECT로 대상을 확인한 뒤 UPDATE를 실행해도 안전합니다)
-- SELECT c.id, c.tenant, c.unit_id, c.contract_start, c.contract_end
-- FROM contracts c JOIN contracts n
--   ON n.unit_id = c.unit_id AND n.id <> c.id
--  AND c.status = 'active'
--  AND (n.contract_start > c.contract_start OR (n.contract_start = c.contract_start AND n.id > c.id))
--  AND c.contract_start <= COALESCE(n.contract_end, DATE '9999-12-31')
--  AND n.contract_start <= COALESCE(c.contract_end, DATE '9999-12-31');

WITH overlap_rows AS (
  SELECT c.id
  FROM contracts c
  JOIN contracts n
    ON n.unit_id = c.unit_id
   AND n.id <> c.id
   AND c.status = 'active'
   AND (n.contract_start > c.contract_start OR (n.contract_start = c.contract_start AND n.id > c.id))
   AND c.contract_start <= COALESCE(n.contract_end, DATE '9999-12-31')
   AND n.contract_start <= COALESCE(c.contract_end, DATE '9999-12-31')
)
UPDATE contracts c
   SET status = 'ended',
       change_reason = COALESCE(c.change_reason, '중복 계약 기간 자동 정리')
 WHERE c.id IN (SELECT id FROM overlap_rows);

-- 5) DB 레벨 중복 방지 트리거 (클라이언트 검증을 우회해도 차단)
CREATE OR REPLACE FUNCTION public.guard_contract_overlap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- 상태만 바꾸는(update ended 등) 경우는 통과시켜 4) 정리/update가 가능하도록 함
  IF TG_OP = 'UPDATE'
     AND NEW.unit_id IS NOT DISTINCT FROM OLD.unit_id
     AND NEW.contract_start IS NOT DISTINCT FROM OLD.contract_start
     AND NEW.contract_end IS NOT DISTINCT FROM OLD.contract_end THEN
    RETURN NEW;
  END IF;

  IF NEW.contract_start IS NULL THEN RETURN NEW; END IF;

  IF EXISTS (
    SELECT 1
      FROM contracts c
     WHERE c.unit_id = NEW.unit_id
       AND c.id IS DISTINCT FROM NEW.id
       AND c.contract_start IS NOT NULL
       AND NEW.contract_start <= COALESCE(c.contract_end, DATE '9999-12-31')
       AND c.contract_start <= COALESCE(NEW.contract_end, DATE '9999-12-31')
  ) THEN
    RAISE EXCEPTION '동일 세대에 겹치는 계약 기간이 있습니다: % ~ %',
      NEW.contract_start, NEW.contract_end;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_contract_overlap ON contracts;
CREATE TRIGGER trg_guard_contract_overlap
  BEFORE INSERT OR UPDATE ON contracts
  FOR EACH ROW EXECUTE FUNCTION public.guard_contract_overlap();
