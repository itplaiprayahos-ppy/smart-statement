-- ยอดของ visit แยกตาม paidst ใน HOSxP เพื่อคำนวณ "ยอดเงินที่ทำได้"
--   uc_money (เดิม) = ลูกหนี้สิทธิ (paidst ใน HOSXP_CLAIM_PAIDST ค่าเริ่มต้น 02)
--   paid_self_claimable = 01 ชำระเองเบิกได้ · paid_self_other = 03 ชำระเองเบิกไม่ได้
--   paid_unpaid = 00 ค้างชำระ · paid_discount = 04 ส่วนลดเงินสด
-- NULL = visit ที่ดึงมาก่อนมีคอลัมน์นี้ (ต้องดึง HOSxP ใหม่)
ALTER TABLE his_opd_visits
  ADD COLUMN IF NOT EXISTS paid_self_claimable NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS paid_self_other     NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS paid_unpaid         NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS paid_discount       NUMERIC(14,2);
