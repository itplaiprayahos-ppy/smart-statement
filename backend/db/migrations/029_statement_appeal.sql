-- ชีต "ข้อมูลอุทธรณ์" ในไฟล์ Statement UC (ยอดปรับปรุงที่ สปสช. ทำอุทธรณ์ให้ อาจติดลบ)
--   สปสช. แยก ข้อมูลปกติ / ข้อมูลอุทธรณ์ ในรายงานพึงรับ ระบบเก็บเป็นรายการแยกในเอกสารเดียวกัน (line_kind) แล้วรวมเป็นยอดสุทธิต่อ TRAN_ID
--   column_mappings.appeal_sheet = ชื่อชีตอุทธรณ์ (รูปแบบเดียวกับ sheet_name: คั่นด้วย | และ * ท้ายชื่อ = ขึ้นต้นด้วย)
ALTER TABLE stm_lines ADD COLUMN IF NOT EXISTS line_kind VARCHAR(10) NOT NULL DEFAULT 'normal';
ALTER TABLE column_mappings ADD COLUMN IF NOT EXISTS appeal_sheet VARCHAR(200);
UPDATE column_mappings SET appeal_sheet = 'รายละเอียด(ข้อมูลอุทธรณ์)*'
 WHERE file_type = 'STM' AND name = 'Statement UC (ชีตข้อมูลปกติ)' AND appeal_sheet IS NULL;
