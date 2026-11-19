-- ผลเทียบยอดที่ระบบอ่านได้กับยอดรวมที่ สปสช. ระบุในไฟล์ (ตอนนี้ใช้กับ Statement UC) เก็บไว้ดูย้อนหลัง
--   { status: 'ok' | 'mismatch' | 'unknown', items: [{ kind, label, expectedCount, expectedSum, actualRows, actualSum, diff, ok }] }
ALTER TABLE import_batches ADD COLUMN IF NOT EXISTS check_result JSONB;
