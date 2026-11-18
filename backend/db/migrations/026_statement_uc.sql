-- รูปแบบไฟล์ Statement UC (STM_11344_OPUCS256907_01.xls จากหน้า UC Statement ของ e-Claim)
-- ไฟล์มีหลายชีต ใช้ชีต Sheet1 (ตารางแบบหัวชั้นเดียว: REP, TRAN_ID, HN, PID, ชื่อ - สกุล, วันเข้ารักษา, MAININSCL, เรียกเก็บ, ยอดชดเชยทั้งสิ้น)
-- ยอดชดเชยทั้งสิ้น = โอนจริง (STM)
INSERT INTO column_mappings (name, claim_type, file_type, sheet_name, mapping) VALUES (
  'Statement UC (ชีต Sheet1)', 'OPD', 'STM', 'Sheet1',
  '{
    "rep_no":       ["REP"],
    "tran_id":      ["TRAN_ID"],
    "hn":           ["HN"],
    "pid":          ["PID"],
    "patient_name": ["ชื่อ - สกุล", "ชื่อ-สกุล"],
    "service_date": ["วันเข้ารักษา"],
    "fund":         ["MAININSCL"],
    "claim_amount": ["เรียกเก็บ"],
    "compensated":  ["ยอดชดเชยทั้งสิ้น"]
  }'::jsonb
) ON CONFLICT (name) DO NOTHING;
