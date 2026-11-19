-- เงื่อนไขความเร่งด่วนของ visit (ovst.pt_priority ของ HOSxP) ในการตั้งค่ากองทุน
--   his_opd_visits.pt_priority   = ค่า ovst.pt_priority ของ visit (เก็บเป็นข้อความ) ต้องดึงข้อมูล HOSxP ใหม่จึงมีค่า
--   funds.pt_priorities          = รายการค่าความเร่งด่วนที่นับเข้ากองทุน (ว่าง = ไม่กรอง) เช่น AE นับเฉพาะเร่งด่วน
ALTER TABLE his_opd_visits ADD COLUMN IF NOT EXISTS pt_priority VARCHAR(10);
ALTER TABLE funds ADD COLUMN IF NOT EXISTS pt_priorities JSONB NOT NULL DEFAULT '[]'::jsonb;
