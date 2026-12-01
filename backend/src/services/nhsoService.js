import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { db } from '../config/db.js';
import { checkMessage, normalizeStmDoc, parseExcel } from './excelParser.js';
import { saveImport } from './importService.js';
import { zipSync } from 'fflate';

/**
 * อ่านรายการไฟล์ REP จากเว็บ e-Claim (สปสช.) ผ่านเบราว์เซอร์จริง — ระยะที่ 1: "อ่านรายการเท่านั้น ยังไม่ดาวน์โหลด"
 *
 * หลักการ
 *  - เปิดเบราว์เซอร์แบบมีหน้าต่าง (Edge/Chrome ที่ติดตั้งในเครื่อง) ให้ผู้ใช้สแกน ThaiD ล็อกอินเอง
 *    ระบบไม่รับ ไม่เก็บ ไม่กรอกรหัสผ่าน และไม่มีการเก็บเซสชัน/คุกกี้ลงดิสก์ (ใช้ context ชั่วคราว)
 *  - หลังล็อกอิน เปิดหน้า REP ครั้งเดียว เลือกเดือน/ปี อ่านตาราง ไม่วนหลายหน้า ไม่ดาวน์โหลดไฟล์
 *  - เปิดได้ครั้งละ 1 เซสชัน และปิดอัตโนมัติเมื่อเกินเวลา
 *  - ต้องรันบนเครื่องที่มีหน้าจอ (ไม่ใช่ Docker ที่ไม่มีจอ)
 */

const BASE_URL = (process.env.NHSO_BASE_URL || 'https://eclaim.nhso.go.th').replace(/\/$/, '');
const BROWSER_CHANNEL = process.env.NHSO_BROWSER_CHANNEL || 'msedge'; // msedge | chrome
const LOGIN_URL = `${BASE_URL}/webComponent/main/MainWebAction.do`;
/** สิทธิที่รองรับ: key = ค่า maininscl ในลิงก์ e-Claim, code = รหัสใช้ตั้งชื่อไฟล์ zip (สิทธิอื่นนอกจาก ucs ยังไม่ได้ทดสอบกับของจริง) */
export const INSCLS = {
  // stm: true = มีหน้ารายงานการเงิน (Statement/Invoice) ให้ดึงด้วย
  ucs: { code: 'UC', label: 'สิทธิหลักประกันสุขภาพถ้วนหน้า', stm: true },
  ofc: { code: 'OFC', label: 'สิทธิข้าราชการ', stm: true },
  lgo: { code: 'LGO', label: 'สิทธิกองทุนบุคลากรองค์การปกครองส่วนท้องถิ่น (อปท.)', stm: true },
  bkk: { code: 'BKK', label: 'สิทธิเจ้าหน้าที่กรุงเทพมหานคร' },
  srt: { code: 'SRT', label: 'สิทธิเจ้าหน้าที่การรถไฟแห่งประเทศไทย' },
};
/** type = REP (เมนูข้อมูลผลการตรวจสอบ REP) หรือ STM (เมนูรายงานการเงิน ข้อมูล Invoice = Statement) */
const pageUrl = (type, inscl) => (type === 'STM'
  ? (inscl === 'ucs'
    ? `${BASE_URL}/webComponent/ucs/statementUCSAction.do` // UC: หน้า Statement แยกต่างหาก (ไฟล์ STM_11344_OPUCS256908_01)
    : `${BASE_URL}/webComponent/finance_report/FinanceReportMainWebAction.do?maininscl=${inscl}`)
  : `${BASE_URL}/webComponent/validation/ValidationMainAction.do?maininscl=${inscl}`);
const TYPE_LABEL = { REP: 'REP', STM: 'Statement' };
function checkTarget(type, inscl) {
  const fail = (m) => Object.assign(new Error(m), { status: 400 });
  if (!TYPE_LABEL[type]) throw fail('ประเภทไฟล์ไม่ถูกต้อง');
  if (!INSCLS[inscl]) throw fail('สิทธิไม่ถูกต้อง');
  if (type === 'STM' && !INSCLS[inscl].stm) throw fail('สิทธินี้ยังไม่รองรับการดึง Statement');
}

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000; // รอสแกน ThaiD
const minutesEnv = (name, def) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n >= 1 ? n : def) * 60 * 1000;
};
const SESSION_MAX_MS = minutesEnv('NHSO_SESSION_MAX_MIN', 20); // อายุสูงสุดของเซสชัน (นาที)
const IDLE_MAX_MS = minutesEnv('NHSO_IDLE_MAX_MIN', 10);       // ไม่มีการใช้งานเกินนี้ ปิดเซสชันเอง
const AFTER_IMPORT_IDLE_MS = 5 * 60 * 1000;                    // หลังนำเข้าเสร็จ ปิดเร็วขึ้น (ยังดึงเดือน/สิทธิอื่นต่อได้โดยไม่สแกนใหม่)
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;                   // เท่ากับขีดจำกัดอัปโหลดของระบบ
const EXCEL_ORIGIN = new URL(BASE_URL).origin;                 // ดาวน์โหลดได้จากโดเมน e-Claim เท่านั้น
const POLL_MS = 2000;

const TH_MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
  'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];

/** เซสชันที่ใช้งานอยู่ (ครั้งละ 1) */
let current = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function publicView(s, verbose = false) {
  if (!s) return null;
  // ส่งเฉพาะที่หน้าจอใช้ ไม่ส่งลิงก์ดาวน์โหลด ชื่อผู้นำเข้า หมายเหตุ
  const files = (s.files || []).map((f) => ({
    repNo: f.repNo, sentAt: f.sentAt, fileName: f.fileName, type: f.type,
    total: f.total, passed: f.passed, failed: f.failed, imported: f.imported, hasExcel: Boolean(f.excelUrl) || typeof f.clickDl === 'number',
  }));
  return {
    id: s.id,
    status: s.status,
    message: s.message,
    type: s.type,
    inscl: s.inscl,
    month: s.month,
    year: s.year,
    startedAt: s.startedAt,
    files,
    summary: s.summary || null,
    importResults: s.importResults || null,
    batch: s.batch || null,
    downloadedCount: s.downloads?.length || 0,
    // รายการหน้าที่เบราว์เซอร์เปิดอยู่ (มี URL ธุรกรรม ThaiD) แสดงเฉพาะสคริปต์ทดสอบในเครื่อง ไม่ส่งให้ผู้ใช้เว็บ
    debug: s.debug ? (verbose ? s.debug : { rows: s.debug.rows, skipped: s.debug.skipped, duplicatesDropped: s.debug.duplicatesDropped }) : null,
  };
}

async function closeSession(s, status = 'closed', message) {
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  if (s.idleTimer) clearTimeout(s.idleTimer);
  s.downloads = null; // ปล่อยไฟล์ในหน่วยความจำ
  s.status = status;
  if (message) s.message = message;
  const browser = s.browser;
  s.browser = null;
  s.page = null;
  if (browser) await browser.close().catch(() => {});
}

/**
 * เซสชันผูกกับผู้ใช้ที่เริ่ม (ownerId) เท่านั้น ผู้ใช้อื่นเห็นเป็น "ไม่พบ" แม้รู้ id
 * ownerId === undefined = เรียกจากสคริปต์ในเครื่อง (ไม่ผ่านเว็บ) ไม่ตรวจเจ้าของ
 */
const owns = (s, ownerId) => ownerId === undefined || s.ownerId === undefined || s.ownerId === ownerId;

/** ต่อเวลาเมื่อมีการใช้งาน ถ้าไม่มีการใช้งานนานเกินกำหนด ปิดเซสชัน/เบราว์เซอร์เอง */
function touch(s, ms = IDLE_MAX_MS) {
  if (s.idleTimer) clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => closeSession(s, 'closed', `ปิดเซสชันเพราะไม่มีการใช้งาน (${Math.round(ms / 60000)} นาที)`), ms);
}

export function getSession(id, ownerId) {
  if (!current || current.id !== id || !owns(current, ownerId)) return null;
  touch(current);
  return publicView(current, ownerId === undefined);
}

export async function stopSession(id, ownerId) {
  if (!current || current.id !== id || !owns(current, ownerId)) return false;
  await closeSession(current, 'closed', 'ปิดเซสชันแล้ว');
  return true;
}

/** เริ่มเซสชัน: เปิดเบราว์เซอร์ที่หน้าล็อกอิน แล้วทำงานต่อเบื้องหลัง (ผู้เรียกโพลสถานะเอง) */
export async function startSession({ type = 'REP', month, year, ownerId, inscl = 'ucs' }) {
  checkTarget(type, inscl);
  if (current && ['starting', 'waiting_login', 'listing', 'importing'].includes(current.status)) {
    const err = new Error('มีเซสชันดึงไฟล์ที่กำลังทำงานอยู่ ปิดอันเดิมก่อน');
    err.status = 409;
    throw err;
  }
  if (current) await closeSession(current);

  const s = {
    id: randomUUID(), status: 'starting', message: 'กำลังเปิดเบราว์เซอร์', type, month, year, inscl,
    startedAt: new Date().toISOString(), files: [], browser: null, page: null, ownerId,
  };
  current = s;
  touch(s);
  s.timer = setTimeout(() => closeSession(s, 'closed', `เซสชันหมดเวลา (${Math.round(SESSION_MAX_MS / 60000)} นาที)`), SESSION_MAX_MS);

  try {
    s.browser = await chromium.launch({ channel: BROWSER_CHANNEL, headless: false, args: ['--disable-extensions', '--no-first-run'] });
  } catch (err) {
    await closeSession(s, 'error', `เปิดเบราว์เซอร์ไม่ได้ (${BROWSER_CHANNEL}) ต้องรันบนเครื่องที่มีหน้าจอและติดตั้ง Edge/Chrome: ${err.message.split('\n')[0]}`);
    return publicView(s);
  }
  s.browser.on('disconnected', () => {
    if (s.status !== 'ready' && s.status !== 'error') s.status = 'closed';
    s.message = s.message || 'ปิดหน้าต่างเบราว์เซอร์แล้ว';
    s.browser = null;
    s.page = null;
  });

  // ทำงานเบื้องหลัง ไม่รอใน request
  run(s).catch((err) => closeSession(s, 'error', `เกิดข้อผิดพลาด: ${err.message.split('\n')[0]}`));
  return publicView(s);
}

/**
 * ดึงรายการไฟล์ใหม่ (เปลี่ยนสิทธิ/เดือน/ปี) ในเซสชันเดิมที่ล็อกอินอยู่แล้ว ไม่ต้องสแกน ThaiD ใหม่
 * ใช้ได้เมื่อเบราว์เซอร์ยังเปิดอยู่ และสถานะ ready / imported เท่านั้น ทำงานเบื้องหลัง ผู้เรียกโพลสถานะเอง
 */
export async function relistSession(id, ownerId, { type = 'REP', inscl = 'ucs', month, year }) {
  const fail = (status, msg) => Object.assign(new Error(msg), { status });
  checkTarget(type, inscl);
  const s = current && current.id === id && owns(current, ownerId) ? current : null;
  if (!s || !s.browser || !s.context) throw fail(404, 'ไม่พบเซสชันที่ล็อกอินอยู่ (ต้องเริ่มใหม่และสแกน ThaiD)');
  if (!['ready', 'imported', 'error'].includes(s.status) || !s.page) throw fail(409, 'เซสชันยังไม่พร้อมดึงรายการใหม่');

  touch(s);
  Object.assign(s, { type, inscl, month, year, status: 'listing', message: `กำลังอ่านรายการไฟล์ ${TYPE_LABEL[type]}`, files: [], summary: null, importResults: null, downloads: null, batch: null });
  (async () => {
    // เซสชันหมดอายุที่ฝั่ง e-Claim: หน้าจะเด้งกลับไปหน้าล็อกอิน (หาช่องเลือกเดือน/ปีไม่เจอ)
    const parsed = await loadListing(s.page, type, inscl, month, year);
    s.debug = parsed.debug;
    s.files = parsed.files;
    await markImported(s);
    s.status = s.files.length ? 'ready' : 'error';
    s.message = s.files.length
      ? `พบ ${s.files.length} ไฟล์ (OP ใหม่ ${s.summary.newOp})${s.debug?.pages > 1 ? ` · อ่าน ${s.debug.pages} หน้า` : ''}`
      : `อ่านตารางไม่พบรายการ (เดือนนี้อาจไม่มีไฟล์ หรือเซสชัน e-Claim หมดอายุ ให้เริ่มใหม่และสแกน ThaiD) ${debugHint(s.debug)}`;
  })().catch((err) => {
    s.status = 'error';
    s.message = `ดึงรายการไม่สำเร็จ: ${String(err.message || err).split('\n')[0]} (ถ้าเซสชัน e-Claim หมดอายุ ให้เริ่มใหม่และสแกน ThaiD)`;
  });
  return publicView(s);
}

/**
 * ตรวจว่าล็อกอินแล้วหรือยัง: หาข้อความ "Log out" / "ออกจากระบบ" ในทุกแท็บและทุกเฟรมของเบราว์เซอร์
 * (หลังสแกน ThaiD เว็บอาจเปิดแท็บใหม่ หรือหน้า e-Claim อาจอยู่ในเฟรม)
 * คืน { page, seen } — page = แท็บที่ล็อกอินแล้ว, seen = ข้อมูลช่วยดีบัก (url + ข้อความต้นหน้า)
 */
async function findLoggedIn(context) {
  const seen = [];
  for (const page of context.pages()) {
    for (const frame of page.frames()) {
      let text = '';
      try {
        text = await frame.evaluate(() => document.body?.innerText || '');
      } catch {
        continue; // กำลังเปลี่ยนหน้า
      }
      seen.push({ url: frame.url().slice(0, 120), text: text.replace(/\s+/g, ' ').slice(0, 80) });
      if (/log\s*out|ออกจากระบบ/i.test(text)) return { page, seen };
    }
  }
  return { page: null, seen };
}

async function run(s) {
  const context = await s.browser.newContext({ locale: 'th-TH', viewport: { width: 1280, height: 860 } });
  s.context = context;
  const page = await context.newPage();
  s.page = page;
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  // 1) รอผู้ใช้สแกน ThaiD
  s.status = 'waiting_login';
  s.message = 'กรุณาสแกน QR ด้วยแอป ThaiD ในหน้าต่างเบราว์เซอร์ที่เปิดขึ้น';
  const loginDeadline = Date.now() + LOGIN_TIMEOUT_MS;
  let workPage = null;
  for (;;) {
    if (!s.browser) return; // ผู้ใช้ปิดหน้าต่าง
    const found = await findLoggedIn(context);
    s.debug = { waitingFor: 'ข้อความ "Log out" / "ออกจากระบบ" ในหน้าใดหน้าหนึ่ง', pages: found.seen };
    if (found.page) { workPage = found.page; break; }
    if (Date.now() > loginDeadline) { await closeSession(s, 'error', 'หมดเวลารอล็อกอิน (5 นาที)'); return; }
    await sleep(POLL_MS);
  }

  // 2) เปิดหน้า REP เลือกเดือน/ปี แล้วอ่านตาราง
  s.status = 'listing';
  s.message = `ล็อกอินแล้ว กำลังอ่านรายการไฟล์ ${TYPE_LABEL[s.type]}`;
  s.page = workPage;
  const parsed = await loadListing(workPage, s.type, s.inscl, s.month, s.year);
  s.debug = parsed.debug;
  s.files = parsed.files;

  await markImported(s);
  s.status = s.files.length ? 'ready' : 'error';
  s.message = s.files.length
    ? `พบ ${s.files.length} ไฟล์ (OP ใหม่ ${s.summary.newOp})${s.debug?.pages > 1 ? ` · อ่าน ${s.debug.pages} หน้า` : ''}`
    : `อ่านตารางไม่พบรายการ (อาจเลือกเดือนไม่ได้หรือโครงสร้างหน้าเปลี่ยน) ${debugHint(s.debug)}`;
}

/** ข้อความช่วยตรวจตอนอ่านตารางไม่ได้ (ไม่มีข้อมูลผู้ป่วย): จำนวนตาราง หัวตาราง และแถวที่อ่านได้ */
function debugHint(d) {
  if (!d) return '';
  const bits = [`ตาราง ${d.tables ?? '?'}`, `แถวที่อ่านได้ ${d.rows ?? 0}`];
  if (d.headers) bits.push(`หัวตาราง: ${d.headers.join(' | ').slice(0, 200)}`);
  return `[${bits.join(' · ')}]`;
}

/**
 * เปิดหน้ารายการของสิทธิ/ประเภทที่เลือก เลือกเดือน/ปี แล้วอ่านตาราง
 * UC Statement ใช้ปีงบประมาณ (ต.ค.–ธ.ค. ของปี พ.ศ. Y อยู่ในปีงบ Y+1) และปุ่ม "แสดงรายการ"
 */
async function loadListing(page, type, inscl, month, year) {
  await page.goto(pageUrl(type, inscl), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  if (type === 'STM' && inscl === 'ucs') {
    await selectUcFilters(page, month, month >= 10 ? year + 1 : year);
    return readUcStatement(page);
  }
  await selectMonthYear(page, month, year);
  return readAllPages(page, readTable);
}

/**
 * อ่านรายการไฟล์ให้ครบทุกหน้า: ขยาย "Show N entries" เป็นค่ามากสุด แล้วถ้ายังมีปุ่มหน้าถัดไปให้กดอ่านต่อ
 * (ตารางของ e-Claim แบ่งหน้า ถ้าอ่านแค่หน้าแรกไฟล์ส่วนที่เหลือจะหายไป) ไฟล์ซ้ำกันนับครั้งเดียว
 */
async function readAllPages(page, readFn) {
  const expanded = await page.evaluate(() => {
    const sel = document.querySelector('select[name$="_length"]');
    if (!sel) return false;
    const rank = (o) => (Number(o.value) === -1 ? 1e9 : Number(o.value) || 0);
    const best = [...sel.options].sort((a, b) => rank(b) - rank(a))[0];
    if (!best || sel.value === best.value) return false;
    sel.value = best.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  });
  if (expanded) await sleep(1500);

  const key = (f) => f.fileName || f.repNo || f.stmDoc;
  const merged = new Map();
  let result = await readFn(page);
  let pages = 1;
  result.files.forEach((f) => merged.set(key(f), f));
  while (pages < 60) {
    // ปุ่มหน้าถัดไป: DataTables (.paginate_button.next) หรือปุ่ม/ลิงก์ข้อความ ถัดไป / Next / > / »
    const clicked = await page.evaluate(() => {
      const isOff = (el) => el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true'
        || el.hasAttribute('disabled') || el.closest('.disabled') !== null;
      const cands = [...document.querySelectorAll('.paginate_button.next, a, button, li')];
      const next = cands.find((el) => {
        const t = (el.innerText || '').trim();
        return (el.classList.contains('next') && el.classList.contains('paginate_button'))
          || /^(ถัดไป|next|>|›|»|>>)$/i.test(t);
      });
      if (!next || isOff(next) || next.offsetParent === null) return false;
      next.click();
      return true;
    });
    if (!clicked) break;
    await sleep(1200);
    const more = await readFn(page);
    const before = merged.size;
    more.files.forEach((f) => { if (!merged.has(key(f))) merged.set(key(f), f); });
    if (merged.size === before) break; // หน้าถัดไปไม่มีไฟล์ใหม่ (หรือปุ่มไม่เปลี่ยนหน้า) หยุดกันวนซ้ำ
    pages += 1;
  }
  result = { files: [...merged.values()], debug: { ...result.debug, rows: merged.size, pages, expanded } };
  return result;
}

/**
 * เลือกตัวกรองของหน้า UC Statement ทีละช่อง: ปีงบประมาณ -> (รอรายการเดือนโหลด) -> เดือน -> ประเภทผู้ป่วยนอก -> แสดงรายการ
 * ถ้าไม่พบตัวเลือก จะแจ้งรายการที่มีอยู่ในหน้าจริง เพื่อดูว่าผิดที่ปีงบ/เดือน/หรือหน้าไม่ใช่หน้าที่คาดไว้
 */
async function selectUcFilters(page, month, fiscalYear) {
  const monthName = TH_MONTHS[month - 1];
  await page.waitForSelector('select', { timeout: 20_000 }).catch(() => {});
  // ตั้งค่า select ที่มีตัวเลือกตรงเงื่อนไข คืน { ok, selects } (selects = ตัวเลือกของทุกช่อง ใช้แจ้งผู้ใช้เมื่อไม่พบ)
  const setOption = (wanted) => page.evaluate(({ kind, wanted }) => {
    const norm = (t) => String(t).replace(/\s+/g, '').replace(/ฎ/g, 'ฏ'); // ไม่สนช่องว่างและการสะกด ฎ/ฏ ของ "กรกฎาคม"
    const selects = [...document.querySelectorAll('select')];
    const info = selects.map((sel) => [...sel.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 15));
    for (const sel of selects) {
      const i = [...sel.options].findIndex((o) => (kind === 'regex' ? new RegExp(wanted, 'i').test(o.text) : kind === 'contains' ? o.text.includes(wanted) : norm(o.text) === norm(wanted) || o.value === wanted));
      if (i >= 0) { sel.selectedIndex = i; sel.dispatchEvent(new Event('change', { bubbles: true })); return { ok: true, info }; }
    }
    return { ok: false, info };
  }, wanted);
  const fail = (what, r) => new Error(`ไม่พบ${what}ในหน้า Statement ของ e-Claim (ตัวเลือกที่มีในหน้า: ${JSON.stringify(r.info).slice(0, 300)} · ${page.url()})`);

  const y = await setOption({ kind: 'equals', wanted: String(fiscalYear) });
  if (!y.ok) throw fail(`ปีงบประมาณ ${fiscalYear}`, y);
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  await sleep(1500); // รายการเดือนอาจโหลดใหม่หลังเลือกปีงบ
  let m = await setOption({ kind: 'equals', wanted: monthName });
  if (!m.ok) { await sleep(2500); m = await setOption({ kind: 'equals', wanted: monthName }); }
  if (!m.ok) throw fail(`เดือน ${monthName}`, m);
  // หน้านี้ต้องเลือกครบ ปีงบประมาณ + เดือน + ประเภทผู้ป่วย ไม่เช่นนั้นไม่แสดงรายการ
  const t = await setOption({ kind: 'regex', wanted: 'ผู้ป่วยนอก|\\bOP\\b|\\bOPD\\b' });
  if (!t.ok) throw fail('ประเภทผู้ป่วยนอก', t);

  const btn = page.getByRole('button', { name: /แสดงรายการ/ }).first();
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {}),
    btn.click({ timeout: 15_000 }),
  ]);
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
}

/** เลือกเดือน/ปีในฟอร์ม แล้วกดปุ่มแสดงข้อมูล (outpatient = เลือกประเภทผู้ป่วยนอกด้วย ถ้ามีช่องนี้) */
async function selectMonthYear(page, month, year, { button = /แสดงข้อมูล/, outpatient = false } = {}) {
  const monthName = TH_MONTHS[month - 1];
  const picked = await page.evaluate(({ monthName, year, outpatient }) => {
    const out = { month: false, year: false, opts: [...document.querySelectorAll('select')].map((s) => [...s.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 14)) };
    for (const sel of document.querySelectorAll('select')) {
      const opts = [...sel.options];
      if (outpatient) {
        const op = opts.findIndex((o) => /ผู้ป่วยนอก/.test(o.text));
        if (op >= 0) { sel.selectedIndex = op; sel.dispatchEvent(new Event('change', { bubbles: true })); continue; }
      }
      // เทียบชื่อเดือนแบบไม่สนช่องว่างและการสะกด ฎ/ฏ (บางหน้าของ e-Claim สะกด "กรกฏาคม")
      const norm = (t) => String(t).replace(/\s+/g, '').replace(/ฎ/g, 'ฏ');
      const m = opts.findIndex((o) => norm(o.text) === norm(monthName));
      if (m >= 0) { sel.selectedIndex = m; sel.dispatchEvent(new Event('change', { bubbles: true })); out.month = true; continue; }
      const y = opts.findIndex((o) => o.text.trim() === String(year) || o.value === String(year));
      if (y >= 0) { sel.selectedIndex = y; sel.dispatchEvent(new Event('change', { bubbles: true })); out.year = true; }
    }
    return out;
  }, { monthName, year, outpatient });
  if (!picked.month || !picked.year) throw new Error(`ไม่พบช่องเลือกเดือน/ปีในหน้า e-Claim (month=${picked.month}, year=${picked.year}) ต้องการ ${monthName} ${year} · ตัวเลือกที่มีในหน้า: ${JSON.stringify(picked.opts).slice(0, 300)}`);

  const btn = page.getByRole('button', { name: button }).first();
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {}),
    btn.click({ timeout: 15_000 }),
  ]);
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
}

/**
 * อ่านตาราง UC Statement (หน้า statementUCSAction.do, DataTables)
 * คอลัมน์: เลขงวด · วันที่ออก Statement · เดือนที่ให้บริการ · ประเภท · Stmt period · วันที่ส่ง · เลขที่ Statement ·
 *   รหัสหน่วยบริการ · Download Statement · Download โดย สปสช.ส่วนกลาง · ...
 * หาคอลัมน์จากชื่อหัวตาราง (หน้านี้หัวตารางชั้นเดียว) ใช้คอลัมน์ Download Statement เท่านั้น
 */
async function readUcStatement(page) {
  // รอให้ตารางโหลดผลจริง (มีแถวข้อมูล หรือขึ้น No data) ไม่ใช่แค่มีหัวตาราง
  await page.waitForFunction(() => {
    const list = [...document.querySelectorAll('table')];
    return list.some((t) => {
      const rows = [...(t.tBodies[0]?.rows || [])];
      return rows.some((r) => r.cells.length > 5 && /Statement|OPUCS|OP_/i.test(r.innerText)) || /No data available|ไม่พบข้อมูล|ไม่มีข้อมูล/i.test(t.tBodies[0]?.innerText || '');
    });
  }, null, { timeout: 30_000 }).catch(() => {});
  // ขยาย "Show N entries" ให้เห็นทุกแถวในหน้าเดียว
  await page.evaluate(() => {
    const sel = document.querySelector('select[name$="_length"]');
    if (!sel) return;
    const rank = (o) => (Number(o.value) === -1 ? 1e9 : Number(o.value) || 0);
    const best = [...sel.options].sort((a, b) => rank(b) - rank(a))[0];
    if (best) { sel.value = best.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(1500);
  return page.evaluate(() => {
    const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
    const debug = { tables: document.querySelectorAll('table').length, rows: 0, headers: null, sampleCells: null };
    // หัวตารางอาจอยู่คนละ <table> กับแถวข้อมูล (DataTables แบบเลื่อน) จึงหาหัวตารางจากตารางใดก็ได้ที่มีหัวนี้ แล้วอ่านแถวจากตารางที่มีข้อมูลมากที่สุด
    const all = [...document.querySelectorAll('table')];
    const withHead = all.filter((t) => /เลขที่\s*Statement/.test(t.querySelector('thead')?.innerText || ''));
    if (!withHead.length) return { files: [], debug };
    const dataRows = (t) => [...(t.tBodies[0]?.rows || [])].filter((r) => r.cells.length > 5);
    const table = [...withHead, ...all].sort((a, b) => dataRows(b).length - dataRows(a).length)[0];
    const headers = [...withHead[0].querySelectorAll('thead th')].map((th) => clean(th.innerText));
    debug.headers = headers;
    const col = (re) => headers.findIndex((h) => re.test(h));
    const iNo = col(/เลขที่\s*Statement/); const iIssued = col(/วันที่ออก/); const iKind = col(/^ประเภท$/);
    const iPeriod = col(/Stmt\s*period/i); const iHcode = col(/รหัสหน่วยบริการ/); const iDl = col(/^Download\s*Statement/i);
    const files = [];
    for (const r of table.tBodies[0]?.rows || []) {
      const cells = [...r.cells];
      if (iNo < 0 || cells.length <= Math.max(iNo, iDl)) continue; // แถว "No data available" (มีเซลล์เดียว)
      const texts = cells.map((c) => clean(c.innerText));
      const no = texts[iNo];
      if (!no) continue;
      if (!debug.sampleCells) debug.sampleCells = texts.map((t) => t.slice(0, 40));
      const a = iDl >= 0 ? cells[iDl]?.querySelector('a') : null;
      const href = a?.href || '';
      // ลิงก์ที่มี onclick (เช่น downloadBill(...)) ตัวดาวน์โหลดจริงอยู่ใน JavaScript ของหน้า href ชี้กลับหน้ารายการเอง ต้องคลิกปุ่ม ห้ามโหลดตาม href
      const direct = /^https?:\/\//i.test(href) && !/#$/.test(href) && !a?.getAttribute('onclick');
      // ข้อมูลช่วยตรวจลิงก์ดาวน์โหลด: เส้นทาง + ชื่อพารามิเตอร์ (ไม่เก็บค่า) + onclick ช่วงต้น
      let linkInfo = '';
      if (a) {
        try { const u = new URL(href); linkInfo = u.pathname + (u.search ? '?' + [...u.searchParams.keys()].join('&') : ''); } catch { linkInfo = href.slice(0, 40); }
        const oc = a.getAttribute('onclick');
        if (oc) linkInfo += ' onclick:' + oc.replace(/\d{4,}/g, '#').slice(0, 80);
        if (a.target) linkInfo += ' target=' + a.target;
      }
      const period = texts[iPeriod] || '';
      const kind = texts[iKind] || '';
      files.push({
        repNo: no, stmDoc: no, sentAt: texts[iIssued] || '', hcode: texts[iHcode] || '',
        fileName: 'STM_' + no,
        type: /_OP_/i.test(period) || /นอก/.test(kind) ? 'OP' : (/_IP_/i.test(period) || /ใน/.test(kind) ? 'IP' : null),
        total: null, passed: null, failed: null, importType: kind, checkedAt: '', importer: '', note: '',
        excelUrl: a && direct ? href : null,
        clickDl: a && !direct ? iDl : null, // ลิงก์ไม่ใช่ URL ตรง ๆ ให้คลิกในหน้าเพื่อดาวน์โหลด (เก็บเลขคอลัมน์)
        repFileUrl: null,
        linkInfo,
      });
    }
    debug.rows = files.length;
    return { files, debug };
  });
}

/**
 * อ่านตารางรายการไฟล์ (ไม่ดาวน์โหลด)
 * หัวตารางของ e-Claim มีหลายชั้น/รวมเซลล์ ทำให้ตำแหน่งคอลัมน์จากหัวตารางไม่ตรงกับแถวข้อมูล
 * จึงหาแถวข้อมูลจากเซลล์ "ชื่อไฟล์ .ecd" แล้วอ่านคอลัมน์อื่นตามตำแหน่งสัมพัทธ์ (ลำดับคอลัมน์ในหน้า e-Claim คงที่)
 *   วันที่ส่ง · ลำดับที่(เลข REP) · รหัส รพ. · ชื่อ รพ. · File · จำนวน · ผ่าน · ไม่ผ่าน · ประเภทการนำเข้า
 *   · ตรวจสอบแล้ววันที่ · ชื่อผู้นำเข้า · หมายเหตุ · Rep File · Excel File
 */
async function readTable(page) {
  return page.evaluate(() => {
    const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
    const tables = [...document.querySelectorAll('table')];
    const debug = { tables: tables.length, rows: 0, sampleCells: null, skipped: 0 };
    const num = (v) => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
    const isFileCell = (t) => /\.ecd$/i.test(t) && /eclaim/i.test(t);

    const files = [];
    for (const table of tables) {
      for (const r of table.querySelectorAll('tr')) {
        const cells = [...r.children];
        const texts = cells.map((c) => clean(c.innerText));
        // ชื่อไฟล์อยู่ในเซลล์ของตัวเอง (ไม่ใช่ลิงก์ Rep File ที่ขึ้นต้นด้วย rep_)
        const f = texts.findIndex((t) => isFileCell(t) && !/^rep_/i.test(t));
        if (f < 4) { if (texts.some(isFileCell)) debug.skipped += 1; continue; }
        const at = (k) => texts[f + k] ?? '';
        const links = [...r.querySelectorAll('a')].map((a) => ({ text: clean(a.innerText), href: a.href }));
        const excel = links.find((l) => /excel/i.test(l.text));
        const repFile = links.find((l) => /^rep_/i.test(l.text) || /\.ecd$/i.test(l.text));
        const fileName = texts[f];
        const m = fileName.match(/_(OP|IP)[A-Z]*_/i); // eclaim_11344_OP_... (UCS) หรือ eclaim_11344_OPCS_... (สิทธิอื่น: ตัวอักษรต่อท้ายบอกสิทธิ)
        if (!debug.sampleCells) debug.sampleCells = texts.map((t) => t.slice(0, 40));
        files.push({
          repNo: texts[f - 3] || '',
          sentAt: texts[f - 4] || '',
          hcode: texts[f - 2] || '',
          fileName,
          type: m ? m[1].toUpperCase() : null,
          total: num(at(1)),
          passed: num(at(2)),
          failed: num(at(3)),
          importType: at(4),
          checkedAt: at(5),
          importer: at(6),
          note: at(7),
          excelUrl: excel?.href || null,
          repFileUrl: repFile?.href || null,
        });
      }
    }
    const seen = new Set();
    const unique = files.filter((f) => (seen.has(f.fileName) ? false : seen.add(f.fileName)));
    debug.rows = unique.length;
    debug.duplicatesDropped = files.length - unique.length;
    return { files: unique, debug };
  });
}


/**
 * ติดป้ายว่าไฟล์ไหนนำเข้าแล้ว: เทียบเลขที่ REP กับ nhso_lines และเทียบชื่อไฟล์กับประวัติการนำเข้า (import_batches)
 * (ค่า rep_no ในไฟล์อาจมีคำนำหน้า/ต่อท้าย จึงเทียบแบบ "มีเลขนั้นอยู่ในค่า")
 */
async function markImported(s) {
  const isStm = s.type === 'STM';
  // Statement: เลขที่เอกสาร (stm_doc) ในข้อมูลที่นำเข้าคือชื่อไฟล์ .ecd (ไม่มีนามสกุล) ใช้เทียบ ส่วน REP เทียบเลขที่ REP
  const { rows: repRows } = await db.query(isStm
    ? "SELECT DISTINCT stm_doc AS rep_no FROM stm_lines WHERE stm_doc IS NOT NULL"
    : 'SELECT DISTINCT rep_no FROM nhso_lines WHERE rep_no IS NOT NULL');
  const repList = repRows.map((r) => String(r.rep_no));
  const { rows: batchRows } = await db.query('SELECT file_name FROM import_batches WHERE file_type = $1', [isStm ? 'STM' : 'REP']);
  const batchNames = batchRows.map((r) => String(r.file_name).toLowerCase());
  const baseOf = (f) => String(f.fileName).replace(/\.ecd$/i, '').toLowerCase();
  s.files.forEach((f) => {
    const stmKey = isStm ? normalizeStmDoc(f.stmDoc || f.fileName) : null; // UC: OPUCS256908-01
    const byRep = isStm
      ? repList.some((h) => String(h).toLowerCase() === baseOf(f) || (stmKey && normalizeStmDoc(h) === stmKey))
      : Boolean(f.repNo) && repList.some((h) => h === f.repNo || h.includes(f.repNo) || (h.length >= 6 && f.repNo.includes(h)));
    const byName = batchNames.some((n) => n.includes(baseOf(f)));
    f.imported = byRep || byName;
  });
  const op = s.files.filter((f) => f.type === 'OP');
  s.summary = {
    total: s.files.length,
    op: op.length,
    ip: s.files.filter((f) => f.type === 'IP').length,
    newOp: op.filter((f) => !f.imported).length,
    imported: s.files.filter((f) => f.imported).length,
  };
}

/** รูปแบบไฟล์ที่ใช้อ่านไฟล์จาก e-Claim: REP ค่าเริ่มต้น "e-Claim REP OPD" · STM เลือกตามสิทธิ (ชื่อรูปแบบมีรหัสสิทธิ เช่น "Statement UC", "Statement OFC") ถ้าไม่มีใช้ตัวแรกที่เปิดใช้งาน */
async function loadProfile(type, inscl) {
  const { rows } = await db.query(
    `SELECT * FROM column_mappings WHERE file_type = $1 AND is_active
     ORDER BY (name ILIKE '%REP OPD%') DESC, (name ILIKE $2) DESC, id LIMIT 1`,
    [type === 'STM' ? 'STM' : 'REP', `% ${INSCLS[inscl]?.code || 'UC'} %`],
  );
  if (!rows[0]) throw new Error(`ไม่พบรูปแบบไฟล์ ${TYPE_LABEL[type] || 'REP'} ที่ใช้งานอยู่ (ตั้งค่าที่เมนู "รูปแบบไฟล์ Excel")`);
  return rows[0];
}

const DOWNLOAD_GAP_MS = 2000; // หน่วงระหว่างไฟล์ ไม่ยิงถี่
const MAX_CONSECUTIVE_FAILURES = 3;
const MAX_KEEP_BYTES = 150 * 1024 * 1024; // เก็บไฟล์ที่โหลดไว้ในหน่วยความจำเพื่อให้บันทึกเป็น zip ได้ ไม่เกินเท่านี้

/** รวมไฟล์ที่ดาวน์โหลดในเซสชันเป็น zip (null ถ้าไม่มีไฟล์) ใช้โหมดเก็บเฉยๆ เพราะ xlsx บีบอัดอยู่แล้ว */
export function zipDownloads(id, ownerId) {
  if (!current || current.id !== id || !owns(current, ownerId) || !current.downloads?.length) return null;
  touch(current, AFTER_IMPORT_IDLE_MS);
  // ชื่อไฟล์ zip: ประเภท_สิทธิ_ปีเดือน (พ.ศ. ตามที่เลือกในหน้าเว็บ) เช่น REP_UC_256903 (ตอนนี้ดึงเฉพาะสิทธิ UCS)
  const zipName = `${current.type || 'REP'}_${INSCLS[current.inscl]?.code || 'UC'}_${current.year}${String(current.month).padStart(2, '0')}.zip`;
  const used = new Map();
  const entries = {};
  for (const { fileName, buffer } of current.downloads) {
    const safe = String(fileName).replace(/[\\/:*?"<>|]/g, '_');
    const n = (used.get(safe) || 0) + 1;
    used.set(safe, n);
    entries[n > 1 ? safe.replace(/(\.[^.]+)?$/, `_${n}$1`) : safe] = [new Uint8Array(buffer), { level: 0 }];
  }
  return { name: zipName, data: Buffer.from(zipSync(entries)) };
}

/** ดาวน์โหลดไฟล์ Excel ผ่านเซสชันที่ล็อกอินอยู่ (อยู่ในหน่วยความจำ ไม่เขียนลงดิสก์) */
async function downloadExcel(s, f) {
  let buffer;
  let named = null;
  let mode = '';
  if (f.excelUrl) {
    if (new URL(f.excelUrl).origin !== EXCEL_ORIGIN) throw new Error('ลิงก์ดาวน์โหลดไม่ได้อยู่ในโดเมน e-Claim จึงไม่ดาวน์โหลด');
    const resp = await s.context.request.get(f.excelUrl, { timeout: 90_000, maxRedirects: 3 });
    if (!resp.ok()) throw new Error(`ดาวน์โหลดไม่ได้ (HTTP ${resp.status()})`);
    if (new URL(resp.url()).origin !== EXCEL_ORIGIN) throw new Error('ถูกส่งต่อไปโดเมนอื่น จึงยกเลิกการดาวน์โหลด');
    buffer = await resp.body();
    const cd = resp.headers()['content-disposition'] || '';
    named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd)?.[1] || null;
    mode = 'ลิงก์ตรง';
  } else if (typeof f.clickDl === 'number' && s.page) {
    // UC Statement: ลิงก์ Download ไม่ใช่ URL ตรง ๆ คลิกในหน้ารายการแล้วรับไฟล์ที่เบราว์เซอร์ดาวน์โหลด (อยู่ในหน่วยความจำ)
    // สั่งคลิกผ่าน DOM ของหน้าโดยตรง (ไม่ขึ้นกับว่าปุ่มมองเห็น/ถูกบัง/อยู่ในตารางเลื่อนแนวนอนหรือไม่ ซึ่งเคยทำให้ locator.click หมดเวลา)
    const dlPromise = s.page.waitForEvent('download', { timeout: 90_000 });
    dlPromise.catch(() => {});
    const clicked = await s.page.evaluate(({ no, col }) => {
      const anchors = [...document.querySelectorAll('a')].filter((a) => /downloadBill/i.test(a.getAttribute('onclick') || ''));
      let a = anchors.find((x) => (x.getAttribute('onclick') || '').includes(no));
      if (!a) {
        const row = [...document.querySelectorAll('tr')].find((r) => (r.innerText || '').includes(no) && r.cells.length > col);
        a = row?.cells[col]?.querySelector('a') || null;
      }
      if (!a) return { ok: false, anchors: anchors.length };
      a.click();
      return { ok: true };
    }, { no: f.repNo, col: f.clickDl });
    if (!clicked.ok) {
      throw new Error(`ไม่พบปุ่มดาวน์โหลดของ ${f.repNo} ในหน้ารายการ (พบปุ่มดาวน์โหลดในหน้า ${clicked.anchors} ปุ่ม · หน้าปัจจุบัน ${s.page.url()}) ให้กด "ดึงรายการใหม่" แล้วลองอีกครั้ง`);
    }
    const download = await dlPromise.catch(() => {
      throw new Error('คลิกปุ่มดาวน์โหลดแล้ว แต่หน้าไม่ส่งไฟล์กลับมาภายใน 90 วินาที (เซสชันอาจหมดอายุ ให้เริ่มใหม่และสแกน ThaiD)');
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of await download.createReadStream()) {
      size += chunk.length;
      if (size > MAX_DOWNLOAD_BYTES) { await download.cancel().catch(() => {}); throw new Error('ไฟล์ใหญ่เกิน 30 MB'); }
      chunks.push(chunk);
    }
    buffer = Buffer.concat(chunks);
    // เบราว์เซอร์ที่ควบคุมด้วย Playwright เก็บไฟล์ในโฟลเดอร์ชั่วคราวโดยตั้งชื่อเป็นรหัส (GUID) ไม่มีนามสกุล
    // ถ้าเว็บไม่ส่งชื่อไฟล์มา ชื่อที่ได้ก็เป็นรหัสนั้น จึงใช้เฉพาะชื่อที่มีนามสกุลจริง ไม่เช่นนั้นใช้ชื่อจากรายการ (STM_<เลขที่ Statement>)
    const suggested = download.suggestedFilename() || '';
    named = /\.[A-Za-z0-9]{2,5}$/.test(suggested) ? suggested : null;
    mode = 'คลิกปุ่ม';
  } else {
    throw new Error('ไม่พบลิงก์ดาวน์โหลดของไฟล์นี้');
  }
  if (buffer.length > MAX_DOWNLOAD_BYTES) throw new Error('ไฟล์ใหญ่เกิน 30 MB');
  const head = buffer.subarray(0, 4);
  const isZip = head[0] === 0x50 && head[1] === 0x4b; // .xlsx
  const isOle = head[0] === 0xd0 && head[1] === 0xcf; // .xls
  if (!isZip && !isOle) {
    // บอกชนิดไฟล์ที่ได้จริง (ไม่แสดงเนื้อหา) เพื่อดูว่าปุ่มดาวน์โหลดนี้ให้อะไร หรือเซสชันหมดอายุแล้วได้หน้าเว็บมาแทน
    const head8 = buffer.subarray(0, 8);
    const txt = buffer.subarray(0, 300).toString('utf8').trimStart().toLowerCase();
    const isHtml = /^<(!doctype|html|head|body)/.test(txt);
    const guess = txt.startsWith('%pdf') ? 'PDF' : isHtml ? 'หน้าเว็บ HTML' : txt.startsWith('<?xml') ? 'XML' : /^[\x20-\x7e฀-๿\s]+$/.test(txt) ? 'ข้อความ/CSV' : 'ไม่ทราบชนิด';
    // หน้าเว็บ: บอกชื่อหน้า (title) กับข้อความต้นหน้าสั้น ๆ เพื่อดูว่าเป็นหน้าอะไร (เช่น หน้าล็อกอิน / หน้าแจ้งข้อผิดพลาด) ข้อมูลในไฟล์ Excel ไม่เกี่ยว
    let page = '';
    if (isHtml) {
      const html = buffer.subarray(0, 60_000).toString('utf8');
      const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 80);
      const body = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
      page = ` · หน้าเว็บ: ${title ? `“${title}” ` : ''}ข้อความต้นหน้า: ${body}`;
    }
    throw new Error(`ได้ไฟล์ที่ไม่ใช่ Excel: ${guess} (${buffer.length} ไบต์, ไบต์แรก ${head8.toString('hex')}${named ? `, ชื่อ ${named}` : ''}) วิธีโหลด: ${mode}${f.linkInfo ? ` · ลิงก์: ${f.linkInfo}` : ''}${page}`);
  }
  const base = String(f.fileName).replace(/\.ecd$/i, '');
  let fileName = `${f.stmDoc ? '' : 'rep_'}${base}${isZip ? '.xlsx' : '.xls'}`;
  if (named) {
    try { fileName = decodeURIComponent(named); } catch { fileName = named; }
  }
  return { buffer, fileName };
}

/**
 * ดาวน์โหลดและนำเข้าไฟล์ที่เลือก (เฉพาะ OP ที่ยังไม่นำเข้า) ทีละไฟล์ แล้วรายงานผลรายไฟล์
 * ทำงานเบื้องหลัง ผู้เรียกโพลสถานะจาก getSession (status: importing -> imported)
 */
export async function startImport(id, { repNos, userId, onFinish, force = false }) {
  const s = current && current.id === id && owns(current, userId ?? undefined) ? current : null;
  const fail = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
  if (!s) throw fail(404, 'ไม่พบเซสชัน (อาจถูกปิดแล้ว)');
  if (!['ready', 'imported'].includes(s.status)) throw fail(409, 'เซสชันยังไม่พร้อมนำเข้า (ต้องอ่านรายการไฟล์เสร็จก่อน)');
  const want = new Set(repNos.map(String));
  const targets = s.files.filter((f) => want.has(f.repNo));
  const notFound = [...want].filter((no) => !targets.some((f) => f.repNo === no));
  if (notFound.length) throw fail(400, `ไม่พบเลขที่ REP ในรายการ: ${notFound.join(', ')}`);
  const bad = targets.filter((f) => f.type !== 'OP' || !(f.excelUrl || typeof f.clickDl === 'number'));
  if (bad.length) throw fail(400, `นำเข้าได้เฉพาะไฟล์ OP ที่มีลิงก์ Excel: ${bad.map((f) => f.repNo).join(', ')}`);

  runImport(s, targets, { userId, force, onFinish }).catch((err) => {
    s.status = 'error';
    s.message = `นำเข้าไม่สำเร็จ: ${String(err.message || err).split('\n')[0]}`;
  });
  return publicView(s);
}

/**
 * ตัวนำเข้าจริง (ใช้ทั้งนำเข้าที่เลือกเอง และโหมดดึงหลายเดือน)
 *  accumulate = สะสมไฟล์ที่โหลดไว้ใน s.downloads ต่อจากงานก่อนหน้า (โหมดหลายเดือน)
 *  finish = false → ไม่ตั้งสถานะ imported ตอนจบ (ผู้เรียกจะตั้งเองหลังจบทุกงาน)
 * คืนจำนวน { done, skipped, error }
 */
async function runImport(s, targets, { userId, force = false, accumulate = false, finish = true, onFinish } = {}) {
  touch(s);
  s.status = 'importing';
  s.importResults = targets.map((f) => ({ repNo: f.repNo, fileName: f.fileName, state: 'pending', message: '' }));
  s.message = `กำลังนำเข้า 0/${targets.length} ไฟล์`;
  {
    const profile = await loadProfile(s.type, s.inscl);
    // Statement ไม่แยกยอดรายกองทุน (เหมือนหน้านำเข้าไฟล์)
    const { rows: funds } = s.type === 'STM' ? { rows: [] }
      : await db.query('SELECT code, stm_columns, rep_subfunds FROM funds WHERE is_active ORDER BY sort_order, code');
    let failStreak = 0;
    if (!accumulate || !s.downloads) s.downloads = [];
    let savedBytes = s.downloads.reduce((n, d) => n + d.buffer.length, 0);
    // ดาวน์โหลดไฟล์ถัดไปล่วงหน้าระหว่างที่นำเข้าไฟล์ปัจจุบัน (ยังโหลดทีละไฟล์ ไม่ยิงพร้อมกัน)
    const startDownload = (idx) => {
      const p = (async () => {
        if (idx > 0) await sleep(DOWNLOAD_GAP_MS);
        if (!s.browser) throw new Error('เบราว์เซอร์ถูกปิด');
        return downloadExcel(s, targets[idx]);
      })();
      p.catch(() => {}); // กัน unhandled rejection ถ้าไม่ได้ใช้ผลลัพธ์
      return p;
    };
    let pending = null; // งานดาวน์โหลดของไฟล์ที่ i
    for (let i = 0; i < targets.length; i += 1) {
      const f = targets[i];
      const r = s.importResults[i];
      if (!s.browser) { r.state = 'skipped'; r.message = 'เบราว์เซอร์ถูกปิด'; continue; }
      if (failStreak >= MAX_CONSECUTIVE_FAILURES) { r.state = 'skipped'; r.message = 'หยุดเพราะผิดพลาดติดกันหลายไฟล์'; continue; }
      try {
        // ตรวจซ้ำก่อนนำเข้า กันนำเข้าซ้ำถ้ามีคนนำเข้าไฟล์เดียวกันไปแล้ว
        if (i === 0 || !pending) await markImported(s);
        // force = ผู้ใช้สั่งนำเข้าซ้ำ: รายการเดิมถูกอัปเดตตาม TRAN_ID/เลขเอกสาร ไม่เพิ่มซ้ำ
        if (f.imported && !force) { r.state = 'skipped'; r.message = 'นำเข้าแล้ว'; pending = null; continue; }
        r.state = 'downloading';
        const current_ = pending || startDownload(i);
        pending = null;
        const { buffer, fileName } = await current_;
        if (i + 1 < targets.length && (force || !targets[i + 1].imported)) pending = startDownload(i + 1);
        if (s.downloads && savedBytes + buffer.length <= MAX_KEEP_BYTES) {
          s.downloads.push({ fileName, buffer });
          savedBytes += buffer.length;
        }
        r.state = 'importing';
        const parsed = parseExcel(buffer, profile, funds, fileName);
        if (parsed.missingRequired.length) throw new Error(`ไฟล์ขาดคอลัมน์ที่จำเป็น: ${parsed.missingRequired.join(', ')}`);
        if (!parsed.records.length) throw new Error('ไม่พบรายการที่นำเข้าได้ในไฟล์');
        const saved = await saveImport({ fileName, profile, parsed, userId });
        r.state = 'done';
        r.message = `เพิ่ม ${saved.inserted} · อัปเดต ${saved.updated}${saved.errorCount ? ` · ผิดพลาด ${saved.errorCount} แถว` : ''}`;
        r.batchId = saved.batchId;
        // เทียบยอดกับยอดรวมที่ สปสช. ระบุในไฟล์ (ถ้ามี): ไม่ตรง = เตือน แต่ยังนำเข้าแล้ว
        r.checkStatus = saved.check?.status || null;
        const ck = checkMessage(saved.check);
        if (ck) r.message += ` · ${ck}`;
        failStreak = 0;
      } catch (err) {
        r.state = 'error';
        r.message = String(err.message || err).split('\n')[0];
        failStreak += 1;
      }
      s.message = `กำลังนำเข้า ${i + 1}/${targets.length} ไฟล์`;
    }
    await markImported(s).catch(() => {});
    const count = (st) => s.importResults.filter((x) => x.state === st).length;
    const result = { done: count('done'), skipped: count('skipped'), error: count('error') };
    s.summary = { ...s.summary, result };
    if (finish) {
      s.status = 'imported';
      touch(s, AFTER_IMPORT_IDLE_MS);
      s.message = `นำเข้าเสร็จ: สำเร็จ ${result.done} · ข้าม ${result.skipped} · ผิดพลาด ${result.error}`;
      await onFinish?.({ files: targets.length, ...result });
    }
    return result;
  }
}

const BATCH_MAX_JOBS = 48; // สิทธิ × เดือน ต่อครั้ง (เช่น 4 สิทธิ × 12 เดือน)

/**
 * ดึงหลายเดือน/หลายสิทธิต่อเนื่องในเซสชันเดียว (สแกน ThaiD ครั้งเดียว)
 * jobs: [{ type, inscl, month, year }] — แต่ละงาน = อ่านรายการ + นำเข้าไฟล์ OP ที่ยังไม่เคยนำเข้า (force = นำเข้าซ้ำทั้งหมด)
 * ไฟล์ที่นำเข้าแล้วถูกข้ามอัตโนมัติ งานที่ไม่มีไฟล์ถือว่าว่าง (ไม่ใช่ข้อผิดพลาด)
 * หยุดทั้งชุดเมื่ออ่านรายการไม่ได้ (มักเพราะเซสชัน e-Claim หมดอายุ) หรือนำเข้าล้มเหลวติดกันทั้งงาน
 * ผู้เรียกโพลสถานะจาก getSession (batch.jobs มีผลรายงาน)
 */
export async function startBatch(id, { jobs, userId, force = false, onFinish }) {
  const fail = (status, msg) => Object.assign(new Error(msg), { status });
  const s = current && current.id === id && owns(current, userId ?? undefined) ? current : null;
  if (!s || !s.browser || !s.context) throw fail(404, 'ไม่พบเซสชันที่ล็อกอินอยู่ (ต้องเริ่มใหม่และสแกน ThaiD)');
  if (!['ready', 'imported', 'error'].includes(s.status) || !s.page) throw fail(409, 'เซสชันยังไม่พร้อม (รอให้งานก่อนหน้าเสร็จก่อน)');
  if (!Array.isArray(jobs) || !jobs.length) throw fail(400, 'ไม่มีงานที่จะดึง');
  if (jobs.length > BATCH_MAX_JOBS) throw fail(400, `ดึงได้ครั้งละไม่เกิน ${BATCH_MAX_JOBS} งาน (สิทธิ × เดือน)`);
  jobs.forEach((j) => checkTarget(j.type, j.inscl));

  touch(s);
  s.batch = {
    startedAt: new Date().toISOString(),
    force,
    jobs: jobs.map((j) => ({ ...j, state: 'pending', message: '', files: 0, done: 0, skipped: 0, error: 0 })),
  };
  s.downloads = [];
  s.importResults = null;
  s.summary = null;
  s.files = [];

  (async () => {
    let aborted = null;
    for (let i = 0; i < s.batch.jobs.length; i += 1) {
      const job = s.batch.jobs[i];
      if (!s.browser) aborted = aborted || 'เบราว์เซอร์ถูกปิด';
      if (aborted) { job.state = 'skipped'; job.message = aborted; continue; }
      const label = `${TYPE_LABEL[job.type]} ${INSCLS[job.inscl].code} ${String(job.month).padStart(2, '0')}/${job.year}`;
      try {
        Object.assign(s, { type: job.type, inscl: job.inscl, month: job.month, year: job.year, status: 'listing', files: [], summary: null });
        job.state = 'listing';
        s.message = `งานที่ ${i + 1}/${s.batch.jobs.length}: อ่านรายการ ${label}`;
        touch(s);
        const parsed = await loadListing(s.page, job.type, job.inscl, job.month, job.year);
        s.debug = parsed.debug;
        s.files = parsed.files;
        await markImported(s);
        job.files = s.files.length;
        const targets = s.files.filter((f) => f.type === 'OP' && (f.excelUrl || typeof f.clickDl === 'number') && (force || !f.imported));
        if (!s.files.length) { job.state = 'empty'; job.message = 'ไม่มีไฟล์ในเดือนนี้'; continue; }
        if (!targets.length) { job.state = 'done'; job.message = 'นำเข้าครบแล้ว ไม่มีไฟล์ใหม่'; continue; }
        job.state = 'importing';
        s.message = `งานที่ ${i + 1}/${s.batch.jobs.length}: นำเข้า ${label} (${targets.length} ไฟล์)`;
        const r = await runImport(s, targets, { userId, force, accumulate: true, finish: false });
        Object.assign(job, r);
        job.results = s.importResults.map((x) => ({ repNo: x.repNo, state: x.state, message: x.message, checkStatus: x.checkStatus || null }));
        job.state = r.error ? 'warn' : 'done';
        job.message = `สำเร็จ ${r.done} · ข้าม ${r.skipped} · ผิดพลาด ${r.error}`;
        if (r.error && !r.done) aborted = `หยุดเพราะ ${label} นำเข้าไม่สำเร็จเลย (เซสชันอาจหมดอายุ)`;
      } catch (err) {
        job.state = 'error';
        job.message = String(err.message || err).split('\n')[0];
        aborted = `หยุดเพราะ ${label} อ่านรายการไม่ได้ (เซสชัน e-Claim อาจหมดอายุ ให้เริ่มใหม่และสแกน ThaiD)`;
      }
    }
    const sum = (k) => s.batch.jobs.reduce((n, j) => n + (j[k] || 0), 0);
    const totals = { jobs: s.batch.jobs.length, done: sum('done'), skipped: sum('skipped'), error: sum('error'), aborted: Boolean(aborted) };
    s.batch.finishedAt = new Date().toISOString();
    s.batch.totals = totals;
    s.status = 'imported';
    touch(s, AFTER_IMPORT_IDLE_MS);
    s.message = `ดึงหลายเดือนเสร็จ: นำเข้า ${totals.done} ไฟล์ · ข้าม ${totals.skipped} · ผิดพลาด ${totals.error}${aborted ? ` · ${aborted}` : ''}`;
    await onFinish?.(totals);
  })().catch((err) => {
    s.status = 'error';
    s.message = `ดึงหลายเดือนไม่สำเร็จ: ${String(err.message || err).split('\n')[0]}`;
  });
  return publicView(s);
}

/** ปิดเบราว์เซอร์เมื่อ process จบ */
process.once('exit', () => { if (current?.browser) current.browser.close().catch(() => {}); });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGUSR2']) {
  process.once(sig, async () => {
    if (current) await closeSession(current, 'closed', 'เซิร์ฟเวอร์ปิดตัว').catch(() => {});
    process.kill(process.pid, sig); // ส่งสัญญาณเดิมซ้ำ ให้ process จบตามปกติ
  });
}

/** เปิดใช้ฟีเจอร์นี้หรือไม่: ตั้ง NHSO_SYNC_ENABLED=true/false ถ้าไม่ตั้ง = เปิดเฉพาะนอก production */
export const nhsoSyncEnabled = () => {
  const v = String(process.env.NHSO_SYNC_ENABLED ?? '').toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return process.env.NODE_ENV !== 'production';
};
