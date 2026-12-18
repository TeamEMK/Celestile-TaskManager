/**
 * One client, typed once (14-12-2026 review: "order number ya phone number
 * daalte hi baaki sab aa jaaye — supermarket jaisa, number bolo to poori
 * history"). Given a phone or an order number, the details already on
 * record anywhere in the system:
 *
 *  - CRM Hyd FMS form columns (order no., client, phone, architect, executive)
 *  - Enquiry Management (lead: name, phone, architect, location, sales person)
 *  - earlier Daily Task rows (walk-in, payments, sales, site visits)
 *
 * Read-only; the newest record wins per field, the CRM order record first.
 * Sheet reads are cached for a minute — a form fires this per entry, and the
 * Sheets read quota is shared with everything else.
 */
import { pool, ensureSchema } from '@/lib/db';
import { fetchRange } from '@/lib/fmsSheet';
import { normalizeOrderNumber } from '@/lib/orderNumber';
import { findMaster } from '@/lib/orderMaster';

const CRM = { id: '12Xw2M66G6G0InsXXkwjH8ixRqimIyGMVqSPlR4Gb9y8', range: 'FMS!A:R', header: 6, label: 'CRM FMS' };
const ENQ = { id: '1_jqarJXZUwZ4pQHcr51KUPnKek3vPWd1QI-P8z1ChNM', range: 'Enquiry Management FMS!A:BF', header: 6, label: 'Enquiry' };

export const phoneKey = (v) => {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

const cache = new Map();
async function readSheet(src) {
  const hit = cache.get(src.id);
  if (hit && Date.now() - hit.at < 60_000) return hit.rows;
  let rows = [];
  try { rows = await fetchRange(src.id, src.range); } catch (e) {
    console.error(`[client lookup] ${src.label}:`, e.message);
    return hit?.rows || [];
  }
  cache.set(src.id, { at: Date.now(), rows });
  return rows;
}

// Column index by header, first match.
function cols(headers, map) {
  const h = headers.map(norm);
  const out = {};
  for (const [k, re] of Object.entries(map)) out[k] = h.findIndex((x) => re.test(x));
  return out;
}

async function fromMaster({ phone, order }) {
  const m = await findMaster({ order, phone });
  if (!m) return null;
  return {
    source: 'Order Master', client: m.client_name, phone: m.phone, altPhone: m.alt_phone, email: m.email,
    orderNumber: m.order_number, arcName: m.architect_name, arcPhone: m.architect_phone,
    location: [m.site_address, m.city].filter(Boolean).join(', '), siteAddress: m.site_address, city: m.city,
    branch: m.branch, executive: m.executive, crm: m.crm, orderValue: m.order_value, leadId: m.lead_id,
  };
}

async function fromCrm({ phone, order }) {
  const rows = await readSheet(CRM);
  const c = cols(rows[CRM.header - 1] || [], {
    order: /^order\s*(no|number)/, client: /^client\s*name/, phone: /^phone/,
    arc: /^architect\s*name/, arcPhone: /^arc(hitect)?\.?\s*phone/, exec: /^executive/,
    value: /^order\s*value/, area: /^area\s*name/,
  });
  let best = null;
  rows.slice(CRM.header).forEach((r) => {
    const o = c.order >= 0 ? normalizeOrderNumber(r[c.order]) : '';
    const p = c.phone >= 0 ? phoneKey(r[c.phone]) : '';
    if ((order && o === order) || (phone && p === phone)) best = r;
  });
  if (!best) return null;
  const v = (k) => (c[k] >= 0 ? String(best[c[k]] ?? '').trim() : '');
  return {
    source: CRM.label, client: v('client'), phone: v('phone'), orderNumber: v('order'),
    arcName: v('arc'), arcPhone: v('arcPhone'), executive: v('exec'), orderValue: v('value'),
  };
}

async function fromEnquiry({ phone }) {
  if (!phone) return null;
  const rows = await readSheet(ENQ);
  const c = cols(rows[ENQ.header - 1] || [], {
    lead: /^(lead|enquiry)\s*(id|no)/, name: /^full\s*name$/, phone: /^phone$/,
    arc: /^architect\s*name/, arcPhone: /^architect\s*phone/, location: /^area\s*\/\s*location$/,
    city: /^city$/, exec: /^sales\s*person\s*name$/, project: /^project\s*type$/, source: /^source\s*type$/,
  });
  if (c.phone < 0) return null;
  let best = null;
  rows.slice(ENQ.header).forEach((r) => { if (phoneKey(r[c.phone]) === phone) best = r; });
  if (!best) return null;
  const v = (k) => (c[k] >= 0 ? String(best[c[k]] ?? '').trim() : '');
  return {
    source: `${ENQ.label}${v('lead') ? ` ${v('lead')}` : ''}`, client: v('name'), phone: v('phone'),
    arcName: v('arc'), arcPhone: v('arcPhone'), location: [v('location'), v('city')].filter(Boolean).join(', '),
    executive: v('exec'), project: v('project'), leadSource: v('source'),
  };
}

async function fromDailyTasks({ phone, order }) {
  await ensureSchema();
  const [all] = await pool.query(
    'SELECT entry_date, created_at, client, client_number, order_number, arc_name, arc_phone, executive, site_location, order_value FROM daily_tasks');
  const mine = (all || []).filter((r) => (phone && phoneKey(r.client_number) === phone)
    || (order && normalizeOrderNumber(r.order_number) === order))
    .sort((a, b) => String(a.entry_date || a.created_at || '').localeCompare(String(b.entry_date || b.created_at || '')));
  if (!mine.length) return null;
  // Newest non-empty value per field.
  const pick = (k) => { for (let i = mine.length - 1; i >= 0; i--) { const x = String(mine[i][k] ?? '').trim(); if (x && !/^0+(\.0+)?$/.test(x)) return x; } return ''; };
  return {
    source: 'Daily Task', client: pick('client'), phone: pick('client_number'), orderNumber: pick('order_number'),
    arcName: pick('arc_name'), arcPhone: pick('arc_phone'), executive: pick('executive'),
    location: pick('site_location'), orderValue: pick('order_value'),
  };
}

/**
 * { phone?, order? } → { found, client, phone, orderNumber, arcName, arcPhone,
 *   location, executive, orderValue, project, sources: [..] } — empty fields
 *   left out.
 */
export async function lookupClient({ phone: rawPhone = '', order: rawOrder = '' } = {}) {
  const phone = phoneKey(rawPhone);
  const order = normalizeOrderNumber(rawOrder);
  if (!phone && !order) return { found: false };
  const results = (await Promise.all([
    // The Order Master first — what was typed there wins everywhere.
    fromMaster({ phone, order }).catch(() => null),
    fromCrm({ phone, order }).catch(() => null),
    fromEnquiry({ phone }).catch(() => null),
    fromDailyTasks({ phone, order }).catch(() => null),
  ])).filter(Boolean);
  if (!results.length) return { found: false };
  const out = { found: true, sources: results.map((r) => r.source) };
  for (const r of results) {
    for (const [k, v] of Object.entries(r)) {
      if (k === 'source' || !v || /^0+(\.0+)?$/.test(String(v)) || out[k]) continue;
      out[k] = v;
    }
  }
  // A phone found through the order (or vice versa) can find more — one hop.
  if (order && !phone && out.phone && phoneKey(out.phone)) {
    const more = await fromEnquiry({ phone: phoneKey(out.phone) }).catch(() => null);
    if (more) {
      out.sources.push(more.source);
      for (const [k, v] of Object.entries(more)) if (k !== 'source' && v && !out[k]) out[k] = v;
    }
  }
  return out;
}

/**
 * The areas of one order already on record (18-12-2026, Design O2D's
 * Drawing Request form: "order number dala, koi data nahi aaya" — that form
 * asks only per-area boxes). An order has several areas, so these are
 * offered to pick from, not filled in: the Factory O2D order form (Area,
 * Technology, SFT, Stone Type, Thickness) and the CRM Hyd FMS form (AREA
 * NAME, TECHNOLOGY, TOTAL SFT, PRODUCT). One per area + technology, the
 * newest entry first.
 */
const FACTORY = { id: '1-WAv9-TD7pPDiNEHMVERUM2Rn1zvoM8eBEes7lV6rOE', range: 'Live form!A:U', header: 1, label: 'Factory O2D' };
export async function orderAreas(rawOrder) {
  const order = normalizeOrderNumber(rawOrder);
  if (!order) return [];
  const out = new Map();
  for (const [src, map] of [
    [FACTORY, { order: /^order\s*no/, area: /^area$/, technology: /^technology$/, sft: /^(total\s*)?sft$/, stoneType: /^stone\s*type$/, thickness: /^thickness$/, hod: /^hod$/ }],
    [CRM, { order: /^order\s*(no|number)/, area: /^area\s*name$/, technology: /^technology$/, sft: /^total\s*sft$/, stoneType: /^product$/ }],
  ]) {
    const rows = await readSheet(src).catch(() => []);
    const c = cols(rows[src.header - 1] || [], map);
    if (c.order < 0 || c.area < 0) continue;
    rows.slice(src.header).reverse().forEach((r) => {
      if (normalizeOrderNumber(r[c.order]) !== order) return;
      const v = (k) => (c[k] >= 0 ? String(r[c[k]] ?? '').trim() : '');
      const area = v('area');
      if (!area) return;
      const key = `${norm(area)}|${norm(v('technology'))}`;
      if (out.has(key)) return;
      out.set(key, { area, technology: v('technology'), sft: v('sft'), stoneType: v('stoneType'), thickness: v('thickness'), hod: v('hod'), source: src.label });
    });
  }
  return [...out.values()];
}
