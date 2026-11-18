import { db } from '../config/db.js';

/**
 * แยกยอดของกองทุนที่ใช้คอลัมน์ยอดเดียวกันใน REP ตามคอลัมน์ "กองทุนย่อย" กับข้อมูลที่นำเข้าไว้แล้ว
 * (ไม่ต้องนำเข้าไฟล์ใหม่) ใช้หลังตั้งค่ากองทุนย่อย เพราะไฟล์ที่นำเข้าก่อนตั้งค่ายังเก็บยอดแบบเดิม
 *
 * ต่อกลุ่มกองทุนที่ใช้คอลัมน์ยอดชุดเดียวกัน (stm_columns เหมือนกัน) และตั้งกองทุนย่อยไว้:
 *   ยอดของกลุ่มในแถวนั้น = ค่าสูงสุดของยอดกองทุนในกลุ่มที่เก็บไว้ (ทุกกองทุนอ่านคอลัมน์เดียวกันจึงเท่ากัน)
 *   แล้วให้เฉพาะกองทุนที่ค่ากองทุนย่อยของแถว (แยกทีละค่าด้วยจุลภาค) ตรงตัวกับค่าที่ตั้งไว้ กองทุนอื่นในกลุ่มถูกเอายอดออก
 * แถวที่ไม่มีคอลัมน์ "กองทุนย่อย" ในไฟล์ไม่ถูกแตะ
 * คืนจำนวนแถวที่แก้
 */
export async function applySubfundSplit(client = db) {
  const { rows: funds } = await client.query(
    `SELECT code, stm_columns, rep_subfunds FROM funds
     WHERE is_active AND jsonb_array_length(rep_subfunds) > 0 AND jsonb_array_length(stm_columns) > 0`,
  );
  const groups = new Map();
  for (const f of funds) {
    const key = JSON.stringify([...f.stm_columns].map((c) => String(c).trim()).sort());
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ code: f.code, keys: f.rep_subfunds.map((k) => String(k).trim().toUpperCase()).filter(Boolean) });
  }
  let changed = 0;
  for (const list of groups.values()) {
    const codes = list.map((f) => f.code);
    const { rowCount } = await client.query(
      `WITH src AS (
         SELECT l.id, upper(l.raw->>'กองทุนย่อย') AS sub,
                (SELECT MAX(e.value::numeric) FROM jsonb_each_text(l.fund_amounts) e WHERE e.key = ANY($1::text[])) AS amt
         FROM nhso_lines l
         WHERE l.raw ? 'กองทุนย่อย' AND l.fund_amounts ?| $1::text[]
       ), fix AS (
         SELECT s.id,
                COALESCE((SELECT jsonb_object_agg(f.code, s.amt)
                            FROM jsonb_to_recordset($2::jsonb) AS f(code text, keys text[])
                           WHERE EXISTS (SELECT 1 FROM unnest(f.keys) k WHERE k = ANY(SELECT trim(t) FROM unnest(string_to_array(s.sub, ',')) t))), '{}'::jsonb) AS add_amounts
         FROM src s WHERE s.amt IS NOT NULL
       )
       UPDATE nhso_lines l
          SET fund_amounts = (l.fund_amounts - $1::text[]) || fix.add_amounts, updated_at = now()
         FROM fix
        WHERE l.id = fix.id AND l.fund_amounts IS DISTINCT FROM ((l.fund_amounts - $1::text[]) || fix.add_amounts)`,
      [codes, JSON.stringify(list)],
    );
    changed += rowCount;
  }
  return changed;
}
