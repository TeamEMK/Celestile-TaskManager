import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { pool, ensureSchema } from '@/lib/db';
import {
  sendWhatsApp, isWhatsappConfigured, dailyReportNotFilledMessage,
  designDailyReportMessage, salesDailyReportMessage, siteDailyReportMessage,
} from '@/lib/whatsapp';
import { requireCron } from '@/lib/api';

// Shared engine behind the daily-report cron routes (designer, sales, site
// engineer). Each of those is the same job with a different WhatsApp group,
// a different set of departments and a different message layout: one message
// PER person into that department's group, every day except Sunday, plus a
// separate "not filled" message for anyone who skipped today.
//
// All four reports go out together at 9:30 PM IST from the in-app scheduler
// (lib/scheduler.js, sendAllDailyReports below); the cron routes still work
// for a manual run. Nothing runs on a Sunday.

// IST (UTC+5:30) day-of-week — the server may run in UTC, but "everyday
// except Sunday" means Sunday in India, not Sunday UTC.
export function istDay() {
  return new Date(Date.now() + 5.5 * 3600 * 1000).getUTCDay(); // 0 = Sunday
}
export function istDateStr() {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// Both the daily_tasks rows and the users list are matched the same way: an
// exact hit on one of the department names the user form offers, or the
// keyword anywhere in the value. That is what keeps a "Sales Person" user
// and a row saved as "Sales" in the same report, without sweeping HR /
// Accounts / Management into any of them.
function deptMatcher(names, keyword) {
  const list = names.map((n) => n.toLowerCase());
  return (value) => {
    const d = String(value || '').toLowerCase().trim();
    if (!d) return false;
    return list.includes(d) || d.includes(keyword);
  };
}

// The sales team splits across two groups by branch, so its matchers take
// the branch as well as the department. CRM reports always go to the
// Hyderabad group; a missing/blank branch also stays with Hyderabad, so
// nobody's report silently vanishes because their profile has no branch yet.
const salesFamily = deptMatcher(
  ['sales', 'sales person', 'crm', 'client relationship manager'], 'sales');
const isCrm = deptMatcher(['crm', 'client relationship manager'], 'crm');
const isBlrBranch = (b) => String(b || '').toLowerCase().trim() === 'bangalore';
const siteFamily = deptMatcher(['site engineer', 'sc', 'runner', 'process coordinator', 'pc'], 'site engineer');
const siteEngineer = deptMatcher(['site engineer', 'sc'], 'site engineer');

// The three reports, keyed by the name their route uses. Group JIDs are read
// lazily so an env change lands without a rebuild; the fallbacks are the
// groups actually in use today (same pattern as INVENTORY_NOTIFY).
// The department lists mirror deptToFormType() in
// app/daily-task/DailyTaskClient.jsx — whoever fills a form is whoever shows
// up in that form's report.
export const REPORTS = {
  design: {
    label: 'design',
    group: () => process.env.DESIGN_GROUP_ID || '918050005533-1568964481@g.us',
    matches: deptMatcher(['designer', 'design'], 'design'),
    buildMessage: designDailyReportMessage,
  },
  // Hyderabad sales group: Hyderabad salesmen + all CRM. Bangalore salesmen
  // are carved out into their own group below — their reports must NOT land
  // here any more.
  // The "not filled" nudge in either sales group names sales persons only —
  // CRM reports still post to the Hyderabad group, but CRM users are never
  // called out for not filling.
  sales: {
    label: 'sales',
    group: () => process.env.SALES_GROUP_ID || '120363423282772712@g.us',
    matches: (dept, branch) =>
      salesFamily(dept) && (isCrm(dept) || !isBlrBranch(branch)),
    remindMatches: (dept, branch) =>
      salesFamily(dept) && !isCrm(dept) && !isBlrBranch(branch),
    buildMessage: salesDailyReportMessage,
  },
  // Bangalore sales group: Bangalore-branch salesmen only, never CRM. No
  // fallback JID on purpose — until SALES_BLR_GROUP_ID is set, this report is
  // held back entirely rather than leaking into the Hyderabad group.
  salesBlr: {
    label: 'sales-bangalore',
    group: () => process.env.SALES_BLR_GROUP_ID || '',
    matches: (dept, branch) =>
      salesFamily(dept) && !isCrm(dept) && isBlrBranch(branch),
    remindMatches: (dept, branch) =>
      salesFamily(dept) && !isCrm(dept) && isBlrBranch(branch),
    buildMessage: salesDailyReportMessage,
  },
  // Site group: anyone from the site family who filled the form gets their
  // report posted, but the "not filled" nudge is for site engineers only —
  // runners and process coordinators must not be called out in that group.
  // (Site engineers are stored as 'SC' by the user form; 'Site Engineer' is
  // the custom-department spelling.)
  site: {
    label: 'site',
    group: () => process.env.SITE_GROUP_ID || '918008000033-1632923065@g.us',
    // Not Bangalore's site team — they have their own group below
    // (17-11-2026: Kiran, Bangalore, was named "not filled" in this one).
    matches: (dept, branch) => siteFamily(dept) && !isBlrBranch(branch),
    remindMatches: (dept, branch) => siteEngineer(dept) && !isBlrBranch(branch),
    buildMessage: siteDailyReportMessage,
  },
  // Bangalore site group. Same as salesBlr: no fallback JID — until
  // SITE_BLR_GROUP_ID is set this report is held back rather than posted
  // into the Hyderabad group.
  siteBlr: {
    label: 'site-bangalore',
    group: () => process.env.SITE_BLR_GROUP_ID || '',
    matches: (dept, branch) => siteFamily(dept) && isBlrBranch(branch),
    remindMatches: (dept, branch) => siteEngineer(dept) && isBlrBranch(branch),
    buildMessage: siteDailyReportMessage,
  },
};

// Every column a report message might want, in the camelCase the message
// builders in lib/whatsapp.js use. Exported for the EA report route, which
// builds one combined message instead of going through sendDailyReport.
export function toEntry(r) {
  return {
    client: r.client, clientNumber: r.client_number, orderNumber: r.order_number,
    areaName: r.area_name, taskType: r.task_type, description: r.description,
    software: r.software, revision: r.revision,
    siteLocation: r.site_location, purposeOfVisit: r.purpose_of_visit,
    checksType: r.checks_type, kmsTravelled: r.kms_travelled,
    minutes: r.minutes, branch: r.branch,
    arcName: r.arc_name, arcPhone: r.arc_phone, oldNewClient: r.old_new_client,
    noOfVisits: r.no_of_visits, remarks: r.remarks,
    orderValue: r.order_value, advPaid: r.adv_paid, balance: r.balance,
    modeOfPay: r.mode_of_pay, executive: r.executive,
    tillDateReceived: r.till_date_received, balanceTarget: r.balance_target,
    receivedToday: r.received_today, doer: r.doer,
  };
}

// What a Payments row brought in on its day. Rows written before the Recd
// Today column existed (2026-09-17) recorded that as Adv Paid, so a blank /
// missing value falls back to Adv Paid; a saved 0 is a real 0. Accepts a
// raw daily_tasks row or a toEntry() entry.
export function receivedAmount(r) {
  const v = r.received_today ?? r.receivedToday;
  if (v === undefined || v === null || String(v).trim() === '') return Number(r.adv_paid ?? r.advPaid) || 0;
  return Number(v) || 0;
}

// A row that brought money in: the EA's Payments form, or a Sales person's
// own Daily Task row of type "Collection" with its amount (14-12-2026: "sales
// wale task mein hi collection aur kitne rupees daal dein, sales report
// alag se na bharna pade"). Hyderabad's only — the Payments report, its
// month target and the EA report are Hyderabad's.
export function isPaymentRow(r) {
  if (r.department === 'Sales Payment') return true;
  const type = r.task_type ?? r.taskType;
  return r.department === 'Sales' && /^collection$/i.test(String(type || '').trim())
    && !/bangalore|bengaluru/i.test(String(r.branch || ''));
}

// The same payment entered twice — by the EA on the Payments form and by
// the sales person as a Collection — counts once: same day, same order no.
// and same amount received. The EA's row is kept (it has the order value).
export function dedupePayments(rows) {
  const seen = new Set();
  const key = (r) => {
    const order = String(r.order_number ?? r.orderNumber ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const day = String(r.entry_date ?? '').slice(0, 10);
    return order ? `${day}|${order}|${receivedAmount(r)}` : null;
  };
  const sorted = rows.slice().sort((a, b) => (a.department === 'Sales Payment' ? 0 : 1) - (b.department === 'Sales Payment' ? 0 : 1));
  const keep = new Set();
  for (const r of sorted) {
    const k = key(r);
    if (k && seen.has(k)) continue;
    if (k) seen.add(k);
    keep.add(r);
  }
  return rows.filter((r) => keep.has(r));
}

// A Sales "Collection" row as a Payments table entry.
export function collectionToPayment(e) {
  if (e.taskType && /^collection$/i.test(e.taskType) && !e.executive) {
    return { ...e, executive: e.doer || '', description: e.description || 'Collection' };
  }
  return e;
}

// Unguessable signature for the public EA-report PDF link — the PDF route is
// fetched by Maytapi with no auth header (same situation as the quotation
// PDF), so the link itself carries proof it came from us.
export function eaReportSig(date) {
  const secret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET || 'ea-report';
  return crypto.createHmac('sha256', secret).update(`ea-report:${date}`).digest('hex').slice(0, 32);
}

// Month's Sales Payment position, the three footer lines of the office
// Excel: TOTAL (the day's Adv Paid), TILL DATE RECD TOTAL (this month's
// received so far) and BALANCE TARGET (monthly target − received). Used by
// the EA report PDF and by the /api/daily-tasks/sales-target route the
// Payments form reads and writes.
//
// Till-date received = opening + the day's receipt (receivedAmount: Recd
// Today, or Adv Paid on older rows) summed across the month's Sales Payment
// rows. The opening is what the month had already received before
// entries moved from the Excel into the app (app_config
// sales_opening_<YYYY-MM>, typed on the Payments form as "Received before
// app"); OPENING_DEFAULTS seeds the month the app went live and applies only
// until someone saves a value for that month.
//
// The target (app_config sales_target_<YYYY-MM>) carries forward: a month
// with no target of its own uses the most recent earlier month's, so nobody
// has to re-type it on the 1st. `targetFrom` says which month it came from;
// `carried` is true when it is not this month's own.
//
// SUM()/GROUP BY aren't in the Sheets SQL subset, so the aggregation itself
// still runs in JS — but the row range read from daily_tasks doesn't need to
// be the whole table: entry_date >= start AND <= end narrows it to the target
// month (widened by one day on either side only in the rare case `date`
// falls outside `month`, which never loses a row either side of that range).
const OPENING_DEFAULTS = {
  // Excel TILL DATE RECD TOTAL was 65,36,583 on 12-09-2026 while the app
  // held 17,66,687 of it — the difference is what came in before the app.
  '2026-09': 4769896,
};

function prevMonth(m) {
  const [y, mm] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mm - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export async function salesMonthSummary(month = istDateStr().slice(0, 7), date = istDateStr()) {
  await ensureSchema();
  const [y, mm] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(new Date(Date.UTC(y, mm, 0)).getUTCDate()).padStart(2, '0')}`;
  const rangeStart = date < monthStart ? date : monthStart;
  const rangeEnd = date > monthEnd ? date : monthEnd;
  const [all] = await pool.query(
    'SELECT entry_date, department, task_type, branch, order_number, adv_paid, received_today FROM daily_tasks WHERE entry_date >= ? AND entry_date <= ?',
    [rangeStart, rangeEnd]
  );
  const sum = (rows) => rows.reduce((s, r) => s + receivedAmount(r), 0);
  const pay = dedupePayments((all || []).filter(isPaymentRow));
  const entered = sum(pay.filter((r) => String(r.entry_date || '').slice(0, 7) === month));
  const today   = sum(pay.filter((r) => String(r.entry_date || '').slice(0, 10) === date));

  const [cfg] = await pool.query('SELECT `key`, `value` FROM app_config');
  const get = (k) => (cfg || []).find((c) => c.key === k)?.value;

  const openingRaw = get(`sales_opening_${month}`);
  const opening = openingRaw !== undefined && openingRaw !== null && String(openingRaw) !== ''
    ? (Number(openingRaw) || 0)
    : (OPENING_DEFAULTS[month] || 0);

  let target = 0, targetFrom = null;
  for (let i = 0, m = month; i < 24; i++, m = prevMonth(m)) {
    const v = Number(get(`sales_target_${m}`)) || 0;
    if (v > 0) { target = v; targetFrom = m; break; }
  }

  const received = opening + entered;
  return {
    month, date, today, entered, opening, received,
    target, targetFrom, carried: !!targetFrom && targetFrom !== month,
    balanceTarget: target - received,
  };
}

// Reads today's rows once and sends one report. Returns plain data (no
// Response) so the combined route can run all three off a single request.
async function sendDailyReport(
  { label, group, matches, remindMatches, buildMessage }, rows, users) {
  const to = group();
  const today = istDateStr();

  // A report whose group is not configured yet (salesBlr until its JID
  // arrives) is skipped outright — better no message than the wrong group.
  if (!to) {
    return {
      report: label, date: today, group: null,
      skipped: 'group not configured', people: 0, sent: 0, results: [],
      notFilled: 0, notFilledSent: 0, notFilledResults: [],
    };
  }

  const mine = rows
    .filter((r) => matches(r.department, r.branch))
    .sort((a, b) => String(a.doer || '').localeCompare(String(b.doer || ''))
      || String(a.created_at || '').localeCompare(String(b.created_at || '')));

  // Group today's rows by person — each row becomes one numbered client
  // block in that person's message.
  const byDoer = {};
  for (const r of mine) {
    const name = (r.doer || '').trim();
    if (!name) continue;
    (byDoer[name] = byDoer[name] || []).push(toEntry(r));
  }

  const results = [];
  for (const [name, tasks] of Object.entries(byDoer)) {
    const r = await sendWhatsApp(to, buildMessage(name, tasks));
    results.push({ name, tasks: tasks.length, ok: !!r.ok, reason: r.reason || r.error });
  }

  // Anyone in the department who has not filled anything today gets their own
  // separate "not filled" message — same group, but its own message per
  // person rather than folded into the report above. A report can narrow who
  // gets nudged (remindMatches) without narrowing whose reports are posted.
  const shouldRemind = remindMatches || matches;
  const filled = new Set(Object.keys(byDoer).map((n) => n.toLowerCase()));
  const notFilledResults = [];
  for (const u of users) {
    if (!shouldRemind(u.department, u.branch)) continue;
    const name = (u.name || '').trim();
    if (!name || filled.has(name.toLowerCase())) continue;
    const r = await sendWhatsApp(to, dailyReportNotFilledMessage(name));
    notFilledResults.push({ name, ok: !!r.ok, reason: r.reason || r.error });
  }

  return {
    report: label, date: today, group: to,
    people: results.length, sent: results.filter((r) => r.ok).length, results,
    notFilled: notFilledResults.length,
    notFilledSent: notFilledResults.filter((r) => r.ok).length, notFilledResults,
  };
}

// Today's daily_tasks rows plus the user list — fetched once and shared by
// however many reports a request runs.
//
// entry_date is a plain DATE column (YYYY-MM-DD, same format istDateStr()
// returns), so an exact `WHERE entry_date = ?` works on both engines — no
// DATE()/LIKE needed (those aren't supported by the Sheets SQL subset, but
// this isn't one of them; app/api/daily-tasks/route.js already filters the
// same column the same way). daily_tasks is the fastest-growing table in the
// app (every employee logs rows daily) and this runs off a cron up to 5x/day,
// so the old unbounded `SELECT *` — every row ever submitted, pre_install_image
// blobs included — got more expensive every single day.
async function loadToday() {
  await ensureSchema();
  const today = istDateStr();
  const [rows] = await pool.query('SELECT * FROM daily_tasks WHERE entry_date = ?', [today]);
  const [users] = await pool.query('SELECT name, department, branch FROM users');
  return { rows: rows || [], users: users || [] };
}

/* ── all four reports, once a day ──────────────────────────────────────── */

export const DAILY_REPORTS_SENT_KEY = 'daily_reports_sent';
const ALL_REPORTS = () => [REPORTS.design, REPORTS.sales, REPORTS.salesBlr, REPORTS.site, REPORTS.siteBlr];

// Has today's batch already gone out (from the scheduler, the cron route, or
// the other PM2 instance)?
export async function dailyReportsSentToday() {
  await ensureSchema();
  const [rows] = await pool.query('SELECT `value` FROM app_config WHERE `key` = ?', [DAILY_REPORTS_SENT_KEY]);
  return String(rows?.[0]?.value || '') === istDateStr();
}

/**
 * Design, sales (HYD + BLR) and site reports into their groups. The day is
 * marked sent BEFORE sending, unlike the EA report: this is one message per
 * person per group, so a retry after a partial failure would repost every
 * report that did go through — a missed message beats a group flooded twice.
 */
export async function sendAllDailyReports() {
  if (!isWhatsappConfigured()) return { ok: false, error: 'WhatsApp not configured' };
  if (istDay() === 0) return { ok: true, skipped: 'Sunday' };
  await ensureSchema();
  const today = istDateStr();
  await pool.query(
    'INSERT INTO app_config (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = ?',
    [DAILY_REPORTS_SENT_KEY, today, today]);
  const { rows, users } = await loadToday();
  const reports = [];
  for (const cfg of ALL_REPORTS()) reports.push(await sendDailyReport(cfg, rows, users));
  return { ok: true, date: today, reports };
}

// Entry point of the per-team cron routes (design-report, sales-report,
// site-report). The day's batch now goes out once, all teams together, so a
// hit on any of them runs that batch — or skips it if the scheduler already
// sent today — rather than reposting one team's reports a second time. Only
// ?force=1 sends just the named team(s), regardless of the day's marker.
export async function runDailyReport(req, configs) {
  const list = Array.isArray(configs) ? configs : [configs];

  const gate = requireCron(req); if (gate) return gate;
  if (new URL(req.url).searchParams.get('force') !== '1') {
    if (await dailyReportsSentToday()) return NextResponse.json({ ok: true, skipped: 'already sent today' });
    const r = await sendAllDailyReports();
    return NextResponse.json(r, { status: r.ok ? 200 : 400 });
  }
  if (!isWhatsappConfigured())
    return NextResponse.json({ error: 'WhatsApp not configured' }, { status: 400 });

  if (istDay() === 0)
    return NextResponse.json({ ok: true, skipped: 'Sunday' });

  const { rows, users } = await loadToday();
  const reports = [];
  for (const cfg of list) reports.push(await sendDailyReport(cfg, rows, users));

  // A single-report route keeps its original flat response shape.
  return NextResponse.json(reports.length === 1
    ? reports[0]
    : { date: istDateStr(), reports });
}
