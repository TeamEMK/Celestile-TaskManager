/**
 * FMS — live Google Sheet read/write + config-table queries.
 *
 * Unlike the app's own "database" (lib/sheets-client.js, one fixed
 * spreadsheet), FMS points at whatever external Google Sheet the admin
 * configures per fms_sheets row. That sheet stays the real source of truth:
 * we only read pending rows from it and write the Actual/done cell back into
 * it — nothing about task data is copied into our own DB.
 *
 * The sheets-DB SQL engine (lib/sql-sheets.js) has no JOIN support, so every
 * multi-table lookup here is a separate query + in-memory join.
 */
import { pool, ensureSchema } from '@/lib/db';
import { getSheetsClient } from '@/lib/googleCreds';
import { maybeUploadToDriveWithLink, uploadRefusalReason } from '@/lib/googleDrive';
import { fieldVisibility, colKey, matchesCondition, alertWhen, isRequiredField, followUpTripped } from '@/lib/fieldVisibility';
import { isOrderField, isValidOrderNumber, normalizeOrderNumber, ORDER_HINT } from '@/lib/orderNumber';
import { compareKey, isUniqueField } from '@/lib/uniqueIntake';
import { stateForCity, isCityField, isStateField } from '@/lib/indianCities';
import { isDateOffsetField, computeDateOffset } from '@/lib/dateOffset';
import { sendWhatsApp, isWhatsappConfigured, fmsStepAssignedMessage } from '@/lib/whatsapp';
import { isHttpUrl } from '@/lib/url';
import { branchScopeFor, rowInBranchScope, rowBranch } from '@/lib/liveTrackingView';
import { listSlabs } from '@/lib/imsSheet';
import { raiseQcAlert } from '@/lib/qcAlerts';
import { logRevision } from '@/lib/revisions';
import { filterByArea } from '@/lib/areaMatch';
import { linkedStepAutoAnswers, STEP2_URL_RE, selfCompletes } from '@/lib/fmsOpenUrl';
import { doerRouteFor, resolveRoute, routedDoer, matchUser } from '@/lib/fmsDoerRoutes';
import { reworkPlan, isApprovalField, sendsBack, expandDoerOptions } from '@/lib/fmsRework';

/* ── auth + low-level sheet I/O ──────────────────────────────────────── */

const getSheetsRW = getSheetsClient;

// The Drive helpers hand a data: URI back unchanged when they can't upload it
// (unsupported type, over 20MB, Drive error). Written as-is it hits Sheets'
// 50,000-char cell cap and surfaces as "Invalid data[n]" — say what happened.
function assertUploaded(value, label) {
  if (typeof value === 'string' && value.startsWith('data:')) {
    const why = uploadRefusalReason(value) || 'Google Drive rejected the upload (see the server log for [googleDrive])';
    throw new Error(`"${label}" — the file could not be uploaded: ${why}.`);
  }
}

// A hung/slow call to Google (flaky network, a huge sheet, a rate-limited
// project) used to have no ceiling — the request just sat there, which is
// what made the FMS page's "Loading…" look stuck. Bound every call and retry
// the transient failure codes with backoff, same policy as the app's own
// Sheets-as-DB client (lib/sheets-client.js's withRetry).
const REQUEST_TIMEOUT_MS = 20000;
const WRITE_TIMEOUT_MS = 45000;

// The timeout above surfaces as an AbortError whose message — "The operation
// was aborted." — says nothing about sheets, and used to be shown to the user
// verbatim under a hint about sharing and tab names, sending people to check
// permissions that were never the problem.
export function isSheetTimeout(err) {
  return err?.code === 'ECONNABORTED'
    || err?.name === 'AbortError'
    || /aborted|timeout/i.test(err?.message || '');
}

async function withRetry(fn, label = 'fms-sheets', { timeoutRetries = 1 } = {}) {
  const delays = [500, 1200, 2500, 5000];
  let lastErr, timedOut = 0;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try { return await fn(); }
    catch (err) {
      const code = err?.code || err?.response?.status;
      // A read that ran past the timeout is usually Google having a slow
      // moment on a big sheet, not a broken one — worth one more go. Only
      // one, though: each attempt can burn the full REQUEST_TIMEOUT_MS, and
      // someone is waiting on a page load.
      const retryable = code === 429 || code === 503 || code === 500
        || (isSheetTimeout(err) && timedOut < timeoutRetries);
      if (isSheetTimeout(err)) timedOut++;
      if (!retryable || attempt === delays.length) { lastErr = err; break; }
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
  throw lastErr;
}

/* ── short-lived read cache ───────────────────────────────────────────────
 * The Dashboard auto-refreshes every 60s (DashboardClient's router.refresh
 * timer) and, on top of that, the FMS page / All-Tasks / MIS / the daily
 * WhatsApp reminder each independently read the same live sheets around the
 * same time. Every one of those used to be its own fresh network round trip
 * to Google with zero reuse. This cache collapses near-simultaneous reads of
 * the identical range into one API call — long enough to matter under that
 * load pattern, short enough that a "Mark done" click still shows up
 * elsewhere within a few seconds. Any write invalidates its spreadsheet's
 * entries immediately so verify-after-write reads (submitIntakeRow) stay correct.
 */
const _rangeCache = new Map(); // `${spreadsheetId}::${range}` -> { at, data }
// Matches sheets-client.js's CACHE_TTL_MS (same trade-off, same reasoning):
// the Dashboard's 60s auto-refresh means most reads land well inside this
// window anyway, so raising it from 8s cuts how often each FMS sheet's full
// range gets re-downloaded without meaningfully changing what a user sees —
// a "Mark done" click still invalidates its own sheet immediately (see
// invalidateRangeCache), so only OTHER users' near-simultaneous edits are
// delayed, and only up to this TTL.
const RANGE_CACHE_TTL_MS = 20000;
// Bounded. Entries were only ever added, never removed, and each one holds a
// whole sheet's values — on a long-lived PM2 process with many FMS flows and
// step-scoped ranges that grows without limit. Map keeps insertion order, so
// dropping the oldest key gives a fixed ceiling.
const RANGE_CACHE_MAX = 60;

// In-flight reads, so callers that miss the cache at the same moment (the
// Dashboard, All Tasks and the FMS list loading together) share one Google
// call instead of each firing their own. `_rangeGen` bumps on every write to
// a spreadsheet: a read that started before the write is neither cached nor
// handed to callers arriving after it.
const _rangeInflight = new Map();
const _rangeGen = new Map();

function invalidateRangeCache(spreadsheetId) {
  _rangeGen.set(spreadsheetId, (_rangeGen.get(spreadsheetId) || 0) + 1);
  for (const key of _rangeInflight.keys()) {
    if (key.startsWith(`${spreadsheetId}::`)) _rangeInflight.delete(key);
  }
  for (const key of _rangeCache.keys()) {
    if (key.startsWith(`${spreadsheetId}::`)) _rangeCache.delete(key);
  }
}

export function extractSpreadsheetId(urlOrId) {
  if (!urlOrId) return null;
  const m = String(urlOrId).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : String(urlOrId).trim();
}

function colToIdx(letter) {
  const s = String(letter || '').trim().toUpperCase();
  if (!s) return -1;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) - 64;
    if (c < 1 || c > 26) return -1;
    n = n * 26 + c;
  }
  return n - 1;
}

function idxToCol(idx) {
  let n = idx + 1, s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// Header row only — fast, for populating column pickers in the admin UI.
export async function fetchHeaders(sheetUrlOrId, tabName, headerRow) {
  const sheets = getSheetsRW();
  const spreadsheetId = extractSpreadsheetId(sheetUrlOrId);
  const hRow = parseInt(headerRow) || 1;
  const range = tabName ? `${tabName}!${hRow}:${hRow}` : `${hRow}:${hRow}`;
  const res = await withRetry(() => sheets.spreadsheets.values.get({
    spreadsheetId, range, majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE',
  }, { timeout: REQUEST_TIMEOUT_MS }), 'fetchHeaders');
  const raw = (res.data.values || [[]])[0] || [];
  return raw
    .map((h, i) => ({ name: String(h ?? '').trim() || `COL_${idxToCol(i)}`, col: idxToCol(i), index: i }))
    .filter((h) => String(h.name).trim().length > 0);
}

// Generic range read (e.g. `${tabName}!A:${lastCol}`) — full column data.
// Short-TTL cached (see _rangeCache above) so several callers reading the
// same range within a few seconds of each other share one API call.
export async function fetchRange(sheetUrlOrId, range) {
  const spreadsheetId = extractSpreadsheetId(sheetUrlOrId);
  const key = `${spreadsheetId}::${range}`;
  const cached = _rangeCache.get(key);
  if (cached && Date.now() - cached.at < RANGE_CACHE_TTL_MS) return cached.data;
  const pending = _rangeInflight.get(key);
  if (pending) return pending;

  const gen = _rangeGen.get(spreadsheetId) || 0;
  const p = (async () => {
    const sheets = getSheetsRW();
    const res = await withRetry(() => sheets.spreadsheets.values.get(
      { spreadsheetId, range }, { timeout: REQUEST_TIMEOUT_MS }
    ), 'fetchRange');
    const data = res.data.values || [];
    if ((_rangeGen.get(spreadsheetId) || 0) === gen) {
      _rangeCache.delete(key);
      _rangeCache.set(key, { at: Date.now(), data });
      while (_rangeCache.size > RANGE_CACHE_MAX) {
        _rangeCache.delete(_rangeCache.keys().next().value);
      }
    }
    return data;
  })();
  _rangeInflight.set(key, p);
  // Only clear our own entry — a write may already have replaced it.
  p.finally(() => { if (_rangeInflight.get(key) === p) _rangeInflight.delete(key); }).catch(() => {});
  return p;
}

// Single-cell write (used for Actual timestamp / delay reason / extra fields / doer name).
async function writeCell(sheetUrlOrId, tabName, colLetter, rowNumber, value) {
  if (!colLetter || !rowNumber) return;
  const sheets = getSheetsRW();
  const spreadsheetId = extractSpreadsheetId(sheetUrlOrId);
  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${tabName}!${colLetter.toUpperCase()}${rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[value]] },
  }, { timeout: REQUEST_TIMEOUT_MS }), 'writeCell');
  invalidateRangeCache(spreadsheetId);
}

// One cell addressed by 0-based column index — for callers (Live Tracking)
// that know a column by its position in the header row, not by its letter.
export async function writeCellAt(sheetUrlOrId, tabName, colIdx, rowNumber, value) {
  if (colIdx == null || colIdx < 0) return;
  await writeCell(sheetUrlOrId, tabName, idxToCol(colIdx), rowNumber, value);
}

// Several cells in one Sheets API round trip, instead of one writeCell() per
// cell. An intake form with a dozen-plus fields used to fire that many
// sequential values.update calls to write ONE row — each its own network
// round trip (and its own withRetry backoff under quota pressure), so a
// slow moment easily stacked into the minute-plus wait that ended in
// isSheetTimeout's "The operation was aborted." One batchUpdate is one round
// trip regardless of how many cells it carries.
export async function writeCells(sheetUrlOrId, tabName, writes) {
  if (!writes.length) return;
  const sheets = getSheetsRW();
  const spreadsheetId = extractSpreadsheetId(sheetUrlOrId);
  await withRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: 'USER_ENTERED',
      data: writes.map((w) => ({
        range: `${tabName}!${w.colLetter.toUpperCase()}${w.rowNumber}`,
        values: [[w.value]],
      })),
    },
    // A write waits for the sheet's formulas to settle, which on a big sheet
    // outlasts a read's 20 s — given longer, and not repeated on a timeout
    // (the first one usually landed; submitIntakeRow reads its row back).
  }, { timeout: WRITE_TIMEOUT_MS }), 'writeCells', { timeoutRetries: 0 });
  invalidateRangeCache(spreadsheetId);
}

// Parse plan-column values that look like dates: DD-MM-YYYY, DD/MM/YYYY,
// YYYY-MM-DD, with an optional trailing time. Returns YYYY-MM-DD or null.
function parsePlanDate(val) {
  if (!val) return null;
  const v = String(val).trim();
  let m = v.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) {
    const [, d, mo, y] = m;
    const dt = new Date(`${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T00:00:00Z`);
    return isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
  }
  m = v.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (m) {
    const [, y, mo, d] = m;
    const dt = new Date(`${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T00:00:00Z`);
    return isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
  }
  return null;
}

export function fullTimestampIST() {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(ist.getUTCDate())}/${pad(ist.getUTCMonth() + 1)}/${ist.getUTCFullYear()} ${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}`;
}

/* ── config-table queries (no JOINs — separate queries + JS-side joins) ── */

async function listFmsSheets() {
  await ensureSchema();
  const [rows] = await pool.query('SELECT * FROM fms_sheets ORDER BY created_at DESC');
  return rows;
}

export async function getFmsSheet(id) {
  await ensureSchema();
  const [rows] = await pool.query('SELECT * FROM fms_sheets WHERE id = ?', [id]);
  return rows[0] || null;
}

/* getFullSteps() below is called once per configured FMS sheet by
 * getMyFmsPendingRows() (the Dashboard FMS widget, on every 60s auto-refresh,
 * for every concurrently signed-in user) and by getFmsSheetsWithStats,
 * getPendingAcrossSteps, getFmsMisRows, getFmsPendingGroupedByDoer and
 * getFmsMisDetailRows. Each call re-read the FULL fms_step_doers,
 * fms_step_assigners, fms_extra_rows and users tables from scratch — tables
 * that only change when an admin edits an FMS's config, not per task. A short
 * shared cache (same TTL-Map pattern as the NextAuth auth-state cache in
 * app/api/auth/[...nextauth]/route.js) means only the first caller in any
 * 30s window pays for the read; every other sheet/user/refresh within that
 * window reuses it. Bounded staleness: an admin's step-config edit can take
 * up to 30s to show up elsewhere, same tradeoff already accepted for
 * roles/access there.
 */
const FMS_TABLE_CACHE_TTL_MS = 30000;
const g = globalThis;
if (!g.__fmsTableCache) g.__fmsTableCache = new Map(); // key -> { rows, at }

async function cachedFullTable(key, fetcher) {
  const hit = g.__fmsTableCache.get(key);
  if (hit && Date.now() - hit.at < FMS_TABLE_CACHE_TTL_MS) return hit.rows;
  const rows = await fetcher();
  g.__fmsTableCache.set(key, { rows, at: Date.now() });
  return rows;
}

async function usersIdName() {
  return cachedFullTable('users:id_name', async () => {
    const [rows] = await pool.query('SELECT id, name FROM users');
    return rows;
  });
}

// Every user whose department is CRM ("crm" / "Client Relationship
// Manager"), for the Design flow's CRM Approval steps.
async function crmUsers() {
  return cachedFullTable('users:crm_branch', async () => {
    const [rows] = await pool.query('SELECT id, name, department, branch FROM users');
    return rows.filter((u) => /\bcrm\b|client\s*relationship/i.test(String(u.department || '')));
  });
}

// Who approves the Factory O2D "Accounts Approval" step before Dispatch,
// per branch (25-11-2026: Hyderabad → Rajendar; Bangalore left blank for
// now, so its rows wait for an admin). Names are spellings to try against
// the user accounts (lib/fmsDoerRoutes.js matchUser).
const ACCOUNTANTS = { Hyderabad: ['RAJENDAR', 'RAJENDER', 'RAJINDER'], Bangalore: [] };
async function accountsRoute() {
  return cachedFullTable('users:accounts_route', async () => {
    const [rows] = await pool.query('SELECT id, name, active FROM users');
    const users = rows.filter((u) => String(u.active ?? '1') !== '0' && String(u.active) !== 'false');
    const out = {};
    for (const [b, names] of Object.entries(ACCOUNTANTS)) {
      const u = names.map((n) => matchUser(n, users)).find(Boolean);
      if (names.length && !u) console.error(`[accounts approval] no user account for ${names[0]} (${b})`);
      out[b] = u ? [{ user_id: u.id, name: u.name }] : [];
    }
    return out;
  });
}
const isAccountsApprovalStep = (s) => /accounts?\s*approval/i.test(String(s?.step_name || ''));

// The CRMs of each branch, for routing CRM Approval rows by order code
// (03-11-2026: "B code → Bangalore ki CRM, H code → Hyd ki CRM"). A CRM with
// no branch on their profile only stands in for a branch that has none.
const userBranch = (b) => (/hyd/i.test(String(b || '')) ? 'Hyderabad' : /bang|blr|beng/i.test(String(b || '')) ? 'Bangalore' : '');
function crmByBranch(crm) {
  const pick = (u) => ({ user_id: u.id, name: u.name });
  const loose = crm.filter((u) => !userBranch(u.branch)).map(pick);
  const out = {};
  for (const b of ['Hyderabad', 'Bangalore']) {
    const own = crm.filter((u) => userBranch(u.branch) === b).map(pick);
    out[b] = own.length ? own : loose;
  }
  return out;
}

// Who may do one row of a step, when that depends on the row: a CRM
// Approval row → the CRMs of its order's branch. null = the step's doers.
function rowCrmDoers(step, row, orderIdx) {
  if (!step.crmRoute) return null;
  const b = rowBranch(row, { orderIdx });
  return b ? step.crmRoute[b] : [...step.crmRoute.Hyderabad, ...step.crmRoute.Bangalore];
}

async function allUsersNameById() {
  const users = await usersIdName();
  const nameById = {};
  users.forEach((u) => { nameById[u.id] = u.name; });
  return nameById;
}

// step_id -> [{ user_id, name }] for one of the two step↔user link tables:
// fms_step_doers (who may do the step) or fms_step_assigners (who picks the
// doer at run time — see isAssignedStep).
const STEP_USER_TABLES = { doers: 'fms_step_doers', assigners: 'fms_step_assigners' };
async function stepUsersMap(kind, stepIds, nameById) {
  if (!stepIds.length) return {};
  // No WHERE ... IN — the Sheets SQL engine can't parse it; filter in JS.
  const wanted = new Set(stepIds.map(String));
  const allRows = await cachedFullTable(STEP_USER_TABLES[kind], async () => {
    const [rows] = await pool.query(`SELECT step_id, user_id FROM ${STEP_USER_TABLES[kind]}`);
    return rows;
  });
  const rows = allRows.filter((r) => wanted.has(String(r.step_id)));
  if (!rows.length) return {};
  const map = {};
  rows.forEach((r) => {
    if (!map[r.step_id]) map[r.step_id] = [];
    map[r.step_id].push({ user_id: r.user_id, name: nameById[r.user_id] || r.user_id });
  });
  return map;
}

async function stepExtraRowsMap(stepIds) {
  if (!stepIds.length) return {};
  const wanted = new Set(stepIds.map(String));
  const allRows = await cachedFullTable('fms_extra_rows', async () => {
    const [rows] = await pool.query('SELECT * FROM fms_extra_rows');
    return rows;
  });
  const rows = allRows.filter((r) => wanted.has(String(r.step_id)));
  const map = {};
  rows.forEach((r) => {
    if (!map[r.step_id]) map[r.step_id] = [];
    map[r.step_id].push(r);
  });
  // Fields come back in id order, and ids end in their position ("…_ER12")
  // — as text, so a step with more than ten fields showed ER10 before ER2
  // (02-12-2026: the 25-field site survey came out shuffled). Order by the
  // number instead; ids without one keep their place.
  const pos = (r) => { const m = String(r.id || '').match(/_ER?(\d+)(?:_v\d+)?$/); return m ? Number(m[1]) : null; };
  for (const list of Object.values(map)) {
    if (list.every((r) => pos(r) !== null)) list.sort((a, b) => pos(a) - pos(b));
  }
  return map;
}

// Raw steps for one FMS (no doers/extraRows attached).
async function rawSteps(fmsId) {
  await ensureSchema();
  const [rows] = await pool.query('SELECT * FROM fms_sheet_steps WHERE fms_id = ? ORDER BY step_order ASC', [fmsId]);
  return rows;
}

// Design FMS: whoever a step's config names, the people who pick doers in
// the Design flow are these three (asked 2026-09-17). Matched on the first
// word of the user's name, so "Jibin K" and "jibin" both count. Only steps
// that already have assigners are affected — this narrows the list, it never
// switches a fixed-doer step into assigned mode. Admin/HOD can still assign
// (the assign route allows them regardless of the list).
const DESIGN_FMS_ASSIGNERS = ['jibin', 'umesh', 'vivek'];
const isDesignFms = (sheet) => /design/i.test(String(sheet?.fms_name || sheet?.sheet_name || ''));

async function designAssigners() {
  const users = await usersIdName();
  return (users || [])
    .filter((u) => DESIGN_FMS_ASSIGNERS.includes(String(u.name || '').trim().split(/\s+/)[0].toLowerCase()))
    .map((u) => ({ user_id: u.id, name: u.name }));
}

// Full step detail (doers + extraRows + show_cols_parsed), for admin edit / task views.
export async function getFullSteps(fmsId) {
  const steps = await rawSteps(fmsId);
  if (!steps.length) return [];
  const stepIds = steps.map((s) => s.id);
  const nameById = await allUsersNameById();
  const [doersMap, assignersMap, extraMap, sheet] = await Promise.all([
    stepUsersMap('doers', stepIds, nameById), stepUsersMap('assigners', stepIds, nameById), stepExtraRowsMap(stepIds),
    getFmsSheet(fmsId),
  ]);
  const forced = isDesignFms(sheet) ? await designAssigners() : null;
  // Design flow "CRM Approval" steps: every CRM is a doer, and each sees
  // only their own branch's orders (H → Hyderabad, B → Bangalore) through
  // the usual branch cut in getMyFmsPendingRows.
  const crmAll = isDesignFms(sheet) ? await crmUsers() : [];
  const crm = crmAll.map((u) => ({ user_id: u.id, name: u.name }));
  const crmRoute = crm.length ? crmByBranch(crmAll) : null;
  const accRoute = steps.some(isAccountsApprovalStep) ? await accountsRoute() : null;
  const acc = accRoute ? [...accRoute.Hyderabad, ...accRoute.Bangalore] : [];
  const users = await usersIdName();
  const merge = (own, more) => [...own, ...more.filter((d) => !own.some((o) => String(o.user_id) === String(d.user_id)))];
  return steps.map((s) => {
    // Department-wise doers (lib/fmsDoerRoutes.js): the mapped HODs join
    // the step's doers, and each row is routed to one of them.
    const route = doerRouteFor(sheet, s.step_name);
    const doerRoute = route ? resolveRoute(route, users) : null;
    let doers = doersMap[s.id] || [];
    if (doerRoute) doers = merge(doers, doerRoute.doers);
    const isCrmStep = crm.length > 0 && /crm\s*approval/i.test(String(s.step_name || ''));
    if (isCrmStep) doers = merge(doers, crm);
    const isAccStep = !!accRoute && isAccountsApprovalStep(s);
    if (isAccStep) doers = merge(doers, acc);
    return {
      ...s,
      doers, doerRoute,
      // Each row of a CRM step belongs to the CRMs of its order's branch,
      // and of an Accounts Approval step to that branch's accountants.
      crmRoute: isCrmStep ? crmRoute : isAccStep ? accRoute : null,
      assigners: (forced?.length && (assignersMap[s.id] || []).length) ? forced : (assignersMap[s.id] || []),
      extraRows: extraMap[s.id] || [],
      show_cols_parsed: (() => { try { return JSON.parse(s.show_cols || '[]'); } catch { return []; } })(),
    };
  });
}

function nextStepId(i) { return 'STP' + Date.now() + '_' + i; }
function nextExtraId(stepId, i) { return stepId + '_ER' + i; }

// Create a sheet + its steps + doers + extraRows in one call.
export async function createFmsSheet({ fmsName, sheetName, sheetId, headerRow, createdBy, steps, processCoordinatorId }) {
  await ensureSchema();
  const id = 'FMS' + Date.now();
  await pool.query(
    'INSERT INTO fms_sheets (id, fms_name, sheet_name, sheet_id, header_row, created_by, created_at, process_coordinator_id) VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)',
    [id, fmsName || sheetName || '', sheetName || '', sheetId || '', headerRow || 1, createdBy || null, processCoordinatorId || null]
  );
  await writeSteps(id, steps || []);
  return id;
}

export async function updateFmsSheet(id, { fmsName, sheetName, sheetId, headerRow, steps, processCoordinatorId }) {
  await ensureSchema();
  await pool.query(
    'UPDATE fms_sheets SET fms_name = ?, sheet_name = ?, sheet_id = ?, header_row = ?, process_coordinator_id = ? WHERE id = ?',
    [fmsName || sheetName || '', sheetName || '', sheetId || '', headerRow || 1, processCoordinatorId || null, id]
  );
  // Replace all steps (delete + recreate is far simpler than diffing given the sheets-DB engine has no JOIN/CASCADE).
  // A step keeps its id when one of the same name existed — settings keyed by
  // step id (Step Alerts, lib/delayAlerts.js) used to vanish on every save.
  const oldSteps = await rawSteps(id);
  const keepIds = matchStepIds(oldSteps, steps || []);
  for (const s of oldSteps) {
    await pool.query('DELETE FROM fms_step_doers WHERE step_id = ?', [s.id]);
    await pool.query('DELETE FROM fms_step_assigners WHERE step_id = ?', [s.id]);
    await pool.query('DELETE FROM fms_extra_rows WHERE step_id = ?', [s.id]);
    await pool.query('DELETE FROM fms_sheet_steps WHERE id = ?', [s.id]);
  }
  await writeSteps(id, steps || [], keepIds);
}

// New step i → the id of the old step with the same (trimmed, case-folded)
// name, each old id used at most once; null where the step is new.
function matchStepIds(oldSteps, steps) {
  const pool = oldSteps.map((o) => ({ id: o.id, key: String(o.step_name || '').trim().toLowerCase() }));
  return steps.map((s) => {
    const key = String(s.stepName || '').trim().toLowerCase();
    const i = pool.findIndex((o) => o.key === key);
    return i >= 0 ? pool.splice(i, 1)[0].id : null;
  });
}

async function writeSteps(fmsId, steps, keepIds = []) {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const stepId = keepIds[i] || nextStepId(i);
    await pool.query(
      `INSERT INTO fms_sheet_steps
        (id, fms_id, step_order, step_name, plan_col, actual_col, extra_input, extra_col, show_cols, delay_reason_col, doer_name_col, open_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        stepId, fmsId, i + 1, s.stepName || `Step ${i + 1}`,
        s.planCol || '', s.actualCol || '', s.extraInput || 'no', s.extraCol || '',
        JSON.stringify(s.showCols || []), s.delayReasonCol || '', s.doerNameCol || '', s.openUrl || '',
      ]
    );
    for (const uid of s.doers || []) {
      await pool.query('INSERT INTO fms_step_doers (step_id, user_id) VALUES (?, ?)', [stepId, String(uid)]);
    }
    for (const uid of s.assigners || []) {
      await pool.query('INSERT INTO fms_step_assigners (step_id, user_id) VALUES (?, ?)', [stepId, String(uid)]);
    }
    const extraRows = (s.extraInput === 'yes' && s.extraRows?.length) ? s.extraRows : [];
    for (let ri = 0; ri < extraRows.length; ri++) {
      const r = extraRows[ri];
      if (!r.col_letter && !r.colLetter) continue;
      await pool.query(
        'INSERT INTO fms_extra_rows (id, step_id, row_label, col_letter, field_type, dropdown_options, required, depends_on, depends_value, alert_on, alert_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          nextExtraId(stepId, ri), stepId, r.label || r.row_label || r.col_letter || r.colLetter || '',
          r.col_letter || r.colLetter || '', r.field_type || 'text', r.dropdown_options || '',
          (r.required === false || r.required === 0 || r.required === '0') ? 0 : 1,
          colKey(r.depends_on), r.depends_value || '',
          String(r.alert_on || '').trim(), String(r.alert_to || '').trim(),
        ]
      );
    }
  }
}

export async function deleteFmsSheet(id) {
  await ensureSchema();
  const steps = await rawSteps(id);
  for (const s of steps) {
    await pool.query('DELETE FROM fms_step_doers WHERE step_id = ?', [s.id]);
    await pool.query('DELETE FROM fms_step_assigners WHERE step_id = ?', [s.id]);
    await pool.query('DELETE FROM fms_extra_rows WHERE step_id = ?', [s.id]);
  }
  await pool.query('DELETE FROM fms_sheet_steps WHERE fms_id = ?', [id]);
  await pool.query('DELETE FROM fms_intake_fields WHERE fms_id = ?', [id]);
  await pool.query('DELETE FROM fms_sheets WHERE id = ?', [id]);
}

/* ── intake form config (the "starting form" that creates a new row) ──── */

function nextIntakeFieldId(fmsId, i) { return fmsId + '_IF' + i; }

export async function getIntakeFields(fmsId) {
  await ensureSchema();
  const [rows] = await pool.query('SELECT * FROM fms_intake_fields WHERE fms_id = ? ORDER BY sort_order ASC', [fmsId]);
  return rows;
}

// Replace all intake fields for one FMS (delete + recreate, same convention as writeSteps).
export async function saveIntakeFields(fmsId, fields) {
  await ensureSchema();
  await pool.query('DELETE FROM fms_intake_fields WHERE fms_id = ?', [fmsId]);
  const rows = (fields || []).filter((f) => f.col_letter || f.colLetter);
  for (let i = 0; i < rows.length; i++) {
    const f = rows[i];
    await pool.query(
      'INSERT INTO fms_intake_fields (id, fms_id, field_label, col_letter, field_type, dropdown_options, required, sort_order, auto_fill, auto_fill_value, depends_on, depends_value, unique_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        nextIntakeFieldId(fmsId, i), fmsId,
        f.field_label || f.label || f.col_letter || f.colLetter || '',
        f.col_letter || f.colLetter || '', f.field_type || 'text', f.dropdown_options || '',
        (f.required === false || f.required === 0 || f.required === '0') ? 0 : 1,
        i,
        f.auto_fill || '', f.auto_fill_value || '',
        colKey(f.depends_on), f.depends_value || '',
        // An auto-filled field is written by the server, not typed — "no
        // duplicates" on a timestamp would reject every second submission.
        // Same for a computed Tentative Date.
        (!f.auto_fill && !isDateOffsetField(f) && (f.unique_value === 1 || f.unique_value === true || f.unique_value === '1')) ? 1 : 0,
      ]

    );
  }
}

// The intake form can target a different sheet/tab/header-row than the FMS's
// own tracking sheet (e.g. a separate "New Leads" tab or spreadsheet) — set
// via the Intake Form config modal. Falls back to the FMS's own sheet when
// no override is configured, so existing FMS's keep working unchanged.
export async function saveIntakeSheetConfig(fmsId, { sheetId, sheetName, headerRow, formName }) {
  await ensureSchema();
  await pool.query(
    'UPDATE fms_sheets SET intake_sheet_id = ?, intake_sheet_name = ?, intake_header_row = ?, intake_form_name = ? WHERE id = ?',
    [sheetId || '', sheetName || '', headerRow || null, formName || '', fmsId]
  );
}

export function effectiveIntakeSheet(sheet) {
  return {
    sheet_id: sheet.intake_sheet_id || sheet.sheet_id,
    sheet_name: sheet.intake_sheet_name || sheet.sheet_name,
    header_row: sheet.intake_header_row || sheet.header_row || 1,
  };
}

// A value the order's Order Capture form recorded ("Stone Type", "Number of
// Pieces"…), read from whichever FMS's intake (or main) tab carries both an
// order-number column and a column matching `headerRe`. '' when no such sheet
// has it. Lets later stages start from what the order already says instead
// of asking again (23-10-2026 review).
export async function lookupOrderValue(orderNo, headerRe) {
  const key = String(orderNo || '').trim().toLowerCase();
  if (!key) return '';
  const seen = new Set();
  for (const s of await listFmsSheets()) {
    for (const t of [effectiveIntakeSheet(s), s]) {
      const tag = `${t.sheet_id}::${t.sheet_name}`;
      if (!t.sheet_id || seen.has(tag)) continue;
      seen.add(tag);
      let rows;
      try { rows = await fetchRange(t.sheet_id, `${t.sheet_name}!A:AZ`); } catch { continue; }
      const h = (parseInt(t.header_row) || 1) - 1;
      const headers = rows[h] || [];
      const oi = headers.findIndex((x) => /order\s*(no|num|number)\b|^order\s*no\.?$/i.test(String(x || '').trim()));
      const vi = headers.findIndex((x) => headerRe.test(String(x || '')));
      if (oi < 0 || vi < 0) continue;
      const hit = rows.slice(h + 1).reverse().find((r) => String(r[oi] || '').trim().toLowerCase() === key && String(r[vi] || '').trim());
      if (hit) return String(hit[vi]).trim();
    }
  }
  return '';
}

export const lookupOrderStoneType = (orderNo) => lookupOrderValue(orderNo, /stone\s*type/i);
export const lookupOrderPieces = async (orderNo) =>
  parseInt(await lookupOrderValue(orderNo, /\b(no\.?|number|num|nos\.?)\s*(of)?\s*(pieces?|pcs)\b|^\s*(pieces?|pcs)\s*$/i), 10) || 0;

// Unique values from one column of a live sheet, matched against `users` by
// case-insensitive exact name — powers "Load Doers" in the step config.
export async function sheetColumnValues(sheetUrlOrId, tabName, colLetter, headerRow) {
  const colIdx = colToIdx(colLetter);
  if (colIdx < 0) throw new Error('Invalid column letter');
  const values = await fetchRange(sheetUrlOrId, `${tabName}!${colLetter}:${colLetter}`);
  const headerIdx = (parseInt(headerRow) || 1) - 1;
  const uniqueNames = [...new Set(values.slice(headerIdx + 1).map((r) => (r[0] || '').trim()).filter(Boolean))];

  await ensureSchema();
  const [allUsers] = await pool.query('SELECT id, name, email FROM users');
  const matched = [], unmatched = [];
  for (const sheetName of uniqueNames) {
    const user = allUsers.find((u) => (u.name || '').trim().toLowerCase() === sheetName.toLowerCase());
    if (user) matched.push({ sheet_name: sheetName, user_id: user.id, user_name: user.name, email: user.email });
    else unmatched.push(sheetName);
  }
  return { total_unique: uniqueNames.length, matched, unmatched, all_unique: uniqueNames };
}

/* ── task-side: live pending rows + Done write-back ─────────────────── */

// FMS sheets visible to a user: admin sees all; everyone else sees sheets
// where they're a doer on at least one step, PLUS (when canSubmitIntake is
// true) any sheet that has an intake ("open form") configured — so someone
// who isn't a doer on any step, but is allowed to submit new entries, can
// still find that FMS on the page and open its form. canSubmitIntake defaults
// to false so existing callers (e.g. the Dashboard/All-Tasks pending list,
// which only cares about step work) keep the doer-only behavior.
async function getFmsSheetsForUser(userId, isAdmin, canSubmitIntake = false) {
  const all = await listFmsSheets();
  if (isAdmin) return all;
  if (!all.length) return [];
  // No JOIN support — resolve step_id -> fms_id as two queries + in-memory filter.
  // A flow is "mine" if I do a step in it OR I pick the doer for one.
  const [myDoerRows] = await pool.query('SELECT step_id FROM fms_step_doers WHERE user_id = ?', [String(userId)]);
  const [myAssignerRows] = await pool.query('SELECT step_id FROM fms_step_assigners WHERE user_id = ?', [String(userId)]);
  const myStepIds = new Set([...myDoerRows, ...myAssignerRows].map((r) => r.step_id));
  const [allSteps] = await pool.query('SELECT id, fms_id FROM fms_sheet_steps');
  const myFmsIds = new Set(allSteps.filter((s) => myStepIds.has(s.id)).map((s) => s.fms_id));
  // The Design flow's assigners come from DESIGN_FMS_ASSIGNERS, not the
  // tables above — without this, one of them who isn't also a listed
  // doer/assigner never gets the flow, so their Assign tasks never show.
  // Same for the CRMs, who approve in the Design flow (see crmUsers).
  if ((await designAssigners()).some((a) => String(a.user_id) === String(userId))
    || (await crmUsers()).some((u) => String(u.id) === String(userId))) {
    all.filter(isDesignFms).forEach((f) => myFmsIds.add(f.id));
  }

  let intakeFmsIds = new Set();
  if (canSubmitIntake) {
    // No DISTINCT in the Sheets SQL engine — the Set dedupes anyway.
    const [intakeRows] = await pool.query('SELECT fms_id FROM fms_intake_fields');
    intakeFmsIds = new Set(intakeRows.map((r) => r.fms_id));
  }

  if (!myFmsIds.size && !intakeFmsIds.size) return [];
  return all.filter((f) => myFmsIds.has(f.id) || intakeFmsIds.has(f.id));
}

// FMS list + stats for the FMS page: total steps, total entries, total
// pending (across every step), and the resolved Process Coordinator name.
// One range fetch per sheet — reused for both counts, same "fetch once"
// approach as computePendingRows's other callers.
export async function getFmsSheetsWithStats(userId, isAdmin, canSubmitIntake = false) {
  const sheets = await getFmsSheetsForUser(userId, isAdmin, canSubmitIntake);
  if (!sheets.length) return [];
  await ensureSchema();
  const [users] = await pool.query('SELECT id, name FROM users');
  const nameById = {};
  users.forEach((u) => { nameById[u.id] = u.name; });

  return Promise.all(sheets.map(async (sheet) => {
    const steps = await getFullSteps(sheet.id);
    let totalEntries = 0, totalPending = 0;
    try {
      const allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastColForSteps(steps)}`);
      const headerIdx = (sheet.header_row || 1) - 1;
      totalEntries = allRows.slice(headerIdx + 1).filter((r) => (r[0] || '').toString().trim()).length;
      totalPending = steps.reduce((sum, step) => sum + computePendingRows(allRows, sheet, step, '', true).rows.length, 0);
    } catch { /* sheet unreachable — show zeros rather than fail the whole list */ }
    return {
      ...sheet,
      totalSteps: steps.length,
      totalEntries,
      totalPending,
      coordinatorName: nameById[sheet.process_coordinator_id] || '',
    };
  }));
}

// "Assigned" mode: the doer isn't fixed in config but picked per row, by one
// of the step's assigners, once the previous step is done. The step's doers
// list is then the pool to pick from, and the Doer Name column is where the
// pick lands — so the mode only works with that column configured.
export function isAssignedStep(step) {
  return !!(step?.assigners?.length && step?.doer_name_col);
}

// Config-time guard for the editor: assigners without a Doer Name column
// would silently behave like a normal fixed-doer step.
export function validateStepsConfig(steps) {
  for (let i = 0; i < (steps || []).length; i++) {
    const s = steps[i];
    if ((s.assigners || []).length && !(s.doerNameCol || '').trim()) {
      return `Step ${i + 1} (${s.stepName || 'unnamed'}): a Doer Name column is required when someone is set to choose the doer.`;
    }
    if ((s.assigners || []).length && !(s.doers || []).length) {
      return `Step ${i + 1} (${s.stepName || 'unnamed'}): add at least one Step Doer — that list is what the doer gets picked from.`;
    }
    // Passed straight to window.open() (lib/fmsOpenUrl.js / useTaskCompletion.js)
    // — a non-http(s) scheme (e.g. `javascript:...`) must never be stored here.
    if ((s.openUrl || '').trim() && !isHttpUrl(s.openUrl)) {
      return `Step ${i + 1} (${s.stepName || 'unnamed'}): Open Page URL must start with http:// or https://.`;
    }
  }
  return '';
}

// "@dept:sales" dropdowns → the active users whose department names it,
// Bangalore first then Hyderabad, by name (17-11-2026: Enquiry "Sales Person
// Name" picks from the sales team, who are on no step as doers). A new
// sales person joins the list by having the department, nothing else.
const DEPT_TOKEN = /^@dept:\s*(.+)$/i;
async function activeUsers() {
  return cachedFullTable('users:active_dept', async () => {
    const [rows] = await pool.query('SELECT id, name, department, branch, active FROM users');
    return rows.filter((u) => String(u.active ?? '1') !== '0' && String(u.active) !== 'false');
  });
}
// "HE-012" / "BE-004" (Enquiry Lead ID), else an order "H1824" / "B1016".
function rowBranchOf(leadId, orderNo) {
  for (const v of [leadId, orderNo]) {
    const s = String(v ?? '').trim().toUpperCase();
    if (/^H/.test(s)) return 'Hyderabad';
    if (/^B/.test(s)) return 'Bangalore';
  }
  return '';
}

function expandDeptOptions(extraRows, users) {
  return (extraRows || []).map((r) => {
    const m = String(r.dropdown_options || '').trim().match(DEPT_TOKEN);
    if (!m) return r;
    // "@dept:crm|Hyderabad" → that department's people of one branch only.
    const [dept, branch] = m[1].split('|').map((x) => x.trim());
    // "@dept:sales+crm" — any of several departments (08-12-2026: an enquiry
    // can be given to a CRM too).
    const wants = dept.split('+').map((x) => x.trim().toLowerCase()).filter(Boolean);
    // "crm" also means the "Client Relationship Manager" department, which
    // is how the CRMs are actually entered (27-11-2026).
    const inDept = (d) => wants.some((want) => (want === 'crm' ? /\bcrm\b|client\s*relationship/i.test(d) : d.toLowerCase().includes(want)));
    const team = users
      .filter((u) => inDept(String(u.department || '')) && String(u.name || '').trim())
      .filter((u) => !branch || userBranch(u.branch) === userBranch(branch))
      .sort((a, b) => String(a.branch || '').localeCompare(String(b.branch || '')) || String(a.name).localeCompare(String(b.name)));
    const names = [...new Set(team.map((u) => String(u.name).trim()))];
    // Each name's branch, so the form can offer a row only its own branch's
    // people (18-11-2026: HE- lead → Hyderabad sales, BE- → Bangalore).
    const option_branches = Object.fromEntries(team.map((u) => [String(u.name).trim(), userBranch(u.branch)]));
    return { ...r, field_type: 'dropdown', dropdown_options: names.join(','), option_branches };
  });
}

// Same "@dept:" dropdowns on the intake ("+ New Entry") form — CRM Hyd FMS
// NEW picks the order's CRM from the CRM team (25-11-2026), so the name in
// the sheet is exactly the one their tasks are matched by. Form only: the
// intake editor keeps the token.
export async function expandIntakeDeptOptions(fields) {
  if (!(fields || []).some((f) => DEPT_TOKEN.test(String(f.dropdown_options || '').trim()))) return fields;
  // A team with nobody in it yet becomes a typed box, not an empty
  // required dropdown that blocks the form.
  return expandDeptOptions(fields, await activeUsers()).map((f, i) =>
    (f !== fields[i] && !f.dropdown_options ? { ...f, field_type: 'text', dropdown_options: '' } : f));
}

// Steps for one FMS, each tagged with isMyStep (admin = always true) —
// "mine" if I can do it or I pick who does it.
export async function getStepsForTaskView(fmsId, userId, isAdmin) {
  const steps = await getFullSteps(fmsId);
  const needDept = steps.some((s) => (s.extraRows || []).some((r) => DEPT_TOKEN.test(String(r.dropdown_options || '').trim())));
  const users = needDept ? await activeUsers() : [];
  return steps.map((s) => {
    const isDoer = s.doers.some((d) => String(d.user_id) === String(userId));
    const isAssigner = s.assigners.some((a) => String(a.user_id) === String(userId));
    return {
      ...s,
      // "@doers:Step 2A" dropdowns become that step's current doer names
      // here, for the Mark-as-Done form only — the editor keeps the token.
      extraRows: expandDeptOptions(expandDoerOptions(s.extraRows, steps), users),
      assigned: isAssignedStep(s),
      isDoer, isAssigner,
      isMyStep: isAdmin || isDoer || isAssigner,
    };
  });
}

const blankClean = (v) => (v || '').toString().replace(/[\s​-‍﻿]+/g, '');

// Whether a sheet row has any real content besides its plan/actual columns
// and a Sheets checkbox default. A column-wide ARRAYFORMULA or a checkbox
// column applied all the way down a tab (same pattern as the old Tentative
// Date ARRAYFORMULA) can put a plan date — or a default FALSE — on rows
// nobody ever filled in. Without this check every one of those phantom rows
// past the real data counts and renders as a pending task with every other
// field blank.
//
// Column B (index 1) is the sheet's primary data field on every FMS layout —
// column A is usually an auto-filled serial/order number, so a row with data
// only in A (or only in a tracked Plan/Actual column) is a stray/template row,
// not a real pending task. Column B blank -> the row doesn't count, even if
// some other column happens to hold a value.
function rowHasRealData(row, excludeIdxs) {
  const COL_B = 1;
  if (!excludeIdxs.includes(COL_B)) {
    const v = blankClean(row[COL_B]);
    return !!v && !/^(TRUE|FALSE)$/i.test(v);
  }
  // Column B is itself one of the tracked columns for this step (rare) — fall
  // back to requiring any other column to carry data.
  const otherIdxs = row.map((_, i) => i).filter((i) => !excludeIdxs.includes(i));
  if (!otherIdxs.length) return true;
  return otherIdxs.some((i) => {
    const v = blankClean(row[i]);
    return v && !/^(TRUE|FALSE)$/i.test(v);
  });
}

// Columns a step's Additional Fields are conditioned on that are NOT fields
// of the form itself — "show only for Stone" pointing at the sheet's own
// Material column. The pending row carries their values (refValues) so the
// Mark-as-Done form can evaluate the condition.
function rowRefCols(step) {
  const own = new Set((step.extraRows || []).map((r) => colKey(r.col_letter)));
  return [...new Set((step.extraRows || []).map((r) => colKey(r.depends_on)).filter((c) => c && !own.has(c)))];
}

// Widest column any of the given steps reads/writes — used to size a single
// range fetch that covers every one of them (mirrors getFmsMisRows/
// getFmsPendingGroupedByDoer's existing "one fetch per sheet" pattern).
function lastColForSteps(steps) {
  const idxs = steps.flatMap((s) => [
    colToIdx(s.plan_col), colToIdx(s.actual_col),
    s.doer_name_col ? colToIdx(s.doer_name_col) : -1,
    ...(s.show_cols_parsed || []),
    ...rowRefCols(s).map(colToIdx),
    // A field's own column (Enquiry: the meeting status in BO) — reading up
    // to it also brings in the follow-up counters before it.
    ...(s.extraRows || []).map((r) => (r.col_letter ? colToIdx(r.col_letter) : -1)),
  ]).filter((x) => x >= 0);
  return idxs.length ? idxToCol(Math.max(...idxs)) : 'Z';
}

// Pure computation over already-fetched sheet data (Plan filled + Actual
// empty, doer-filtered for non-admins) — split out so callers that need
// every step of a sheet can fetch the range ONCE and reuse it, instead of
// one live Sheets call per step.
//
// `opts.isAssigner` — the caller picks doers for this step. Matters only for
// assigned-mode steps (isAssignedStep): there a blank Doer Name cell means
// "nobody has been given this yet", so the row is shown to the assigners as
// an "assign" task and to nobody else; once a name is in the cell only that
// person (and admins) see it.
function computePendingRows(allRows, sheet, step, userName, isAdmin, opts = {}) {
  const planIdx   = colToIdx(step.plan_col);
  const actualIdx = colToIdx(step.actual_col);
  const doerIdx   = step.doer_name_col ? colToIdx(step.doer_name_col) : -1;
  const assigned  = isAssignedStep(step) && doerIdx >= 0;
  let showCols = step.show_cols_parsed || [];
  const refCols = rowRefCols(step);

  const headerRowIdx = (sheet.header_row || 1) - 1;
  const headers = allRows[headerRowIdx] || [];
  const dataRows = allRows.slice(headerRowIdx + 1);
  const orderIdx = headers.findIndex((h) => /order\s*(no|number|#)/i.test(String(h || '')));
  const areaIdx = headers.findIndex((h) => /\barea\b/i.test(String(h || '')));
  const leadIdx = headers.findIndex((h) => /^\s*(lead|enquiry)\s*(id|no\.?|number)\s*$/i.test(String(h || '')));
  // "Follow up kitni baar hua" on the task itself (15-12-2026, Enquiry): a
  // step with a "<step name> | Follow-up count" column (writeStepDone raises
  // it) shows the count on its card and Mark Done form.
  const fuNorm = (x) => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const fuStep = fuNorm(step.step_name);
  const followUpIdx = headers.findIndex((h) => {
    const [left, right] = String(h || '').split('|').map(fuNorm);
    return right && left && fuStep.startsWith(left) && /follow-?\s*ups?\s*count/.test(right);
  });

  const myName = (userName || '').trim().toLowerCase();
  const applyDoerFilter = !isAdmin && doerIdx >= 0 && myName;

  const matchedRows = [];
  let totalPending = 0, assignedToMe = 0;
  dataRows.forEach((row, i) => {
    const planVal   = planIdx >= 0 ? (row[planIdx] || '').trim() : '';
    const actualVal = actualIdx >= 0 ? (row[actualIdx] || '').trim() : '';
    if (!blankClean(planVal) || blankClean(actualVal)) return;
    if (!rowHasRealData(row, [planIdx, actualIdx])) return;
    // Same branch cut as Live Tracking (lib/liveTrackingView.js): a Bangalore
    // user never sees a Hyderabad order's task, whatever step or doer it's on.
    // Cut before totalPending so a branch user's counts don't include work
    // that was never shown to them.
    if (!isAdmin && opts.branchScope && !rowInBranchScope(row, { orderIdx }, opts.branchScope)) return;
    totalPending++;

    // A CRM Approval row is for the CRMs of its order's branch only.
    const rowDoers = rowCrmDoers(step, row, orderIdx);
    if (rowDoers && !isAdmin && !rowDoers.some((d) => String(d.name || '').trim().toLowerCase() === myName)) return;
    // A routed step names the row's HOD while its Doer column is still blank.
    const rowDoer = (doerIdx >= 0 ? (row[doerIdx] || '').trim() : '')
      || routedDoer(step.doerRoute, headers, row)
      || (rowDoers ? rowDoers.map((d) => d.name).join(', ') : '');
    const isMine = rowDoers ? !!myName && rowDoers.some((d) => String(d.name || '').trim().toLowerCase() === myName)
      : rowDoer.toLowerCase() === myName;
    if (isMine) assignedToMe++;
    // The Doer Name column is written when a step is marked done (see
    // writeStepDone), so on a pending row it is usually still BLANK — a
    // blank means "nobody has claimed this yet", not "not yours". Only a
    // row that names someone else is hidden; hiding blank rows too made
    // every pending task of a multi-doer step (Design O2D) vanish for every
    // non-admin doer.
    const needsAssign = assigned && !rowDoer;
    if (assigned) {
      if (!isAdmin && (needsAssign ? !opts.isAssigner : !isMine)) return;
    } else if (applyDoerFilter && rowDoer && !isMine) return;

    const rowData = {};
    let colsToShow = showCols.length ? showCols : headers.map((_, hi) => hi);
    if (planIdx >= 0 && !colsToShow.includes(planIdx)) colsToShow = [planIdx, ...colsToShow];
    // First, so it is in view at the top of the card and the form.
    if (followUpIdx >= 0) rowData['Follow-ups done'] = String(parseInt(row[followUpIdx], 10) || 0);
    colsToShow.forEach((ci) => { rowData[headers[ci] || `COL ${idxToCol(ci)}`] = row[ci] || ''; });

    matchedRows.push({
      sheetRowNumber: headerRowIdx + 1 + i + 1,
      planValue: planVal, actualValue: actualVal,
      rowDoerName: rowDoer, isMine, assigned, needsAssign, data: rowData,
      rowDoerIds: rowDoers ? rowDoers.map((d) => String(d.user_id)) : null,
      // Read off ALL headers, not just the shown ones: a step's linked page
      // (see lib/fmsOpenUrl.js) needs the order number even when the admin
      // chose not to display that column on the task card.
      orderNo: orderIdx >= 0 ? String(row[orderIdx] || '').trim() : '',
      // A "Thickness per Piece" field lists the slabs blocked to this order's
      // area in the stock list, so the row's area travels with it too.
      area: areaIdx >= 0 ? String(row[areaIdx] || '').trim() : '',
      // __branch: the row's branch, for dropdowns that list people of one
      // branch only (Enquiry: an HE- lead's sales person is a Hyderabad one).
      refValues: {
        ...Object.fromEntries(refCols.map((c) => [c, String(row[colToIdx(c)] ?? '').trim()])),
        __branch: rowBranchOf(leadIdx >= 0 ? row[leadIdx] : '', orderIdx >= 0 ? row[orderIdx] : ''),
      },
    });
  });

  return {
    rows: matchedRows, headers, total: matchedRows.length, totalPending, assignedToMe,
    filtered: applyDoerFilter, doerColumn: step.doer_name_col || null, isAdmin,
  };
}

// Pending rows across every step of one FMS (FMS Tracker's "PC View" — a
// monitoring overview, not filtered to one doer/step). One range fetch for
// the whole sheet, reused across all its steps.
export async function getPendingAcrossSteps(fmsId) {
  const sheet = await getFmsSheet(fmsId);
  if (!sheet) return [];
  const steps = await getFullSteps(fmsId);
  if (!steps.length) return [];
  let allRows;
  try { allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastColForSteps(steps)}`); } catch { return []; }

  const items = [];
  for (const step of steps) {
    const result = computePendingRows(allRows, sheet, step, '', true);
    result.rows.forEach((row) => {
      items.push({
        stepId: step.id, stepName: step.step_name,
        rowNumber: row.sheetRowNumber,
        orderNo: row.orderNo || '',
        doer: row.rowDoerName || (row.assigned ? 'Unassigned' : step.doers.map((d) => d.name).join(', ')) || '—',
        // Assigned-mode rows carry what the PC view needs to (re)assign them.
        assigned: !!row.assigned, needsAssign: !!row.needsAssign,
        plannedDate: parsePlanDate(row.planValue) || '',
        planValue: row.planValue,
        data: row.data,
      });
    });
  }
  items.sort((a, b) => (a.plannedDate || '9999').localeCompare(b.plannedDate || '9999'));
  return items;
}

// Fields with `auto_fill` set need no manual input — the submit form doesn't
// render them at all, so their value always comes from here instead of the
// client's `values` map.
function resolveAutoFill(field, userName) {
  if (field.auto_fill === 'timestamp') return fullTimestampIST();
  if (field.auto_fill === 'user_name') return userName || '';
  if (field.auto_fill === 'fixed')     return field.auto_fill_value || '';
  return null;
}

// Serializes submitIntakeRow() calls per sheet+tab so two people submitting
// the intake form seconds apart in the SAME Node process never compute the
// same "next empty row" at once. Runs per PM2 instance (production runs 2 in
// cluster mode), so it's paired with a re-check-before-write below to also
// cover the cross-process case.
const _sheetLocks = new Map();
function withSheetLock(key, fn) {
  const run = (_sheetLocks.get(key) || Promise.resolve()).then(fn, fn);
  _sheetLocks.set(key, run.catch(() => {}));
  return run;
}

// Next row = one past the last row that already has data in any of the
// configured intake columns — checked directly instead of relying on
// Sheets' own table autodetection (which also treats pre-filled formula
// cells as "data" and would push the new entry far below where it belongs).
async function findNextIntakeRow(sheet, cellWrites, headerRow, lastCol) {
  const existingRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A${headerRow + 1}:${lastCol}`);
  let lastFilledOffset = -1;
  existingRows.forEach((row, i) => {
    if (cellWrites.some((c) => (row[c.idx] || '').toString().trim())) lastFilledOffset = i;
  });
  return headerRow + 1 + lastFilledOffset + 1;
}

// Validate required fields, then write each value directly into its own
// configured cell of the next available row — one writeCell per field,
// never a whole-row array. Sheets' own append+INSERT_ROWS also counts
// pre-filled formulas (dragged down in advance of new data, a common
// spreadsheet practice) as "existing data", and writing a full-width row
// array over/around them blanked those formulas out. Touching only the
// configured cells leaves everything else in that row — formulas included —
// exactly as it was.
// Order numbers are cleaned and checked here as well as in the form: the form
// can't be the only guard, since a stale tab or a direct POST would otherwise
// write "H 1774" into the sheet and quietly fork that job's history.
function normalizeOrderFields(fields, values) {
  const out = { ...values };
  for (const f of fields) {
    if (!isOrderField(f)) continue;
    const raw = String(out[f.id] ?? '').trim();
    if (!raw) continue;
    const clean = normalizeOrderNumber(raw);
    if (!isValidOrderNumber(clean)) {
      throw new Error(`Order number "${raw}" in "${f.field_label || f.col_letter}" is not valid. ${ORDER_HINT}`);
    }
    out[f.id] = clean;
  }
  return out;
}

/**
 * Has one of this form's no-duplicate fields already been entered?
 *
 * Reads the field's own column out of the intake sheet and compares by
 * lib/uniqueIntake's rules, so "+91 98765 43210" and "9876543210" are caught
 * as the one number they are. Returns the first clash found — field, the value
 * already sitting in the sheet, and which row it is on, because "already
 * captured on row 214" is what lets someone go and look.
 *
 * The sheet is the record, not our database: these rows are edited in Sheets
 * directly and imported from elsewhere, so anything we kept alongside would
 * drift out of agreement with what people actually see.
 */
export async function findIntakeDuplicate(sheet, fields, values, visible = null) {
  const headerRow = parseInt(sheet.header_row) || 1;
  const checks = fields
    .map((f, i) => ({ f, i }))
    .filter(({ f, i }) => (
      isUniqueField(f) && !f.auto_fill && f.field_type !== 'upload'
      && (!visible || visible[i])
      && colToIdx(f.col_letter) >= 0 && compareKey(values[f.id] ?? '')

    ));
  if (!checks.length) return null;

  for (const { f } of checks) {
    const col = f.col_letter.toUpperCase();
    const key = compareKey(values[f.id]);
    const rows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${col}${headerRow + 1}:${col}`);
    for (let r = 0; r < rows.length; r++) {
      const existing = (rows[r] || [])[0];
      if (compareKey(existing) === key) {
        const row = headerRow + 1 + r;
        return {
          field: f,
          label: f.field_label || f.col_letter,
          value: String(values[f.id] ?? '').trim(),
          existing: String(existing ?? '').trim(),
          row,
          sheetName: sheet.sheet_name,
          leadId: await rowLeadId(sheet, headerRow, row).catch(() => ''),
        };
      }
    }
  }
  return null;
}

// The message the form shows and the API returns. One wording, so a person
// reading it in the toast and an admin reading it in a log see the same thing.
// The existing row's Lead ID / Lead No / Enquiry No (Enquiry FMS keeps
// "HE-012" in column A) — what the team calls a lead by, so the duplicate
// error names it (17-11-2026). '' when the sheet has no such column.
async function rowLeadId(sheet, headerRow, row) {
  const [[headers = []], [cells = []]] = await Promise.all([
    fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${headerRow}:${headerRow}`),
    fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${row}:${row}`),
  ]);
  const i = headers.findIndex((h) => /^(lead|enquiry|inquiry)\s*(id|no\.?|number|#)$/i.test(String(h ?? '').trim()));
  return i >= 0 ? String(cells[i] ?? '').trim() : '';
}

export function duplicateMessage(dup) {
  if (dup.leadId) {
    return `${dup.label} "${dup.value}" is already entered — Lead ${dup.leadId} (row ${dup.row}). This entry has not been saved.`;
  }
  return `${dup.label} "${dup.value}" has already been entered — row ${dup.row} of "${dup.sheetName}". `
    + 'This entry has not been saved.';
}

function duplicateError(dup) {
  const err = new Error(duplicateMessage(dup));
  err.duplicate = dup;
  return err;
}

export async function submitIntakeRow(sheet, fields, rawValues, { userName } = {}) {

  const values = normalizeOrderFields(fields, rawValues);
  // Conditional fields — a field whose controlling field doesn't hold the
  // configured value was never shown on the form, so it's neither required
  // nor written (its cell is left blank). Recomputed here rather than
  // trusting the client's idea of which fields were on screen.
  const valueOf = (f) => {
    const auto = resolveAutoFill(f, userName);
    return auto !== null ? auto : (values[f.id] ?? '');
  };
  const visible = fieldVisibility(fields, valueOf);

  // Tentative Date fields — one left blank on the form is filled in from its
  // start date + days (lib/dateOffset). Goes through valueOf so the
  // auto-filled Timestamp can be the start date, and runs before the
  // required check so leaving it blank is always allowed. A date the person
  // did pick is kept as typed.
  for (const [i, f] of fields.entries()) {
    if (!visible[i] || !isDateOffsetField(f) || String(values[f.id] ?? '').trim()) continue;
    values[f.id] = computeDateOffset(f, fields, valueOf).iso || '';
  }

  // State left blank is taken from the City (lib/indianCities.js), as the
  // form does while typing.
  const cityF = fields.find((f) => isCityField(f) && !f.auto_fill);
  const stateF = fields.find((f) => isStateField(f) && !f.auto_fill);
  if (cityF && stateF && !String(values[stateF.id] ?? '').trim()) {
    const st = stateForCity(values[cityF.id]);
    if (st) values[stateF.id] = st;
  }

  const missing = fields.filter((f, i) => visible[i] && !f.auto_fill && !isDateOffsetField(f) && isRequiredField(f) && !String(values[f.id] ?? '').trim());
  if (missing.length) {
    throw new Error(`Required field${missing.length > 1 ? 's' : ''} missing: ${missing.map((f) => f.field_label || f.col_letter).join(', ')}`);
  }
  // Checked before the uploads below, not after: rejecting a duplicate should
  // not first push someone's photo into Drive and leave it orphaned there.
  // Checked again inside the write lock further down — this one is the cheap,
  // early "don't waste the work" pass, that one is the one that decides.
  const early = await findIntakeDuplicate(sheet, fields, values, visible);
  if (early) throw duplicateError(early);

  // Upload fields carry a data: URI from the client — swap it for a Drive link
  // before it reaches the sheet (a raw base64 blob can blow past Sheets'
  // 50,000-char cell cap). Intake photos are read straight from the sheet by
  // people who may not be signed into the app, so this uses the real
  // drive.google.com link (maybeUploadToDriveWithLink) rather than the
  // app-proxied one; it passes non-data-URI values through untouched, so this
  // is safe to call unconditionally.
  const resolvedValues = { ...values };
  // What was uploaded, with its Drive link — the new-entry WhatsApp message
  // sends these files themselves (lib/intakePdf.js sendIntakePdf).
  const uploads = [];
  for (const [i, f] of fields.entries()) {
    if (visible[i] && f.field_type === 'upload' && resolvedValues[f.id]) {
      const raw = String(resolvedValues[f.id]);
      const mime = (raw.match(/^data:([^;,]+)/) || [])[1] || '';
      resolvedValues[f.id] = await maybeUploadToDriveWithLink(resolvedValues[f.id], 'fms-intake-upload');
      assertUploaded(resolvedValues[f.id], f.field_label || f.col_letter);
      if (mime) uploads.push({ label: String(f.field_label || f.col_letter || 'File').trim(), url: resolvedValues[f.id], mime });
    }
  }

  const cellWrites = fields
    .map((f, i) => {
      const idx = colToIdx(f.col_letter);
      if (idx < 0) return null;
      const auto = resolveAutoFill(f, userName);
      const value = auto !== null ? auto : (resolvedValues[f.id] ?? '');
      return { idx, colLetter: f.col_letter.toUpperCase(), value: visible[i] ? asTypedText(value) : '' };
    })
    .filter(Boolean)
    // Two fields may write one column, each shown on its own condition
    // (Enquiry V: the filler's own name for Google / Referral, a picked
    // sales person for a Walk-in, 15-12-2026) — the hidden one's blank must
    // not wipe the shown one's value.
    .reduce((acc, c) => {
      const prev = acc.find((x) => x.colLetter === c.colLetter);
      if (!prev) acc.push(c);
      else if (!String(prev.value ?? '').trim() && String(c.value ?? '').trim()) prev.value = c.value;
      return acc;
    }, []);
  if (!cellWrites.length) return { targetRow: null, sheetName: sheet.sheet_name, cellsWritten: 0 };

  const headerRow = parseInt(sheet.header_row) || 1;
  const lastCol = idxToCol(Math.max(...cellWrites.map((c) => c.idx)));
  const lockKey = `${sheet.sheet_id}::${sheet.sheet_name}`;

  let result;
  await withSheetLock(lockKey, async () => {
    // The check that counts. Two people submitting the same number seconds
    // apart both clear the early pass above — this one runs with the write
    // lock held, so the second sees the first's row and is turned away.
    // fetchRange's cache can't hide that row: every write invalidates its
    // spreadsheet's entries, so the previous submission cleared it on its way
    // out (see invalidateRangeCache).
    const dup = await findIntakeDuplicate(sheet, fields, values, visible);
    if (dup) throw duplicateError(dup);

    let targetRow = await findNextIntakeRow(sheet, cellWrites, headerRow, lastCol);

    // Re-verify the row is still empty right before writing, stepping
    // forward if another submission (a different server process) just
    // claimed it — closes the race the lock above can't, since it re-reads
    // live sheet state instead of relying on in-memory ordering.
    for (let attempt = 0; attempt < 20; attempt++) {
      const check = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A${targetRow}:${lastCol}${targetRow}`);
      const row = check[0] || [];
      const occupied = cellWrites.some((c) => (row[c.idx] || '').toString().trim());
      if (!occupied) break;
      targetRow += 1;
    }
    // A formula-heavy sheet (Enquiry: 20k-row Master tab) can take longer to
    // answer than the timeout although the row is written (17-11-2026, Lead
    // BE-004). On a timeout the read-back below decides: written → saved;
    // still blank → the timeout error stands.
    let writeTimeout = null;
    try {
      await writeCells(sheet.sheet_id, sheet.sheet_name,
        cellWrites.map((c) => ({ colLetter: c.colLetter, rowNumber: targetRow, value: c.value })));
    } catch (e) {
      if (!isSheetTimeout(e)) throw e;
      writeTimeout = e;
      invalidateRangeCache(extractSpreadsheetId(sheet.sheet_id));
    }
    // Read the row straight back — a write can report success from the API
    // yet not actually persist (e.g. a Protected Range silently rejecting the
    // service account's edit), which looks identical to a real save from here
    // otherwise. This is the only way to tell the two apart.
    // A blocked write leaves the cell blank (the row was checked empty just
    // above), so blank-vs-filled is the test. Comparing the text exactly
    // flagged every timestamp: USER_ENTERED turns "05/10/2026 15:42:01" into a
    // date, and it reads back in the column's own display format.
    // A read right after a write waits for the sheet to recalculate — on the
    // Enquiry sheet that is up to a minute (17-11-2026). A write Google
    // accepted whose read-back times out is reported saved, unverified,
    // rather than failed: a retry would be refused as a duplicate anyway.
    let verify;
    try { verify = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A${targetRow}:${lastCol}${targetRow}`); }
    catch (e) {
      if (writeTimeout || !isSheetTimeout(e)) throw writeTimeout || e;
      result = { targetRow, sheetName: sheet.sheet_name, cellsWritten: cellWrites.length, verified: true, verifyTimedOut: true, uploads };
      return;
    }
    const verifyRow = verify[0] || [];
    const mismatches = cellWrites.filter((c) => (
      String(c.value ?? '').trim() && !String(verifyRow[c.idx] ?? '').trim()
    ));
    if (writeTimeout && mismatches.length) throw writeTimeout;
    result = {
      targetRow, sheetName: sheet.sheet_name, cellsWritten: cellWrites.length,
      verified: mismatches.length === 0,
      mismatchCols: mismatches.map((c) => c.colLetter),
      uploads,
    };
  });
  return result;
}

// Write Actual timestamp (+ delay reason + extra fields + doer name) back to the sheet.
// One sheet row as { header, by column letter } plus the order / area /
// material read off it by header name — what a checklist alert needs to say
// which job failed, and what "show only for Stone" conditions test against.
async function readRowContext(sheet, rowNumber) {
  const hr = sheet.header_row || 1;
  const [[headers = []], [row = []]] = await Promise.all([
    fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${hr}:${hr}`),
    fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${rowNumber}:${rowNumber}`),
  ]);
  const byCol = {};
  const width = Math.max(headers.length, row.length);
  for (let i = 0; i < width; i++) byCol[idxToCol(i)] = String(row[i] ?? '').trim();
  const find = (re) => {
    const i = headers.findIndex((h) => re.test(String(h || '')));
    return i >= 0 ? String(row[i] ?? '').trim() : '';
  };
  // A checklist column ("All stone has minimum thickness?") mentions stone
  // too — only a plain "Stone Type" / "Material" header is the material.
  const findMaterial = () => {
    const i = headers.findIndex((h) => /^\s*(stone\s*type|material(\s*type)?|stone)\s*$/i.test(String(h || '')));
    const j = i >= 0 ? i : headers.findIndex((h) => /\b(material|stone)\b/i.test(String(h || '')) && !String(h).includes('?'));
    return j >= 0 ? String(row[j] ?? '').trim() : '';
  };
  return {
    byCol, headers,
    orderNo: find(/order\s*(no|number|#)/i),
    area: find(/\barea\b/i),
    material: findMaterial(),
  };
}

// The order no. a step's form just gave + the client details on the row
// (Full Name, Phone, Email, Architect, Area / Location, City, Sales Person,
// Lead ID — matched by header, lib/orderMaster.js masterFieldForLabel).
async function rememberOrderFromStep({ sheet, rowNumber, rowCtx, extraRows, extraVisible, finalValue, by }) {
  const f = extraRows.find((r, i) => extraVisible[i] && isOrderField(r) && finalValue[colKey(r.col_letter)]);
  if (!f) return null;
  const ctx = rowCtx || await readRowContext(sheet, rowNumber);
  // Dynamic: lib/orderMaster.js imports this file.
  const { masterFieldForLabel, upsertMaster } = await import('@/lib/orderMaster');
  const data = { order_number: String(finalValue[colKey(f.col_letter)]).replace(/^'/, '') };
  ctx.headers.forEach((h, i) => {
    const k = masterFieldForLabel(h);
    const v = ctx.byCol[idxToCol(i)];
    if (k && k !== 'order_number' && v && !data[k]) data[k] = v;
  });
  return upsertMaster(data, { by: by || '', source: sheet.fms_name || sheet.sheet_name || 'FMS step', onlyEmpty: true });
}

/**
 * Mark one pending row done — or, when a checklist answer trips an alert,
 * record the answers WITHOUT the Actual timestamp so the row stays pending.
 *
 * A step's Additional Field can carry `alert_on` (e.g. "No") + `alert_to`
 * (group names, see lib/qcAlerts.js). That is how the O2D checklists work:
 * a failed check goes to the team that has to fix it, and the step is held
 * until the doer rechecks and it passes — each failed attempt is one row in
 * qc_alerts, which is the rework count per order.
 */
// The order's Stone Type ("VIETNAM WHITE MARBLE", "TILE:LUCIDO DIOR") as the
// department its HOD group is named after — "HOD {material}" in an alert.
function hodMaterial(stoneType) {
  const s = String(stoneType || '').toLowerCase();
  if (!s.trim()) return '';
  if (/\btiles?\b/.test(s)) return 'Tile';
  if (/marble|stone|granite|basalt|nero|sat[uv]a?rio|statuario|vietnam|jaisalmer|kadapa|slate|mandana|selenite|gem/.test(s)) return 'Stone';
  if (/\bmop\b|mother\s*of\s*pearl/.test(s)) return 'MOP';
  if (/\bbrass\b/.test(s)) return 'Brass';
  return '';
}

// May this user complete this row? Only differs from "is a doer of the step"
// where the row decides it — a CRM Approval row and its branch's CRMs.
export async function canDoRow(sheet, step, rowNumber, userId) {
  if (!step.crmRoute) return (step.doers || []).some((d) => String(d.user_id) === String(userId));
  const ctx = await readRowContext(sheet, rowNumber);
  const doers = rowCrmDoers(step, [ctx.orderNo], 0) || [];
  return doers.some((d) => String(d.user_id) === String(userId));
}

// When a follow-up comes back: the "Next follow up date" the doer gave, else
// the next working day (Sunday off), at 10 AM — in the sheets' own format.
function nextFollowUpPlan(visibleRows, finalValue) {
  const pad = (n) => String(n).padStart(2, '0');
  const asked = visibleRows.find((r) => /next\s*follow/i.test(r.row_label || '') && String(finalValue[colKey(r.col_letter)] ?? '').trim());
  const v = asked ? String(finalValue[colKey(asked.col_letter)]).trim() : '';
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${pad(m[3])}/${pad(m[2])}/${m[1]} 10:00:00`;
  m = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return `${pad(m[1])}/${pad(m[2])}/${m[3]} 10:00:00`;
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} 10:00:00`;
}

// What someone typed, kept as text: USER_ENTERED reads "+91 98…" (and
// anything starting with = or @) as a formula, and the cell shows #ERROR!
// (08-12-2026, Enquiry phone numbers). A leading apostrophe keeps it text.
function asTypedText(v) {
  return typeof v === 'string' && /^[=+@]/.test(v.trim()) ? `'${v.trim()}` : v;
}

const isNotifyOnly = (r) => /@notify/i.test(String(r?.alert_to || ''));

export async function writeStepDone({ sheet, step, rowNumber, delayReason, extraInputs, doerName, doerId = null }) {
  const actualCol = (step.actual_col || '').toUpperCase();
  if (!actualCol) throw new Error('Actual column not configured for this step');
  const actualValue = fullTimestampIST();

  const extraRows = step.extraRows || [];
  const ownCols = new Set(extraRows.map((r) => colKey(r.col_letter)));
  const hasAlerts = extraRows.some((r) => alertWhen(r));
  const hasRowRefs = extraRows.some((r) => colKey(r.depends_on) && !ownCols.has(colKey(r.depends_on)));
  // A review step that can send the work back (lib/fmsRework.js).
  const rework = extraRows.some(isApprovalField) ? reworkPlan(step, await getFullSteps(sheet.id)) : null;
  // Only read the row when something needs it — most steps have neither.
  const rowCtx = (hasAlerts || hasRowRefs || rework) ? await readRowContext(sheet, rowNumber) : null;

  // All the cells this completion touches, resolved first and written in one
  // batch at the end (see writeCells) — up to 20s+ of network round trips
  // used to happen one writeCell() per cell for a step with several Additional
  // Fields, the same pattern that made intake submits time out.
  const writes = [];

  if (delayReason && step.delay_reason_col) {
    writes.push({ colLetter: step.delay_reason_col, rowNumber, value: delayReason });
  }
  // Conditional Additional Fields — a field the doer never saw (its
  // controlling field doesn't hold the configured value) is skipped here too,
  // so a stale value can't be posted into a hidden column.
  const submitted = (colLetter) => (extraInputs || []).find((ei) => colKey(ei.colLetter) === colKey(colLetter))?.value ?? '';
  const extraVisible = fieldVisibility(extraRows, (r) => submitted(r.col_letter), rowCtx ? (c) => rowCtx.byCol[c] ?? '' : undefined);
  const hiddenCols = new Set(extraRows.filter((_, i) => !extraVisible[i]).map((r) => colKey(r.col_letter)));

  const finalValue = {}; // colKey → value as written (Drive link for uploads)
  for (const ei of extraInputs || []) {
    if (ei.colLetter && ei.value !== undefined && ei.value !== '' && !hiddenCols.has(colKey(ei.colLetter))) {
      const fieldCfg = extraRows.find((r) => colKey(r.col_letter) === colKey(ei.colLetter));
      let value = ei.value;
      if (fieldCfg?.field_type === 'upload') {
        // The full signed link: the sheet cell must open on its own, for anyone.
        value = await maybeUploadToDriveWithLink(value, 'fms-step-upload');
        assertUploaded(value, fieldCfg.row_label || ei.colLetter);
      } else if (isOrderField(fieldCfg || {})) {
        const clean = normalizeOrderNumber(value);
        if (!isValidOrderNumber(clean)) {
          throw new Error(`Order number "${value}" in "${fieldCfg.row_label || ei.colLetter}" is not valid. ${ORDER_HINT}`);
        }
        value = clean;
      }
      finalValue[colKey(ei.colLetter)] = asTypedText(value);
      writes.push({ colLetter: ei.colLetter, rowNumber, value });
    }
  }

  // Which answers trip an alert. The fields revealed BY the failing answer
  // ("Any issue in order? Yes" → "What is the issue?" + a photo) travel with
  // it as the note and photo.
  const tripped = extraRows.filter((r, i) => extraVisible[i]
    && alertWhen(r)
    && finalValue[colKey(r.col_letter)] !== undefined
    && matchesCondition(finalValue[colKey(r.col_letter)], alertWhen(r)));
  // "@notify" in Alert to (01-12-2026, Drawing Checklist on CRM Hyd FMS): the
  // failed check alerts its group but the step still completes — the next
  // step (Request for revised drawing) is where the CRM asks for the change.
  const held = tripped.some((r) => !isNotifyOnly(r));

  // Not approved: no Actual here; the work step and the reviews between are
  // reopened. The doer stays as picked in this form (Jibin's review), else
  // is cleared so the work step comes back as an Assign task (CRM).
  if (rework && sendsBack(rework.approvalField, finalValue[colKey(rework.approvalCol)])) {
    const { workStep, clearSteps } = rework;
    for (const s of clearSteps) writes.push({ colLetter: s.actual_col, rowNumber, value: '' });
    if (workStep.doer_name_col && isAssignedStep(workStep) && finalValue[colKey(workStep.doer_name_col)] === undefined) {
      writes.push({ colLetter: workStep.doer_name_col, rowNumber, value: '' });
    }
    const colOf = (re) => { const i = rowCtx.headers.findIndex((h) => re.test(String(h || ''))); return i >= 0 ? idxToCol(i) : ''; };
    const countCol = colOf(rework.countRe), rejectedAtCol = colOf(rework.rejectedAtRe);
    if (countCol) writes.push({ colLetter: countCol, rowNumber, value: String((parseInt(rowCtx.byCol[countCol], 10) || 0) + 1) });
    if (rejectedAtCol) writes.push({ colLetter: rejectedAtCol, rowNumber, value: actualValue });
    await writeCells(sheet.sheet_id, sheet.sheet_name, writes);
    // The weekly revision report (lib/revisions.js). Best-effort: the send
    // back is already in the sheet and must not fail over the log.
    try {
      const said = (type) => extraRows.filter((r, i) => extraVisible[i] && !isApprovalField(r)
        && (type === 'upload') === (r.field_type === 'upload') && r.field_type !== 'dropdown'
        && finalValue[colKey(r.col_letter)] !== undefined).map((r) => finalValue[colKey(r.col_letter)]);
      await logRevision({
        orderNo: rowCtx.orderNo,
        client: await lookupOrderValue(rowCtx.orderNo, /^\s*(client|customer|party)(\s*name)?\s*$/i).catch(() => ''),
        fmsName: sheet.fms_name || sheet.sheet_name, stepName: step.step_name,
        designer: workStep.doer_name_col ? (rowCtx.byCol[colKey(workStep.doer_name_col)] || '') : '',
        remarks: said('text').join(' · '), photo: said('upload').join(' '),
        raisedBy: doerName || '', raisedById: doerId,
      });
    } catch (e) { console.error('[fms revision log]', e.message); }
    return { sentBack: { to: workStep.step_name, doer: workStep.doer_name_col ? (finalValue[colKey(workStep.doer_name_col)] || '') : '' } };
  }

  // A follow-up answer ("Meeting fixed? No", meeting date left blank): no
  // Actual — Planned moves on, so the task returns on that day (isFollowUpRow).
  const followUp = !held && extraRows.find((r, i) => extraVisible[i] && followUpTripped(r, finalValue[colKey(r.col_letter)]));
  if (followUp) {
    const next = nextFollowUpPlan(extraRows.filter((_, i) => extraVisible[i]), finalValue);
    writes.push({ colLetter: step.plan_col, rowNumber, value: next });
    // "Kitne follow-ups hue, kab-kab" (10-12-2026, Enquiry): a sheet with
    // "<step name> | Follow-up count" / "… | Follow-up log" columns gets the
    // count raised and this follow-up appended. No such columns → nothing.
    try {
      const ctx = rowCtx || await readRowContext(sheet, rowNumber);
      const norm = (x) => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const name = norm(step.step_name);
      const colFor = (kind) => {
        const i = ctx.headers.findIndex((h) => {
          const [left, right] = String(h || '').split('|').map(norm);
          return right && left && name.startsWith(left) && new RegExp(`follow-?\\s*ups?\\s*${kind}`).test(right);
        });
        return i >= 0 ? idxToCol(i) : '';
      };
      const countCol = colFor('count'), logCol = colFor('log');
      if (countCol) writes.push({ colLetter: countCol, rowNumber, value: String((parseInt(ctx.byCol[countCol], 10) || 0) + 1) });
      if (logCol) {
        const when = fullTimestampIST().replace(/:\d{2}$/, '');
        const entry = `${when} → ${String(next).replace(/ 10:00:00$/, '')}${doerName ? ` (${doerName})` : ''}`;
        writes.push({ colLetter: logCol, rowNumber, value: [ctx.byCol[logCol], entry].filter(Boolean).join('\n') });
      }
    } catch (e) { console.error('[follow-up counter]', e.message); }
    await writeCells(sheet.sheet_id, sheet.sheet_name, writes);
    return { followUp: next };
  }

  if (!held) writes.unshift({ colLetter: actualCol, rowNumber, value: actualValue });
  if (step.doer_name_col && doerName) {
    // A Doer column another step already filled (Enquiry: the Sales Person
    // the lead was given to) keeps that name — an admin closing the task
    // must not take the lead over. Assigned steps write as before.
    let current = '';
    if (!isAssignedStep(step)) {
      current = rowCtx
        ? rowCtx.byCol[colKey(step.doer_name_col)]
        : ((await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${step.doer_name_col}${rowNumber}`))[0] || [])[0];
    }
    if (!String(current ?? '').trim()) writes.push({ colLetter: step.doer_name_col, rowNumber, value: doerName });
  }
  if (writes.length) await writeCells(sheet.sheet_id, sheet.sheet_name, writes);
  // A step that asks for the order no. (Enquiry "Advance received? Yes" →
  // Order No., 18-12-2026) ties the lead to its order: the row's client
  // details go into that order's Order Master record (blank fields only).
  if (!held) {
    await rememberOrderFromStep({ sheet, rowNumber, rowCtx, extraRows, extraVisible, finalValue, by: doerName })
      .catch((e) => console.error('[order master from step]', e.message));
  }
  if (!held && !tripped.length) return { actualValue };

  const formOrder = extraRows.find((r) => isOrderField(r) && finalValue[colKey(r.col_letter)]);
  // A checklist question that merely mentions stone ("All stone has minimum
  // thickness?") is not where the material is — its "Yes" became "HOD Yes".
  const formMaterial = extraRows.find((r) => /\b(material|stone)\b/i.test(r.row_label || '') && r.field_type !== 'upload' && !alertWhen(r) && finalValue[colKey(r.col_letter)]);
  const orderNo = rowCtx?.orderNo || (formOrder ? finalValue[colKey(formOrder.col_letter)] : '');
  const material = (formMaterial ? finalValue[colKey(formMaterial.col_letter)] : '') || rowCtx?.material
    || hodMaterial(await lookupOrderStoneType(orderNo).catch(() => ''));

  const alerts = [];
  for (const r of tripped) {
    const kids = extraRows.filter((k, i) => extraVisible[i] && colKey(k.depends_on) === colKey(r.col_letter)
      && finalValue[colKey(k.col_letter)] !== undefined);
    const note = kids.filter((k) => k.field_type !== 'upload')
      .map((k) => `${k.row_label || k.col_letter}: ${finalValue[colKey(k.col_letter)]}`).join(' · ');
    const photo = kids.filter((k) => k.field_type === 'upload').map((k) => finalValue[colKey(k.col_letter)]).join(' ');
    const check = r.row_label || r.col_letter;
    const answer = finalValue[colKey(r.col_letter)];
    try {
      const res = await raiseQcAlert({
        source: sheet.fms_name || sheet.sheet_name, stepName: step.step_name,
        orderNo, area: rowCtx?.area || '', material,
        check, answer, note, photo, to: String(r.alert_to || '').replace(/@notify/ig, ''), raisedBy: doerName, raisedById: doerId,
      });
      alerts.push({ check, answer, ...res });
    } catch (e) {
      // The answers are already in the sheet and the row is still pending —
      // say the alert didn't go rather than fail the whole save.
      console.error('[fms qc alert]', e.message);
      alerts.push({ check, answer, sentTo: [], unset: [], error: 'Alert could not be sent' });
    }
  }
  return held ? { held: true, alerts } : { actualValue, alerts };
}

// Assigned-mode steps (isAssignedStep): name the person who will do one
// pending row. Writes their name into the step's Doer Name column — the same
// cell writeStepDone fills on completion — so from here on computePendingRows
// shows the row to them alone. Calling it again simply reassigns.
export async function assignStepDoer({ sheet, step, rowNumber, userId, assignedBy }) {
  const inPool = (step.doers || []).find((d) => String(d.user_id) === String(userId));
  if (!inPool) {
    const e = new Error("That person is not in this step's doer list — add them under Step Doer(s) in the FMS editor first");
    e.status = 400; throw e;
  }
  const [urows] = await pool.query('SELECT id, name, phone FROM users WHERE id = ?', [String(userId)]);
  const target = urows[0];
  const doerName = (target?.name || inPool.name || '').trim();
  if (!doerName) { const e = new Error('That user has no name on file'); e.status = 400; throw e; }

  await writeCell(sheet.sheet_id, sheet.sheet_name, step.doer_name_col, rowNumber, doerName);

  // Best-effort WhatsApp to the new doer. Order no / planned date are read
  // off the row purely for the message, so a read failure must not undo a
  // write that already succeeded.
  if (isWhatsappConfigured() && target?.phone) {
    try {
      const headerRowIdx = (sheet.header_row || 1) - 1;
      const [headers = []] = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${headerRowIdx + 1}:${headerRowIdx + 1}`);
      const [row = []] = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${rowNumber}:${rowNumber}`);
      const orderIdx = headers.findIndex((h) => /order\s*(no|number|#)/i.test(String(h || '')));
      const planIdx = colToIdx(step.plan_col);
      await sendWhatsApp(target.phone, fmsStepAssignedMessage({
        doerName, byName: assignedBy?.name || '',
        fmsName: sheet.fms_name || sheet.sheet_name, stepName: step.step_name,
        orderNo: orderIdx >= 0 ? String(row[orderIdx] || '').trim() : '',
        plannedDate: planIdx >= 0 ? String(row[planIdx] || '').trim() : '',
      }));
    } catch (e) { console.error('[fms assign] WhatsApp notify failed:', e.message); }
  }
  return { doerName };
}

// Aggregator — pending rows across every sheet/step visible to a user, for
// the Dashboard FMS tab and the All-Tasks FMS tab.
// `fmsName` (optional) limits the read to that one flow — the Dashboard's
// "pick an FMS" drill-down only shows that flow, and was reading + shipping
// every flow's full pending list to get it.
// (order, area) → Stone Type, from this FMS's form tab (Factory O2D: "Live
// form"). Several areas of an order can be different stones; an area the
// form doesn't name falls back to the order's latest stone type.
async function stoneTypeByOrderArea(sheet) {
  const t = effectiveIntakeSheet(sheet);
  const rows = await fetchRange(t.sheet_id, `${t.sheet_name}!A:AZ`);
  const hr = (parseInt(t.header_row) || 1) - 1;
  const h = rows[hr] || [];
  const oi = h.findIndex((x) => /order\s*(no|num|number)\b|^order\s*no\.?$/i.test(String(x || '').trim()));
  const ai = h.findIndex((x) => /^\s*area\s*$/i.test(String(x || '')));
  const si = h.findIndex((x) => /stone\s*type/i.test(String(x || '')));
  if (oi < 0 || si < 0) return null;
  const data = rows.slice(hr + 1);
  return (orderNo, area) => {
    const key = normalizeOrderNumber(orderNo);
    const mine = data.filter((r) => normalizeOrderNumber(r[oi]) === key && String(r[si] || '').trim());
    if (!mine.length) return '';
    const hit = ai >= 0 && area ? filterByArea(mine, area, (r) => r[ai]) : [];
    return String((hit.length ? hit : mine).at(-1)[si] || '').trim();
  };
}

export async function getMyFmsPendingRows({ userId, userName, isAdmin, branch, department, fmsName: onlyFms }) {
  let sheets = await getFmsSheetsForUser(userId, isAdmin);
  if (onlyFms) sheets = sheets.filter((s) => (s.fms_name || s.sheet_name) === onlyFms);
  if (!sheets.length) return [];

  // Admin/HOD/Factory/Designer see every branch (branchScopeFor returns null
  // for them); a Bangalore/Hyderabad user outside those gets cut to their own
  // branch's rows, same rule as Live Tracking.
  const branchScope = branchScopeFor({ roles: isAdmin ? ['Admin'] : [], branch, department });

  // One live Sheets read per sheet — fired concurrently (was a sequential
  // for-loop, so N sheets meant N round trips back-to-back). This runs on
  // every Dashboard auto-refresh (every 60s), so the serial version scaled
  // straight into multi-second loads as FMS flows were added.
  const perSheet = await Promise.all(sheets.map(async (sheet) => {
    // A failure here used to vanish silently — an FMS whose sheet the
    // service account can't read, or whose tab was renamed, simply had no
    // tasks on the Dashboard with nothing in the logs to say why.
    const label = sheet.fms_name || sheet.sheet_name || sheet.id;
    let steps;
    try {
      steps = await getStepsForTaskView(sheet.id, userId, isAdmin);
    } catch (err) { console.error(`[fms] "${label}": steps unreadable —`, err.message); return []; }
    const relevantSteps = isAdmin ? steps : steps.filter((s) => s.isMyStep);
    if (!relevantSteps.length) return [];

    let allRows;
    try { allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastColForSteps(relevantSteps)}`); }
    catch (err) { console.error(`[fms] "${label}": sheet read failed (tab "${sheet.sheet_name}") —`, err.message); return []; }

    const items = [];
    for (const step of relevantSteps) {
      const result = computePendingRows(allRows, sheet, step, userName, isAdmin, { isAssigner: step.isAssigner, branchScope });
      const fmsName = sheet.fms_name || sheet.sheet_name;
      // A Tile order has no slabs to block (07-12-2026: "stone type tile hai
      // to Sort Raw Material step blocking & jointing page pe na le jaaye,
      // sidha done ho jaayega") — its row of a step that sends the doer to the
      // Inventory Step 2 page gets the plain Mark Done form instead.
      // Stone type is per area of an order (BD002: one area TILE, another
      // marble), read from the form tab the entries came from.
      const tileRows = new Set();
      if (selfCompletes(step.open_url)) {
        const stoneOf = await stoneTypeByOrderArea(sheet).catch(() => null);
        for (const r of result.rows) {
          const o = String(r.orderNo || '').trim();
          if (!o) continue;
          const stone = stoneOf ? stoneOf(o, r.area) : await lookupOrderStoneType(o).catch(() => '');
          if (/\btiles?\b/i.test(stone || '')) tileRows.add(r.sheetRowNumber);
        }
      }
      result.rows.forEach((row) => {
        const skipLink = tileRows.has(row.sheetRowNumber);
        const planDate = parsePlanDate(row.planValue);
        items.push({
          id: `${sheet.id}-${step.id}-${row.sheetRowNumber}`,
          fmsId: sheet.id, stepId: step.id, rowNumber: row.sheetRowNumber,
          type: 'FMS',
          fmsName, stepName: step.step_name, openUrl: skipLink ? '' : (step.open_url || ''), skipLink,
          orderNo: row.orderNo || '',
          refValues: row.refValues || {},
          area: row.area || '',
          // A row nobody has been given yet names who assigns it (Design: Jibin)
          // instead of a bare "Unassigned" — the UI marks it "to assign".
          doer: row.rowDoerName || (row.assigned
            ? (step.assigners.map((a) => a.name).join(', ') || 'Unassigned')
            : step.doers.map((d) => d.name).join(', ')) || '—',
          // An unassigned row of an assigned-mode step is an "assign" task,
          // not a "do" task — the UI swaps the Done button for Assign, and
          // admins/assigners can also reassign a row that already has a name.
          needsAssign: !!row.needsAssign,
          canAssign: !!row.assigned && (isAdmin || !!step.isAssigner),
          // Who the Done endpoint will accept (besides admins) — All Tasks
          // lists every row to everyone and must not offer Done on the rest.
          doerIds: row.rowDoerIds || step.doers.map((d) => String(d.user_id)),
          planValue: row.planValue,
          details: Object.entries(row.data).map(([header, value]) => ({ header, value })),
          description: `${fmsName} · ${step.step_name}`,
          date: planDate, dueDate: planDate, client: '',
          overdue: !!(planDate && planDate < new Date().toISOString().slice(0, 10)),
          isLate: !!(planDate && planDate < new Date().toISOString().slice(0, 10)),
          status: 'pending',
        });
      });
    }
    return items;
  }));
  return perSheet.flat();
}

/* ── steps completed by their linked page ─────────────────────────────── */

/**
 * Mark done the pending rows of every FMS step whose "Open Page" link
 * matches `urlRe`, for one order — the page did the step's work. Inventory
 * Step 2 (Blocking for Jointing) uses it for "Sort Raw Material and Quality
 * checking": "blocking submit hote hi woh step apne aap Done ho jaye"
 * (26-10-2026 review); the doer used to have to do both.
 *
 * `areas` (the submitted slabs' areas) narrows to those rows of the order
 * when they match anything; otherwise every row of the order at the step.
 * Fields the doer would fill are auto-answered by linkedStepAutoAnswers
 * (a dropdown's only or "Done" option); a step with any other required
 * field is left for the doer. Returns how many rows were completed.
 */
export async function completeLinkedStepRows({ urlRe, orderNo, areas = [], doerName = '', doerId = null }) {
  const key = String(orderNo || '').trim().toLowerCase();
  if (!key) return 0;
  let done = 0;
  for (const sheet of await listFmsSheets()) {
    const steps = (await getFullSteps(sheet.id)).filter((s) => urlRe.test(String(s.open_url || '')));
    if (!steps.length) continue;
    const allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastColForSteps(steps)}`);
    for (const step of steps) {
      const auto = linkedStepAutoAnswers(step.extraRows);
      if (!auto) { console.error(`[linked step] "${step.step_name}" has required fields — left for the doer`); continue; }
      const mine = computePendingRows(allRows, sheet, step, '', true).rows
        .filter((r) => String(r.orderNo || '').trim().toLowerCase() === key);
      const wanted = areas.filter(Boolean);
      let rows = mine;
      if (wanted.length) {
        const hit = new Set(wanted.flatMap((a) => filterByArea(mine, a)));
        if (hit.size) rows = mine.filter((r) => hit.has(r));
      }
      for (const r of rows) {
        await writeStepDone({ sheet, step, rowNumber: r.sheetRowNumber, extraInputs: auto, doerName, doerId });
        done++;
      }
    }
  }
  return done;
}

/* ── overdue steps (for the delay alerts, lib/delayAlerts.js) ────────── */

// Every FMS step, for the delay-alert settings: [{ fmsId, fmsName, steps: [{ id, name }] }].
export async function listAllFmsSteps() {
  const sheets = await listFmsSheets();
  return Promise.all(sheets.map(async (s) => ({
    fmsId: s.id, fmsName: s.fms_name || s.sheet_name,
    steps: (await rawSteps(s.id)).map((st) => ({ id: st.id, name: st.step_name })),
  })));
}

/**
 * Pending rows whose Planned time has passed, for the given step ids (all
 * steps when omitted): [{ fmsName, stepId, stepName, orderNo, client, area,
 * planned, lateMs, doer }]. One sheet read per FMS. `all` keeps the rows not
 * due yet too (lateMs ≤ 0) — the daily pending list wants every one.
 */
export async function getOverdueRows(stepIds = null, { all = false } = {}) {
  const wanted = stepIds ? new Set(stepIds.map(String)) : null;
  const now = Date.now();
  const out = [];
  for (const sheet of await listFmsSheets()) {
    const steps = (await getFullSteps(sheet.id)).filter((s) => !wanted || wanted.has(String(s.id)));
    if (!steps.length) continue;
    let allRows;
    try { allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastColForSteps(steps)}`); }
    catch (err) { console.error(`[delay alerts] "${sheet.fms_name}": sheet read failed —`, err.message); continue; }
    const headers = allRows[(parseInt(sheet.header_row) || 1) - 1] || [];
    const clientIdx = headers.findIndex((h) => /client\s*name|^client$|full\s*name/i.test(String(h || '').trim()));
    for (const step of steps) {
      const { rows } = computePendingRows(allRows, sheet, step, '', true);
      for (const r of rows) {
        const due = planToMs(r.planValue);
        if (!all && (!due || due >= now)) continue;
        const pool = (isAssignedStep(step) ? step.assigners : step.doers).map((d) => d.name).filter(Boolean);
        out.push({
          fmsId: sheet.id, fmsName: sheet.fms_name || sheet.sheet_name, stepId: step.id, stepName: step.step_name,
          orderNo: r.orderNo, area: r.area, planned: r.planValue, lateMs: due ? now - due : 0,
          client: clientIdx >= 0 ? String(allRows[r.sheetRowNumber - 1]?.[clientIdx] ?? '').trim() : '',
          doer: r.rowDoerName || pool.join(', '),
        });
      }
    }
  }
  return out;
}

export { delayText };

// One row's own details — the entry's columns left of the first step's
// Planned column (order no, client, area, technology…) — for the message a
// step sends when it's done (lib/delayAlerts.js notifyStepDone).
export async function rowDetails(sheet, rowNumber) {
  const steps = await getFullSteps(sheet.id);
  const firstPlan = Math.min(...steps.map((s) => colToIdx(s.plan_col)).filter((i) => i >= 0));
  const ctx = await readRowContext(sheet, rowNumber);
  const hr = sheet.header_row || 1;
  const [headers = []] = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${hr}:${hr}`);
  const upto = Number.isFinite(firstPlan) ? firstPlan : headers.length;
  const fields = [];
  for (let i = 0; i < upto; i++) {
    const h = String(headers[i] ?? '').trim();
    const v = ctx.byCol[idxToCol(i)] || '';
    // Links and AppSheet upload paths are noise in a WhatsApp message.
    if (h && v && !/^https?:\/\//i.test(v) && !/_(Files_|Images)[/\\]/.test(v)) fields.push({ header: h, value: v });
  }
  return { orderNo: ctx.orderNo, area: ctx.area, fields };
}

/* ── live view: where every row of an FMS stands right now ───────────── */

// FMS flows a user may open as a live view — the same ones the FMS page
// lists for them (admin: all).
// Live view only — people who see an FMS's Live Tracking without being on
// any of its steps (05-12-2026: "CRMs ko Enquiry Management aur Simran ko
// NEW Factory O2D-ERP live view ka access chahiye"). { fmsId: [user id |
// "@dept:<text>"] }; app_config "fms_live_viewers" (same shape) adds to it.
const LIVE_VIEWERS = {
  FMS1784720604513: ['@dept:client relationship'], // Enquiry Management → the CRMs
  FMS1785300504186: ['U065'], // NEW Factory O2D-ERP → Simran
};
async function liveViewerFmsIds(userId) {
  if (!userId) return new Set();
  let extra = {};
  try {
    const [rows] = await pool.query('SELECT `value` FROM app_config WHERE `key` = ?', ['fms_live_viewers']);
    extra = JSON.parse(rows?.[0]?.value || '{}') || {};
  } catch { extra = {}; }
  const me = (await activeUsers()).find((u) => String(u.id) === String(userId));
  const dept = String(me?.department || '').toLowerCase();
  const out = new Set();
  for (const map of [LIVE_VIEWERS, extra]) {
    for (const [fmsId, who] of Object.entries(map || {})) {
      if ([].concat(who).some((w) => {
        const t = String(w || '').trim();
        const m = t.match(/^@dept:\s*(.+)$/i);
        return m ? !!dept && dept.includes(m[1].trim().toLowerCase()) : t === String(userId);
      })) out.add(String(fmsId));
    }
  }
  return out;
}

export async function listFmsLiveViews(userId, isAdmin) {
  const sheets = await getFmsSheetsForUser(userId, isAdmin);
  const out = sheets.map((s) => ({ id: s.id, name: s.fms_name || s.sheet_name, sheet_id: s.sheet_id }));
  if (isAdmin) return out;
  const extra = await liveViewerFmsIds(userId);
  if (!extra.size) return out;
  const have = new Set(out.map((s) => String(s.id)));
  for (const s of await listFmsSheets()) {
    if (extra.has(String(s.id)) && !have.has(String(s.id))) out.push({ id: s.id, name: s.fms_name || s.sheet_name, sheet_id: s.sheet_id });
  }
  return out;
}

export async function canViewFmsLive(fmsId, userId, isAdmin) {
  if ((await getFmsSheetsForUser(userId, isAdmin)).some((s) => String(s.id) === String(fmsId))) return true;
  return (await liveViewerFmsIds(userId)).has(String(fmsId));
}

// "06/10/2026 15:34:00" (the sheets' own format) → ms, or null.
function planToMs(val) {
  const m = String(val ?? '').trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const [, d, mo, y, h = '0', mi = '0', s = '0'] = m;
  // Sheet times are IST.
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) - 5.5 * 3600 * 1000;
  return Number.isNaN(t) ? null : t;
}

function delayText(ms) {
  const h = Math.floor(ms / 3600000);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${Math.floor((ms % 3600000) / 60000)}m`;
}

/**
 * One row per entry of the FMS, saying which step it is waiting on — the
 * "overall live view" the owner reads instead of the step-by-step backend
 * (asked for in the 23-10-2026 review). Same shape as getLiveTrackerData so
 * the Live Tracking table, filters and branch cut work on it unchanged.
 *
 * The entry's own columns are everything left of the first step's Planned
 * column (order no, client, timestamp…). The pending step is the first one,
 * in step order, whose Planned is filled and Actual blank — the same test the
 * task lists use, so the two never disagree.
 */
// Slab SFT in the stone inventory per order + area, counting slabs blocked
// to it, under Step-2 review or already used for it.
const orderAreaKey = (order, area) => `${String(order ?? '').trim().toUpperCase()}|${String(area ?? '').trim().replace(/\s+/g, ' ').toUpperCase()}`;
async function blockedSftByOrderArea() {
  const out = new Map();
  for (const s of await listSlabs()) {
    if (!['Blocked', 'Step2', 'Used'].includes(String(s.status || '')) || !String(s.orderNo || '').trim()) continue;
    const k = orderAreaKey(s.orderNo, s.area);
    out.set(k, (out.get(k) || 0) + (parseFloat(s.sft) || 0));
  }
  return out;
}

export async function getFmsLiveView(fmsId) {
  const sheet = await getFmsSheet(fmsId);
  if (!sheet) return null;
  const steps = (await getFullSteps(fmsId)).filter((s) => colToIdx(s.plan_col) >= 0 && colToIdx(s.actual_col) >= 0);
  const headerIdx = (parseInt(sheet.header_row) || 1) - 1;
  // The whole width: an entry's details can also sit right of the steps
  // (Design FMS keeps Area / Technology / SFT in DS–DW).
  const [hdr = []] = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${headerIdx + 1}:${headerIdx + 1}`);
  const lastCol = idxToCol(Math.max(colToIdx(lastColForSteps(steps)), hdr.length - 1));
  const allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastCol}`);
  const sheetHeaders = allRows[headerIdx] || [];

  const firstPlan = steps.length ? Math.min(...steps.map((s) => colToIdx(s.plan_col))) : sheetHeaders.length;
  // "Kis order, kis technology mein kitna SFT" (04-11-2026): those detail
  // columns right of the steps are shown with the entry's own.
  const DETAIL = [/^area(\s*name)?$/i, /^technology$/i, /^sft$/i, /^stone\s*type$/i, /^thickness$/i];
  const rank = (i) => DETAIL.findIndex((re) => re.test(String(sheetHeaders[i] ?? '').trim()));
  const ownCols = [
    ...Array.from({ length: Math.max(1, firstPlan) }, (_, i) => i),
    ...sheetHeaders.map((h, i) => i).filter((i) => i >= firstPlan && rank(i) >= 0).sort((a, b) => rank(a) - rank(b)),
  ];
  // "Kitna SFT required tha, kitna block kiya" (03-11-2026): an FMS whose
  // rows carry an order, an area and an SFT gets the SFT blocked to that
  // order + area in the stone inventory alongside (the page reddens it past
  // 20% over).
  const findCol = (re) => ownCols.find((i) => re.test(String(sheetHeaders[i] ?? '').trim()));
  const sftCol = findCol(/^sft$/i), orderCol = findCol(/order\s*(no|number|#)/i), areaCol = findCol(/^area\b/i);
  const blockedBy = (sftCol != null && orderCol != null && areaCol != null) ? await blockedSftByOrderArea().catch(() => null) : null;
  // Slabs are blocked per area, and one area is often several rows (one per
  // piece / technology) — so the need is the area's rows added up.
  const neededBy = new Map();
  if (blockedBy) {
    for (const row of allRows.slice(headerIdx + 1)) {
      if (!rowHasRealData(row, [])) continue;
      const k = orderAreaKey(row[orderCol], row[areaCol]);
      neededBy.set(k, (neededBy.get(k) || 0) + (parseFloat(row[sftCol]) || 0));
    }
  }
  const sftText = (n) => (n ? String(Math.round(n * 100) / 100) : '');
  const headers = [
    ...ownCols.map((i) => String(sheetHeaders[i] ?? '').trim() || `Column ${idxToCol(i)}`),
    ...(blockedBy ? ['Area SFT Required', 'SFT Blocked'] : []),
    'Pending On', 'Planned Date', 'Doer', 'Delay', 'Actual Completion Date',
  ];

  const now = Date.now();
  const stepCounts = {};
  const rows = [], rowNumbers = [];
  allRows.slice(headerIdx + 1).forEach((row, i) => {
    if (!rowHasRealData(row, [])) return;
    let pending = null;
    for (const s of steps) {
      const plan = blankClean(row[colToIdx(s.plan_col)]);
      const actual = blankClean(row[colToIdx(s.actual_col)]);
      if (plan && !actual) { pending = s; break; }
    }
    let stage = '', planned = '', doer = '', delay = '', completed = '';
    if (pending) {
      stage = pending.step_name;
      planned = String(row[colToIdx(pending.plan_col)] ?? '').trim();
      const named = (pending.doer_name_col ? String(row[colToIdx(pending.doer_name_col)] ?? '').trim() : '')
        || routedDoer(pending.doerRoute, sheetHeaders, row)
        || (rowCrmDoers(pending, row, sheetHeaders.findIndex((h) => /order\s*(no|number|#)/i.test(String(h || '')))) || []).map((d) => d.name).join(', ');
      const pool = (isAssignedStep(pending) ? pending.assigners : pending.doers).map((d) => d.name).filter(Boolean);
      doer = named || (pool.length ? `${pool.join(', ')}${isAssignedStep(pending) ? ' (to assign)' : ''}` : '');
      const due = planToMs(planned);
      if (due && now > due) delay = delayText(now - due);
    } else {
      const last = steps[steps.length - 1];
      const lastActual = last ? String(row[colToIdx(last.actual_col)] ?? '').trim() : '';
      if (lastActual) { stage = 'Completed'; completed = lastActual; }
      else stage = 'Not started';
    }
    stepCounts[stage] = (stepCounts[stage] || 0) + 1;
    const k = blockedBy ? orderAreaKey(row[orderCol], row[areaCol]) : '';
    rows.push([...ownCols.map((c) => row[c] ?? ''), ...(blockedBy ? [sftText(neededBy.get(k)), sftText(blockedBy.get(k))] : []),
      stage, planned, doer, delay, completed]);
    rowNumbers.push(headerIdx + 2 + i);
  });

  // Steps in flow order, then the two end states — the order the summary
  // chips are drawn in.
  const order = [...steps.map((s) => s.step_name), 'Not started', 'Completed'];
  const stages = order.filter((n, i) => order.indexOf(n) === i && stepCounts[n])
    .map((name) => ({ name, count: stepCounts[name] }));

  return {
    tracker: { id: `fms-${sheet.id}`, name: sheet.fms_name || sheet.sheet_name, sheet_id: sheet.sheet_id, kind: 'fms' },
    headers, rows, rowNumbers, stages,
    fileLinks: {}, fileLinkError: '', fileStats: null, firstRow: headerIdx + 2, skipped: 0,
  };
}

/**
 * The FMS as the sheet holds it — every entry, and for each step its Planned,
 * Actual, who did it and every field the step asks for (the checklist
 * answers) — "google sheet jaisa view, kis checklist mai kya value daal rhe
 * hai" (23-11-2026). Also what the Reports tab adds up (app/live-tracking).
 *
 * `steps[i]` names each step's columns by their index in `rows`; `own` is the
 * entry's own columns (left of the first step, plus the detail columns).
 */
// Inventory Step 2 answers for the Sheet view: [label, (records → value),
// field type]. The first record is the form itself (material, photos,
// issue); later ones are re-checks after a No, so Grain / All pieces show
// the latest answer.
const STEP2_FIELDS = [
  ['Material', (r) => r[0].material || '', 'text'],
  ['Grain matching', (r) => r.at(-1).grain || '', 'dropdown'],
  ['All pieces used', (r) => r.at(-1).all_pieces || '', 'dropdown'],
  ['Material issue', (r) => r[0].issue || '', 'dropdown'],
  ['Cutting required', (r) => r[0].cutting_required || '', 'dropdown'],
  ['Grain photo', (r) => photoLink(r[0].grain_img), 'upload'],
  ['Material photo', (r) => photoLink(r[0].mat_img), 'upload'],
  ['Re-checks', (r) => (r.length > 1 ? String(r.length - 1) : ''), 'number'],
];
// A photo whose Drive upload failed was kept inline (data:…) — far too big
// to ship in the grid, and not a link anyway.
const photoLink = (v) => (/^data:/i.test(String(v || '')) ? '(photo not uploaded)' : String(v || ''));
async function step2RecordsByOrder() {
  await ensureSchema();
  const [rows] = await pool.query('SELECT * FROM fsm_step2');
  const by = new Map();
  for (const r of (rows || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
    const k = String(r.order_no || '').trim().toUpperCase();
    if (!k) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  return by;
}

export async function getFmsSheetGrid(fmsId) {
  const sheet = await getFmsSheet(fmsId);
  if (!sheet) return null;
  const steps = (await getFullSteps(fmsId)).filter((s) => colToIdx(s.plan_col) >= 0 && colToIdx(s.actual_col) >= 0);
  const headerIdx = (parseInt(sheet.header_row) || 1) - 1;
  const [hdr = []] = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!${headerIdx + 1}:${headerIdx + 1}`);
  const lastCol = idxToCol(Math.max(colToIdx(lastColForSteps(steps)), hdr.length - 1));
  const allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastCol}`);
  const sheetHeaders = allRows[headerIdx] || [];
  const firstPlan = steps.length ? Math.min(...steps.map((s) => colToIdx(s.plan_col))) : sheetHeaders.length;
  const ownCols = Array.from({ length: Math.max(1, firstPlan) }, (_, i) => i);
  const orderIdx = sheetHeaders.findIndex((h) => /order\s*(no|number|#)/i.test(String(h || '')));

  const headers = ownCols.map((i) => String(sheetHeaders[i] ?? '').trim() || `Column ${idxToCol(i)}`);
  const src = [...ownCols];
  const meta = [];
  for (const s of steps) {
    const m = { name: String(s.step_name || '').trim(), start: headers.length, fields: [] };
    const push = (label, col) => { headers.push(label); src.push(col); return headers.length - 1; };
    m.plan = push('Planned', colToIdx(s.plan_col));
    m.actual = push('Actual', colToIdx(s.actual_col));
    m.doer = push('Doer', -1);
    const seen = new Set([colToIdx(s.plan_col), colToIdx(s.actual_col)]);
    for (const r of s.extraRows) {
      const c = colToIdx(r.col_letter);
      if (c < 0 || seen.has(c)) continue;
      seen.add(c);
      m.fields.push({ label: String(r.row_label || '').trim() || `Column ${r.col_letter}`, idx: push(String(r.row_label || '').trim() || `Column ${r.col_letter}`, c), type: r.field_type || 'text' });
    }
    const dc = colToIdx(s.delay_reason_col);
    if (dc >= 0 && !seen.has(dc)) m.delayReason = push('Delay Reason', dc);
    // Factory O2D "Sort Raw Material and Quality checking" is answered on the
    // Inventory Step 2 page, not in the sheet — its checklist (Grain
    // matching, All pieces used, issue, photos) comes from the app's own
    // Step-2 records, per order (30-11-2026: "step 2 mai bhi checklist dikhao").
    if (STEP2_URL_RE.test(String(s.open_url || ''))) {
      m.step2 = STEP2_FIELDS.map(([label, , type]) => {
        const idx = push(label, -2);
        m.fields.push({ label, idx, type });
        return idx;
      });
    }
    m.span = headers.length - m.start;
    meta.push({ m, s });
  }
  const step2ByOrder = meta.some(({ m }) => m.step2) ? await step2RecordsByOrder() : null;

  const rows = [], rowNumbers = [];
  allRows.slice(headerIdx + 1).forEach((row, i) => {
    if (!rowHasRealData(row, [])) return;
    const out = src.map((c) => (c >= 0 ? String(row[c] ?? '').trim() : ''));
    for (const { m, s } of meta) {
      const plan = blankClean(row[colToIdx(s.plan_col)]);
      if (!plan) continue;
      const named = (s.doer_name_col ? String(row[colToIdx(s.doer_name_col)] ?? '').trim() : '')
        || routedDoer(s.doerRoute, sheetHeaders, row)
        || (rowCrmDoers(s, row, orderIdx) || []).map((d) => d.name).join(', ');
      const pool = (isAssignedStep(s) ? s.assigners : s.doers).map((d) => d.name).filter(Boolean);
      out[m.doer] = named || pool.join(', ');
    }
    if (step2ByOrder && orderIdx >= 0) {
      const recs = step2ByOrder.get(String(row[orderIdx] ?? '').trim().toUpperCase());
      if (recs) {
        for (const { m } of meta) {
          if (!m.step2) continue;
          STEP2_FIELDS.forEach(([, pick], k) => { out[m.step2[k]] = pick(recs); });
        }
      }
    }
    rows.push(out);
    rowNumbers.push(headerIdx + 2 + i);
  });

  return {
    tracker: { id: `fms-${sheet.id}`, name: sheet.fms_name || sheet.sheet_name, kind: 'fms' },
    headers, rows, rowNumbers, ownCount: ownCols.length,
    steps: meta.map(({ m }) => m),
    now: Date.now(),
  };
}

// Every planned row of every FMS step in [start, end], with the people it
// belongs to — the same rule the task lists use (Doer Name column, routed
// HOD, order-branch CRMs), not the step's whole doer pool: counting every
// configured doer on every row made one Hyderabad row a task for each
// Bangalore doer too and inflated the MIS (14-12-2026 "MIS page theek kro").
// An assigned-mode row nobody has been given yet belongs to its assigners.
export async function forEachFmsMisRow(start, end, fn) {
  const sheets = await listFmsSheets();
  if (!sheets.length) return;
  const today = new Date().toISOString().slice(0, 10);
  await Promise.all(sheets.map(async (sheet) => {
    let steps;
    try { steps = await getFullSteps(sheet.id); } catch { return; }
    if (!steps.length) return;
    let allRows;
    try { allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastColForSteps(steps)}`); } catch { return; }
    const headerRowIdx = (sheet.header_row || 1) - 1;
    const headers = allRows[headerRowIdx] || [];
    const orderIdx = headers.findIndex((h) => /order\s*(no|number|#)/i.test(String(h || '')));
    const dataRows = allRows.slice(headerRowIdx + 1);
    const fmsName = sheet.fms_name || sheet.sheet_name;

    for (const step of steps) {
      const planIdx = colToIdx(step.plan_col), actualIdx = colToIdx(step.actual_col);
      if (planIdx < 0) continue;
      const doerIdx = step.doer_name_col ? colToIdx(step.doer_name_col) : -1;
      const assigned = isAssignedStep(step);
      dataRows.forEach((row) => {
        const planVal = String(row[planIdx] ?? '').trim();
        if (!blankClean(planVal)) return;
        if (!rowHasRealData(row, [planIdx, actualIdx])) return;
        const planDate = parsePlanDate(planVal);
        if (start && end && (!planDate || planDate < start || planDate > end)) return;
        const actualValue = actualIdx >= 0 ? String(row[actualIdx] ?? '').trim() : '';
        const done = !!blankClean(actualValue);
        const delayReason = step.delay_reason_col ? String(row[colToIdx(step.delay_reason_col)] ?? '').trim() : '';
        const crm = rowCrmDoers(step, row, orderIdx);
        const named = (doerIdx >= 0 ? String(row[doerIdx] ?? '').trim() : '')
          || routedDoer(step.doerRoute, headers, row) || '';
        let owners;
        if (named) owners = named.split(/\s*,\s*/);
        else if (crm) owners = crm.map((d) => d.name);
        else owners = (assigned ? step.assigners : step.doers).map((d) => d.name);
        owners = [...new Set(owners.map((n) => String(n || '').trim()).filter(Boolean))];
        if (!owners.length) return;
        fn({
          owners, fmsName, stepName: step.step_name, planValue: planVal, planDate, done,
          actualValue: done ? actualValue : '', delayReason,
          delayed: !done && !!planDate && planDate < today,
          orderNo: orderIdx >= 0 ? String(row[orderIdx] ?? '').trim() : '',
        });
      });
    }
  }));
}

const misKey = (n) => String(n || '').trim().toLowerCase().replace(/\s+/g, ' ');

// Per-employee pending/completed/delayed totals across ALL FMS sheets, with
// plan-date in [start, end] — matches the per-employee shape the rest of
// /api/mis already returns (Delegation MIS / Checklist MIS).
export async function getFmsMisRows(start, end) {
  const empMap = {};
  await forEachFmsMisRow(start, end, (r) => {
    for (const name of r.owners) {
      const k = misKey(name);
      const e = empMap[k] || (empMap[k] = { name, total: 0, completed: 0, pending: 0, revised: 0, delayed: 0 });
      e.total++;
      if (r.done) e.completed++;
      else { e.pending++; if (r.delayed) e.delayed++; }
    }
  });
  return Object.values(empMap);
}

// All pending rows across every FMS sheet, bucketed by each step's
// configured doer names — one pass per sheet, used by the daily WhatsApp
// reminder so N users don't each re-fetch the same sheets.
export async function getFmsPendingGroupedByDoer() {
  const sheets = await listFmsSheets();
  if (!sheets.length) return {};
  const byDoer = {};

  await Promise.all(sheets.map(async (sheet) => {
    let steps;
    try { steps = await getFullSteps(sheet.id); } catch { return; }
    if (!steps.length) return;
    const allCols = steps.flatMap((s) => [colToIdx(s.plan_col), colToIdx(s.actual_col)]).filter((x) => x >= 0);
    if (!allCols.length) return;
    const lastCol = idxToCol(Math.max(...allCols));
    let allRows;
    try { allRows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastCol}`); } catch { return; }
    const headerRowIdx = (sheet.header_row || 1) - 1;
    const dataRows = allRows.slice(headerRowIdx + 1);
    const fmsName = sheet.fms_name || sheet.sheet_name;

    for (const step of steps) {
      const planIdx = colToIdx(step.plan_col), actualIdx = colToIdx(step.actual_col);
      if (planIdx < 0) continue;
      const names = step.doers.map((d) => d.name).filter(Boolean);
      if (!names.length) continue;
      dataRows.forEach((row) => {
        const planVal   = (row[planIdx] || '').toString().trim();
        const actualVal = actualIdx >= 0 ? (row[actualIdx] || '').toString().trim() : '';
        if (!blankClean(planVal) || blankClean(actualVal)) return;
        if (!rowHasRealData(row, [planIdx, actualIdx])) return;
        names.forEach((name) => {
          (byDoer[name] = byDoer[name] || []).push({
            fmsName, stepName: step.step_name, planValue: planVal, dueDate: parsePlanDate(planVal),
          });
        });
      });
    }
  }));
  return byDoer;
}

// Row-level detail for one employee — MIS drill-down (both pending and done).
export async function getFmsMisDetailRows(employeeName, start, end) {
  const want = misKey(employeeName);
  const rows = [];
  await forEachFmsMisRow(start, end, (r) => {
    if (!r.owners.some((n) => misKey(n) === want)) return;
    rows.push({
      fmsName: r.fmsName, stepName: r.stepName, orderNo: r.orderNo,
      planValue: r.planValue, dueDate: r.planDate || '',
      status: r.done ? 'done' : (r.delayed ? 'delayed' : 'pending'),
    });
  });
  return rows.sort((x, y) => String(x.dueDate).localeCompare(String(y.dueDate)));
}

/* ── one order, several area entries (CRM flows, 04-12-2026) ───────────── */

// Steps every area of an order goes through on its own — the forms filled
// per area (site survey, drawing checklist, pre-installation, handover).
// Every other step done on one area's row is done on the order's other area
// rows too ("har area ki entry alag, bas steps saath mein — sivaye checklist
// wale steps ke", Vivek sir).
const PER_AREA_STEP = /^\s*"?step\s*4b\b|check\s*drawing|pre-?\s*install|installation\s*completion/i;

/**
 * After a step was marked done on one row: the same step on the order's
 * other rows that are waiting on it, with the same answers (as written —
 * uploads are links by then). Returns how many rows were completed.
 */
export async function completeOrderSiblings({ sheet, step, rowNumber, doerName = '', doerId = null }) {
  if (!/crm/i.test(String(sheet?.fms_name || '')) || PER_AREA_STEP.test(String(step?.step_name || ''))) return 0;
  const planIdx = colToIdx(step.plan_col), actualIdx = colToIdx(step.actual_col);
  if (planIdx < 0 || actualIdx < 0) return 0;
  const lastCol = idxToCol(Math.max(planIdx, actualIdx, ...(step.extraRows || []).map((r) => colToIdx(r.col_letter))));
  const rows = await fetchRange(sheet.sheet_id, `${sheet.sheet_name}!A:${lastCol}`);
  const hr = (parseInt(sheet.header_row) || 1) - 1;
  const orderIdx = (rows[hr] || []).findIndex((h) => /order\s*(no|number|#)/i.test(String(h || '')));
  const self = rows[rowNumber - 1] || [];
  const order = orderIdx >= 0 ? normalizeOrderNumber(self[orderIdx]) : '';
  if (!order) return 0;
  const extraInputs = (step.extraRows || [])
    .map((r) => ({ colLetter: r.col_letter, value: String(self[colToIdx(r.col_letter)] ?? '').trim() }))
    .filter((e) => e.value);
  let done = 0;
  for (let i = hr + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (i + 1 === rowNumber || normalizeOrderNumber(r[orderIdx]) !== order) continue;
    if (!blankClean(r[planIdx]) || blankClean(r[actualIdx])) continue;
    try {
      const res = await writeStepDone({ sheet, step, rowNumber: i + 1, extraInputs, doerName, doerId });
      if (res?.actualValue) done++;
    } catch (e) { console.error('[order siblings]', order, i + 1, e.message); }
  }
  return done;
}
