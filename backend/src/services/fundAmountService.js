import { db } from '../config/db.js';
import { fundAmountsFromRaw } from './excelParser.js';

const BATCH = 2000;

/**
 * คำนวณยอดต่อกองทุน (fund_amounts) ของข้อมูล REP/STM ที่นำเข้าไว้แล้วใหม่จากข้อมูลต้นฉบับ (raw)
 * ตามการตั้งค่ากองทุนปัจจุบัน เรียกหลังบันทึกกองทุน เพื่อให้กองทุนที่เพิ่ม/แก้คอลัมน์ยอด/กองทุนย่อยทีหลัง
 * มีผลกับไฟล์ที่นำเข้าก่อนหน้า โดยไม่ต้องนำเข้าไฟล์ซ้ำ
 *
 * - จัดการเฉพาะกองทุนที่เปิดใช้และตั้งคอลัมน์ยอด (stm_columns) ไว้ กองทุนอื่นที่มีอยู่ในแถวไม่ถูกแตะ
 * - ยอดของกองทุนที่จัดการ จะถูกแทนด้วยค่าที่คำนวณใหม่ (ไม่พบคอลัมน์ในแถว = เอายอดเดิมออก)
 * - ค่าในคอลัมน์ที่ไม่ใช่ตัวเลข คงยอดเดิมของกองทุนนั้นไว้
 * คืนจำนวนแถวที่เปลี่ยน
 */
export async function rebuildFundAmounts(client = db) {
  const { rows: funds } = await client.query(
    `SELECT code, stm_columns, rep_subfunds FROM funds
     WHERE is_active AND jsonb_array_length(stm_columns) > 0`,
  );
  if (!funds.length) return 0;
  const managed = funds.map((f) => f.code);
  const cache = new Map();
  let changed = 0;
  let lastId = 0;
  for (;;) {
    const { rows } = await client.query(
      'SELECT id, raw, fund_amounts FROM nhso_lines WHERE id > $1 ORDER BY id LIMIT $2', [lastId, BATCH]);
    if (!rows.length) break;
    lastId = rows[rows.length - 1].id;
    const ids = [];
    const next = [];
    for (const r of rows) {
      const old = r.fund_amounts || {};
      const { amounts, failed } = fundAmountsFromRaw(r.raw, funds, cache);
      const result = {};
      for (const [k, v] of Object.entries(old)) if (!managed.includes(k) || failed.includes(k)) result[k] = v;
      Object.assign(result, amounts);
      const same = Object.keys(result).length === Object.keys(old).length
        && Object.entries(result).every(([k, v]) => old[k] !== undefined && Number(old[k]) === Number(v));
      if (!same) { ids.push(r.id); next.push(result); }
    }
    if (ids.length) {
      await client.query(
        `UPDATE nhso_lines l SET fund_amounts = u.fa, updated_at = now()
           FROM unnest($1::bigint[], $2::jsonb[]) AS u(id, fa) WHERE l.id = u.id`,
        [ids, next.map((o) => JSON.stringify(o))]);
      changed += ids.length;
    }
  }
  return changed;
}
