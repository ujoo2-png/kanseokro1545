-- migration_v11.sql
-- v1.22.0: 공지발송 첨부 / 문의 첨부·답변첨부·재답변 / 자료실 / 수납 항목·비고
-- 재실행 가능 (ADD COLUMN IF NOT EXISTS 포함)

-- 1) 공지발송 첨부파일
ALTER TABLE notices ADD COLUMN IF NOT EXISTS file_name TEXT;
ALTER TABLE notices ADD COLUMN IF NOT EXISTS file_type TEXT;
ALTER TABLE notices ADD COLUMN IF NOT EXISTS file_data TEXT;

-- 2) 문의 원글 첨부 + 답변 첨부 (재답변/답변수정은 기존 reply/replied_at 사용)
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS answer_file_name TEXT;
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS answer_file_type TEXT;
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS answer_file_data TEXT;
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS reply_file_name TEXT;
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS reply_file_type TEXT;
ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS reply_file_data TEXT;

-- 3) 수납(결제) 항목선택 + 비고란
ALTER TABLE payments ADD COLUMN IF NOT EXISTS item TEXT DEFAULT '기타';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS memo TEXT;

-- 4) 자료실 테이블 (관리자·매니저 접근)
-- 주의: 앱은 id를 Date.now() 값(~1.7e12)으로 생성한다. SERIAL(int4)이면
-- 'value out of range for type integer'(22003)로 Supabase 동기화가 400으로 실패한다.
-- 반드시 BIGINT여야 하며, 다른 테이블(migration_v7.sql)과 동일한 anon 정책이 필요하다.
CREATE TABLE IF NOT EXISTS documents (
  id BIGINT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT,
  description TEXT,
  file_name TEXT,
  file_type TEXT,
  file_data TEXT,
  created_at DATE
);

-- 기존에 int4(SERIAL)로 만들어진 테이블이면 BIGINT로 폭을 넓힌다 (재실행 가능, no-op)
ALTER TABLE documents ALTER COLUMN id TYPE bigint;

-- anon 접근 정책 (다른 테이블과 동일 패턴; 누락 시 42501로 Sync 실패)
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS anon_all_documents ON documents;
CREATE POLICY anon_all_documents ON documents
  FOR ALL USING (true) WITH CHECK (true);
