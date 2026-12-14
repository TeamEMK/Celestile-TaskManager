/**
 * Walk-ins for the EA evening report, straight from the Enquiry Management
 * FMS (04-12-2026, Vivek sir: "walk-in report yahan se fill na karke,
 * Enquiry Management System mein walk-in se direct report aa jaaye").
 *
 * Every enquiry whose Source Type is Walk-in, entered on that IST day, as a
 * Walk-in row of the report (same shape as lib/dailyReport.js toEntry), with
 * the Sales Executive the form named. Read-only; a sheet hiccup only means
 * the report shows the Daily Task walk-ins alone.
 */
import { fetchRange } from '@/lib/fmsSheet';

const SHEET = '1_jqarJXZUwZ4pQHcr51KUPnKek3vPWd1QI-P8z1ChNM';
const TAB = 'Enquiry Management FMS';
const HEADER_ROW = 6;

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// "04/12/2026 15:31:22" → "2026-12-04"
function isoDay(v) {
  const m = String(v ?? '').trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
}

async function readEnquiries() {
  let rows;
  try { rows = await fetchRange(SHEET, `${TAB}!A:BA`); } catch (e) {
    console.error('[enquiry walk-ins]', e.message);
    return null;
  }
  const h = (rows[HEADER_ROW - 1] || []).map(norm);
  const at = (re) => h.findIndex((x) => re.test(x));
  const col = {
    ts: at(/^timestamp$/), name: at(/^full name$/), phone: at(/^phone$/), source: at(/^source type$/),
    arc: at(/^architect name/), arcPhone: at(/^architect phone/), project: at(/^project type$/),
    location: at(/^area \/ location$/), city: at(/^city$/), type: at(/^type$/), message: at(/^message$/),
    exec: at(/^sales person name$/), lead: at(/^(lead|enquiry) ?(id|no)/),
  };
  if (col.ts < 0 || col.source < 0) return null;
  const v = (r, k) => (col[k] >= 0 ? String(r[col[k]] ?? '').trim() : '');
  return { rows: rows.slice(HEADER_ROW).filter((r) => v(r, 'ts')), v };
}

// A lead id names its branch: HE- Hyderabad, BE- Bangalore.
export function enquiryBranch(leadId) {
  if (/^HE/i.test(leadId || '')) return 'Hyderabad';
  if (/^BE/i.test(leadId || '')) return 'Bangalore';
  return '';
}

/**
 * Every enquiry entered on that IST day, any source (14-12-2026: "sirf
 * walk-in nahi, jitni bhi enquiry aaye poore ka report jaaye — Hyderabad,
 * Bangalore alag alag aur total").
 */
export async function enquiriesOn(dateIso) {
  const t = await readEnquiries();
  if (!t) return [];
  const { rows, v } = t;
  return rows.filter((r) => isoDay(v(r, 'ts')) === dateIso).map((r) => ({
    leadId: v(r, 'lead'), branch: enquiryBranch(v(r, 'lead')),
    client: v(r, 'name'), clientNumber: v(r, 'phone'), source: v(r, 'source'),
    type: v(r, 'type'), project: v(r, 'project'),
    location: [v(r, 'location'), v(r, 'city')].filter(Boolean).join(', '),
    executive: v(r, 'exec'),
  }));
}

export async function enquiryWalkinsOn(dateIso) {
  const t = await readEnquiries();
  if (!t) return [];
  const { rows, v } = t;
  // Hyderabad walk-ins only (08-12-2026: the EA report is Hyderabad's) — a
  // lead id names its branch (HE- / BE-); one without an id is kept.
  const hyd = (r) => !v(r, 'lead') || /^HE/i.test(v(r, 'lead'));
  return rows
    .filter((r) => /walk/i.test(v(r, 'source')) && isoDay(v(r, 'ts')) === dateIso && hyd(r))
    .map((r) => ({
      client: v(r, 'name'), clientNumber: v(r, 'phone'),
      arcName: v(r, 'arc'), arcPhone: v(r, 'arcPhone'),
      oldNewClient: 'New (Enquiry)', noOfVisits: '',
      description: [v(r, 'type'), v(r, 'project'), v(r, 'location')].filter(Boolean).join(' · '),
      remarks: [v(r, 'lead'), v(r, 'message')].filter(Boolean).join(' — '),
      executive: v(r, 'exec'),
    }));
}

const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);

/**
 * The report's walk-in list: Enquiry walk-ins plus the Daily Task walk-ins
 * that are not the same client again (14-12-2026: the team was entering a
 * walk-in in Enquiry AND in the Daily Task form, and it showed twice).
 * Same client = same phone (last 10 digits) or, with no phone, same name.
 */
export function mergeWalkins(dailyTask, fromEnquiry) {
  const phones = new Set(fromEnquiry.map((e) => phoneKey(e.clientNumber)).filter((k) => k.length === 10));
  const names = new Set(fromEnquiry.map((e) => norm(e.client)).filter(Boolean));
  const extra = dailyTask.filter((e) => {
    const k = phoneKey(e.clientNumber);
    return k.length === 10 ? !phones.has(k) : !names.has(norm(e.client));
  });
  return [...fromEnquiry, ...extra];
}
