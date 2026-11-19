import { db, hosxp, withTransaction } from '../config/db.js';
import { env } from '../config/env.js';
import { optionalFeeConfig } from './settingsService.js';

/**
 * ดึงข้อมูล OPD จาก HOSxP v4 (PostgreSQL)
 * หมายเหตุ: ชื่อตาราง/ฟิลด์อ้างอิงโครงสร้างมาตรฐานของ HOSxP
 * หากรพ.ปรับแต่งโครงสร้าง ให้ตรวจด้วย \d vn_stat แล้วแก้ query ที่นี่ที่เดียว
 */
/**
 * ยอดเงินของ visit
 *  opitemrece (ค่าเริ่มต้น): income = รวมทุกรายการ, uc_money = รวมรายการที่ paidst อยู่ใน HOSXP_CLAIM_PAIDST (02 ลูกหนี้สิทธิ)
 *    เพราะ vn_stat คำนวณไว้ ณ จุดเวลาหนึ่ง รายการที่เพิ่ม/แก้ทีหลังไม่ตามมา (บาง visit uc_money = 0 ทั้งที่มีรายการ)
 *    visit ที่ไม่มีรายการใน opitemrece = 0 บาท (v49: ไม่ใช้ค่าค้างใน vn_stat ของ visit ที่รายการถูกลบหมดแล้ว)
 *  vn_stat: ใช้ vn_stat.income / uc_money ตรง ๆ (HOSXP_AMOUNT_SOURCE=vn_stat)
 */
const AMOUNT_JOIN = env.amountSource === 'opitemrece' ? `
  LEFT JOIN (
    SELECT o.vn, SUM(COALESCE(o.sum_price, 0)) AS total,
           SUM(COALESCE(o.sum_price, 0)) FILTER (WHERE o.paidst = ANY($3::text[])) AS claim,
           SUM(COALESCE(o.sum_price, 0)) FILTER (WHERE o.paidst = '01') AS p01,
           SUM(COALESCE(o.sum_price, 0)) FILTER (WHERE o.paidst = '03') AS p03,
           SUM(COALESCE(o.sum_price, 0)) FILTER (WHERE o.paidst = '00') AS p00,
           SUM(COALESCE(o.sum_price, 0)) FILTER (WHERE o.paidst = '04') AS p04
    FROM opitemrece o
    WHERE o.vstdate BETWEEN $1 AND $2 AND o.vn IS NOT NULL AND o.vn <> ''
    GROUP BY o.vn
  ) a ON a.vn = v.vn` : '';
const OPD_SQL = `
  SELECT v.vn,
         v.hn,
         p.cid,
         CONCAT(p.pname, p.fname, ' ', p.lname) AS ptname,
         v.vstdate::text      AS vstdate,
         v.pttype,
         t.name               AS pttype_name,
         t.hipdata_code,
         v.pdx,
         ov.pt_priority::text AS pt_priority,
         ${env.amountSource === 'opitemrece'
    ? `COALESCE(a.total, 0) AS income,
         COALESCE(a.claim, 0) AS uc_money,
         COALESCE(a.p01, 0) AS paid_self_claimable,
         COALESCE(a.p03, 0) AS paid_self_other,
         COALESCE(a.p00, 0) AS paid_unpaid,
         COALESCE(a.p04, 0) AS paid_discount`
    : `COALESCE(v.income, 0)   AS income,
         COALESCE(v.uc_money, 0) AS uc_money,
         NULL::numeric AS paid_self_claimable, NULL::numeric AS paid_self_other,
         NULL::numeric AS paid_unpaid, NULL::numeric AS paid_discount`}
  FROM vn_stat v
  LEFT JOIN patient p ON p.hn = v.hn
  LEFT JOIN pttype  t ON t.pttype = v.pttype
  LEFT JOIN ovst    ov ON ov.vn = v.vn${AMOUNT_JOIN}
  WHERE v.vstdate BETWEEN $1 AND $2
`;
const OPD_PARAMS = (from, to) => (env.amountSource === 'opitemrece' ? [from, to, env.claimPaidst] : [from, to]);

/**
 * รายการค่าใช้จ่ายของ visit (opitemrece)
 * ดึง "ทุกรายการ" ของ visit ที่มีรายการตามกองทุนอย่างน้อย 1 รายการ (visit อื่นไม่ดึง)
 * เพื่อใช้เทียบว่าเคสที่เคลมสำเร็จมักมีรายการอะไรประกอบ
 * ชื่อรายการดึงจาก nondrugitems / drugitems โดยไม่กรองสถานะใช้งาน เพราะเป็นค่าใช้จ่ายย้อนหลัง
 */
const ITEMS_SQL = `
  WITH target AS (
    SELECT DISTINCT o.vn
    FROM opitemrece o
    WHERE o.vstdate BETWEEN $1 AND $2
      AND o.vn IS NOT NULL AND o.vn <> ''
      AND o.icode = ANY($3::text[])
  )
  SELECT o.vn, o.icode, MIN(o.vstdate)::text AS vstdate,
         SUM(COALESCE(o.qty, 0))       AS qty,
         SUM(COALESCE(o.sum_price, 0)) AS sum_price,
         MAX(COALESCE(n.name, NULLIF(CONCAT_WS(' ', d.name, d.strength), ''))) AS item_name,
         MAX(CASE WHEN n.icode IS NOT NULL THEN 'nondrug' WHEN d.icode IS NOT NULL THEN 'drug' END) AS source
  FROM opitemrece o
  JOIN target t ON t.vn = o.vn
  LEFT JOIN nondrugitems n ON n.icode = o.icode
  LEFT JOIN drugitems d ON d.icode = o.icode
  WHERE o.vstdate BETWEEN $1 AND $2
  GROUP BY o.vn, o.icode
`;

/**
 * เงื่อนไข "ใช้งานอยู่" ของตารางหลักใน HOSxP
 * ใช้กับรายการให้เลือกตอนตั้งค่าเท่านั้น (ค่าบริการ / ยา / สิทธิ) ไม่ใช้กับค่าใช้จ่ายย้อนหลังใน opitemrece
 * เพราะรายการที่เลิกใช้วันนี้ อาจเคยถูกคิดเงินจริงในช่วงเวลาที่ตรวจ
 * ปรับตาม HOSxP ของรพ.: nondrugitems/drugitems ใช้ istatus, pttype ใช้ isuse
 */
const ACTIVE = {
  nondrug: "n.istatus = 'Y'",
  drug: "d.istatus = 'Y'",
  pttype: "p.isuse = 'Y'",
};

/** แสดงผลค้นหาทั้งหมดที่ตรง แต่กันไว้ไม่เกินจำนวนนี้ เผื่อพิมพ์คำค้นกว้างเกินไป */
export const SEARCH_LIMIT = 2000;

/** ค้นหารายการหลักจาก HOSxP เพื่อเลือกตอนตั้งค่ากองทุน */
const SEARCH_SQL = {
  nondrug: `
    SELECT n.icode, n.name, n.price
    FROM nondrugitems n
    WHERE ${ACTIVE.nondrug}
      AND (n.icode ILIKE $1 || '%' OR n.name ILIKE '%' || $1 || '%')
    ORDER BY n.name LIMIT ${SEARCH_LIMIT + 1}`,
  drug: `
    SELECT d.icode, CONCAT_WS(' ', d.name, d.strength) AS name, NULL::numeric AS price
    FROM drugitems d
    WHERE ${ACTIVE.drug}
      AND (d.icode ILIKE $1 || '%' OR d.name ILIKE '%' || $1 || '%')
    ORDER BY d.name LIMIT ${SEARCH_LIMIT + 1}`,
};

export async function searchItems(source, q) {
  const { rows } = await hosxp.query(SEARCH_SQL[source], [q]);
  return {
    items: rows.slice(0, SEARCH_LIMIT).map((r) => ({ ...r, source })),
    limited: rows.length > SEARCH_LIMIT,
  };
}

/** รายการสิทธิการรักษาที่ใช้งานอยู่ สำหรับตั้งค่าเงื่อนไขกองทุน */
export async function listPttypes() {
  const { rows } = await hosxp.query(`
    SELECT p.pttype, p.name, p.hipdata_code
    FROM pttype p
    WHERE ${ACTIVE.pttype}
    ORDER BY p.hipdata_code NULLS LAST, p.pttype`);
  return rows;
}

/** ระดับความเร่งด่วน (pt_priority) ที่ใช้กับ ovst.pt_priority เรียงจากเร่งด่วนมากไปน้อย ใช้เมื่ออ่านตาราง lookup ใน HOSxP ไม่ได้ */
const PRIORITY_FALLBACK = [
  { code: '2', name: '1.Resuscitation(ผู้ป่วยวิกฤต)' }, { code: '1', name: '4.Emergent(เจ็บป่วยรุนแรง)' },
  { code: '3', name: '3.Urgent(เจ็บป่วยปานกลาง)' }, { code: '4', name: '2.Semi Urgent(เจ็บป่วยเล็กน้อย)' },
  { code: '0', name: '5.Non Urgent(เจ็บป่วยทั่วไป)' },
];

/** ระดับความเร่งด่วนจากตาราง lookup pt_priority ของ HOSxP (ไม่มีข้อมูลผู้ป่วย) ถ้าอ่านไม่ได้ใช้ชุดสำรอง */
export async function listPtPriorities() {
  try {
    const { rows } = await hosxp.query(
      'SELECT id::text AS code, name FROM pt_priority ORDER BY priority_code DESC NULLS LAST, id');
    if (rows.length) return { list: rows, fallback: false };
  } catch { /* ใช้ชุดสำรอง */ }
  return { list: PRIORITY_FALLBACK, fallback: true };
}

/** รหัสวินิจฉัยทุกตัวของ visit (ovstdiag) ตัดจุดออก diagtype 1 = โรคหลัก */
const DX_SQL = `
  SELECT d.vn, upper(replace(d.icd10, '.', '')) AS icd10,
         MIN(d.diagtype::text) AS diagtype, MIN(v.vstdate)::text AS vstdate
  FROM ovstdiag d
  JOIN vn_stat v ON v.vn = d.vn
  WHERE v.vstdate BETWEEN $1 AND $2
    AND d.icd10 IS NOT NULL AND trim(d.icd10) <> ''
  GROUP BY d.vn, upper(replace(d.icd10, '.', ''))
`;
const DX_COLS = ['vn', 'icd10', 'diagtype', 'vstdate'];

/** ยอดค่าใช้จ่ายของทุก visit แยกตามห้อง/แผนกที่บันทึก (opitemrece.dep_code) ใช้เทียบกับทะเบียนของแต่ละห้อง/แผนก */
const DEP_SQL = `
  SELECT o.vn, COALESCE(NULLIF(trim(o.dep_code::text), ''), '-') AS dep_code,
         MIN(o.vstdate)::text AS vstdate, SUM(COALESCE(o.sum_price, 0)) AS amount, COUNT(*)::int AS items,
         -- ค่าบริการอัตโนมัติ/ยา (ตั้งค่าที่หน้าจัดการห้อง/แผนก) ทะเบียนจะรวมหรือไม่รวมก็ได้
         --   $3 = icode ที่เลือก, $4 = ยกเว้นยาทั้งหมด (ทุก icode ที่อยู่ใน drugitems)
         COALESCE(SUM(o.sum_price) FILTER (WHERE o.icode = ANY($3::text[]) OR ($4::boolean AND d.icode IS NOT NULL)), 0) AS optional_amount,
         -- ส่วนที่เป็นยา (อยู่ใน drugitems) แยกไว้แสดงบนหน้าจอ
         COALESCE(SUM(o.sum_price) FILTER (WHERE d.icode IS NOT NULL AND (o.icode = ANY($3::text[]) OR $4::boolean)), 0) AS optional_drug_amount
  FROM opitemrece o
  LEFT JOIN drugitems d ON d.icode = o.icode
  WHERE o.vstdate BETWEEN $1 AND $2 AND o.vn IS NOT NULL AND o.vn <> ''
  GROUP BY o.vn, COALESCE(NULLIF(trim(o.dep_code::text), ''), '-')
`;
const DEP_COLS = ['vn', 'dep_code', 'vstdate', 'amount', 'items', 'optional_amount', 'optional_drug_amount'];

/** รายชื่อแผนก (dep_code) ของ HOSxP */
export async function listDepartments() {
  const { rows } = await hosxp.query('SELECT depcode::text AS code, department AS name FROM kskdepartment ORDER BY depcode');
  return rows;
}

const ITEM_COLS = ['vn', 'icode', 'vstdate', 'qty', 'sum_price', 'item_name', 'source'];

const COLS = ['vn', 'hn', 'cid', 'ptname', 'vstdate', 'pttype', 'pttype_name', 'hipdata_code', 'pdx', 'pt_priority', 'income', 'uc_money',
  'paid_self_claimable', 'paid_self_other', 'paid_unpaid', 'paid_discount'];
const CHUNK = 1000;

export async function testHosxpConnection() {
  const { rows } = await hosxp.query('SELECT current_database() AS db, version() AS version');
  return rows[0];
}

/** แบ่งช่วงวันที่เป็นรายเดือน เช่น 2025-10-15..2026-01-10 -> [10/15-10/31, 11/01-11/30, ...] */
export function splitByMonth(dateFrom, dateTo) {
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  const parts = [];
  let [y, m, d] = dateFrom.split('-').map(Number);
  while (iso(y, m, d) <= dateTo) {
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const end = iso(y, m, lastDay) < dateTo ? iso(y, m, lastDay) : dateTo;
    parts.push([iso(y, m, d), end]);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    d = 1;
  }
  return parts;
}

async function replaceSnapshot(client, dateFrom, dateTo, visits) {
  await client.query('DELETE FROM his_opd_visits WHERE vstdate BETWEEN $1 AND $2', [dateFrom, dateTo]);
  for (let i = 0; i < visits.length; i += CHUNK) {
    const chunk = visits.slice(i, i + CHUNK);
    const params = [];
    const values = chunk.map((v) => {
      const ph = COLS.map((c) => {
        params.push(c === 'cid' && v.cid ? String(v.cid).trim() : v[c]);
        return `$${params.length}`;
      });
      return `(${ph.join(',')})`;
    });
    await client.query(
      `INSERT INTO his_opd_visits (${COLS.join(',')}) VALUES ${values.join(',')}
       ON CONFLICT (vn) DO UPDATE SET ${COLS.slice(1).map((c) => `${c} = EXCLUDED.${c}`).join(', ')},
         pulled_at = now()`,
      params,
    );
  }
}

/**
 * ดึงข้อมูลช่วงวันที่ แล้วแทนที่ snapshot เดิมของช่วงนั้น (รายการที่ถูกยกเลิกใน HOSxP จะหายไปด้วย)
 * ช่วงยาว เช่น 1 ปีงบประมาณ จะดึงทีละเดือน เพื่อไม่ให้ query บน HOSxP หนักและไม่ใช้หน่วยความจำมาก
 * แต่ละเดือนบันทึกแยก transaction ถ้าล้มกลางทาง เดือนที่สำเร็จแล้วยังอยู่ กดดึงซ้ำได้
 */
async function replaceItems(client, dateFrom, dateTo, items) {
  await client.query('DELETE FROM his_opd_items WHERE vstdate BETWEEN $1 AND $2', [dateFrom, dateTo]);
  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK);
    const params = [];
    const values = chunk.map((it) => `(${ITEM_COLS.map((c) => { params.push(it[c]); return `$${params.length}`; }).join(',')})`);
    await client.query(
      `INSERT INTO his_opd_items (${ITEM_COLS.join(',')}) VALUES ${values.join(',')}
       ON CONFLICT (vn, icode) DO UPDATE SET vstdate = EXCLUDED.vstdate, qty = EXCLUDED.qty,
         sum_price = EXCLUDED.sum_price, item_name = EXCLUDED.item_name, source = EXCLUDED.source,
         pulled_at = now()`,
      params,
    );
  }
}

async function replaceDep(client, dateFrom, dateTo, rows) {
  await client.query('DELETE FROM his_opd_dep WHERE vstdate BETWEEN $1 AND $2', [dateFrom, dateTo]);
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const params = [];
    const values = chunk.map((r) => `(${DEP_COLS.map((c) => { params.push(r[c]); return `$${params.length}`; }).join(',')})`);
    await client.query(
      `INSERT INTO his_opd_dep (${DEP_COLS.join(',')}) VALUES ${values.join(',')}
       ON CONFLICT (vn, dep_code) DO UPDATE SET vstdate = EXCLUDED.vstdate, amount = EXCLUDED.amount, items = EXCLUDED.items,
         optional_amount = EXCLUDED.optional_amount, optional_drug_amount = EXCLUDED.optional_drug_amount`,
      params,
    );
  }
}

async function replaceDx(client, dateFrom, dateTo, rows) {
  await client.query('DELETE FROM his_opd_dx WHERE vstdate BETWEEN $1 AND $2', [dateFrom, dateTo]);
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const params = [];
    const values = chunk.map((r) => `(${DX_COLS.map((c) => { params.push(r[c]); return `$${params.length}`; }).join(',')})`);
    await client.query(
      `INSERT INTO his_opd_dx (${DX_COLS.join(',')}) VALUES ${values.join(',')}
       ON CONFLICT (vn, icd10) DO UPDATE SET diagtype = EXCLUDED.diagtype, vstdate = EXCLUDED.vstdate`,
      params,
    );
  }
}

export async function pullOpd({ dateFrom, dateTo, userId }) {
  const months = splitByMonth(dateFrom, dateTo);
  let rowCount = 0;
  let itemCount = 0;

  // icode ทั้งหมดที่ตั้งค่าไว้ในกองทุนที่เปิดใช้งาน
  const { rows: icodeRows } = await db.query(
    `SELECT DISTINCT fi.icode FROM fund_items fi JOIN funds f ON f.code = fi.fund_code
     WHERE f.is_active AND NOT f.track_only
     UNION
     -- รายการของกิจกรรมย่อยในกองทุน
     SELECT DISTINCT ai.icode FROM fund_activity_items ai
     JOIN fund_activities a ON a.id = ai.activity_id AND a.is_active
     JOIN funds f ON f.code = a.fund_code AND f.is_active AND NOT f.track_only
     UNION
     -- รายการที่อยู่ในทะเบียนของหน้างาน ให้ดึงด้วยเพื่อเทียบ 3 แหล่ง
     SELECT DISTINCT icode FROM registry_rows WHERE icode IS NOT NULL`,
  );
  const icodes = icodeRows.map((r) => r.icode);
  const optional = await optionalFeeConfig();

  for (const [from, to] of months) {
    const { rows: visits } = await hosxp.query(OPD_SQL, OPD_PARAMS(from, to));
    const items = icodes.length ? (await hosxp.query(ITEMS_SQL, [from, to, icodes])).rows : [];
    const dx = (await hosxp.query(DX_SQL, [from, to])).rows;
    const dep = (await hosxp.query(DEP_SQL, [from, to, optional.icodes, optional.allDrugs])).rows;
    await withTransaction(async (client) => {
      await replaceSnapshot(client, from, to, visits);
      await replaceItems(client, from, to, items);
      await replaceDx(client, from, to, dx);
      await replaceDep(client, from, to, dep);
    });
    rowCount += visits.length;
    itemCount += items.length;
  }

  await withTransaction((client) => client.query(
    `INSERT INTO his_pull_logs (claim_type, date_from, date_to, row_count, pulled_by)
     VALUES ('OPD', $1, $2, $3, $4)`,
    [dateFrom, dateTo, rowCount, userId],
  ));
  return { rowCount, itemCount, months: months.length };
}
