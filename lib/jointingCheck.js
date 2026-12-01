/**
 * Jointing excess check (01-12-2026, Vivek sir): "required ke 10% se zyada
 * bada piece use karte hai to WhatsApp pe msg chahiye — 10 sft chahiye aur
 * 12 sft ka lot use karte hai to". Limit raised to 30% the same day.
 *
 * Required = the SFT the Factory O2D sheet has for that order + area (summed
 * over its rows). Taken = the slabs held for that order + area in the stock
 * register (Blocked / Step 2 / Used); a slab already cut counts its cut size.
 * More than EXCESS_LIMIT (30%) over → a QC alert (logged per order, like the checklists) to
 * "Jointing Excess" — the "Stone blocking for joining" group by default,
 * changeable on FMS → QC Alerts → WhatsApp Groups.
 *
 * Best-effort everywhere: the blocking / Step 2 is already saved when this
 * runs, and a sheet hiccup only means no alert.
 */
import { fetchRange } from '@/lib/fmsSheet';
import { findByOrder } from '@/lib/imsSheet';
import { raiseQcAlert } from '@/lib/qcAlerts';
import { filterByArea } from '@/lib/areaMatch';

const O2D_SHEET = '1-WAv9-TD7pPDiNEHMVERUM2Rn1zvoM8eBEes7lV6rOE';
const O2D_TAB = 'Factory_Order_FMS';
const HEADER_ROW = 6;
// 30% (01-12-2026: 10% flagged nearly every order — "30% kr do").
export const EXCESS_LIMIT = 0.30;

const num = (v) => parseFloat(String(v ?? '').replace(/[^\d.]/g, '')) || 0;
const round = (n) => Math.round(n * 100) / 100;

// SFT one slab takes: its cut size when it was cut, else the whole slab.
function slabSft(s) {
  if (String(s.cutting || '').toLowerCase() === 'yes' && num(s.cuttingSizeL) && num(s.cuttingSizeW)) {
    return (num(s.cuttingSizeL) * num(s.cuttingSizeW)) / 144;
  }
  return num(s.sft) || (num(s.sizeL) * num(s.sizeW)) / 144;
}

async function requiredSft(orderNo, area) {
  const rows = await fetchRange(O2D_SHEET, `${O2D_TAB}!A:G`);
  const h = rows[HEADER_ROW - 1] || [];
  const oi = h.findIndex((x) => /order\s*no/i.test(String(x || '')));
  const ai = h.findIndex((x) => /^\s*area\s*$/i.test(String(x || '')));
  const si = h.findIndex((x) => /^\s*sft\s*$/i.test(String(x || '')));
  if (oi < 0 || ai < 0 || si < 0) return 0;
  const key = String(orderNo).trim().toUpperCase();
  const ofOrder = rows.slice(HEADER_ROW).filter((r) => String(r[oi] || '').trim().toUpperCase() === key);
  return filterByArea(ofOrder, area, (r) => r[ai]).reduce((a, r) => a + num(r[si]), 0);
}

/**
 * pairs: [{ orderNo, area }] just blocked / used. Returns the alerts raised.
 */
export async function checkJointingExcess(pairs, { source = 'Blocking for Jointing', raisedBy = '', raisedById = null } = {}) {
  const seen = new Set();
  const out = [];
  for (const { orderNo, area } of pairs || []) {
    const o = String(orderNo || '').trim();
    const a = String(area || '').trim();
    const k = `${o.toUpperCase()}|${a.toUpperCase()}`;
    if (!o || !a || seen.has(k)) continue;
    seen.add(k);
    try {
      const need = await requiredSft(o, a);
      if (!need) continue;
      const held = filterByArea(
        (await findByOrder(o)).filter((s) => ['Blocked', 'Step2', 'Used'].includes(String(s.status))),
        a,
      );
      const taken = held.reduce((t, s) => t + slabSft(s), 0);
      if (taken <= need * (1 + EXCESS_LIMIT)) continue;
      const over = Math.round(((taken - need) / need) * 100);
      const materials = [...new Set(held.map((s) => [s.material, s.thickness].filter(Boolean).join(' ')).filter(Boolean))].join(', ');
      const res = await raiseQcAlert({
        source, stepName: 'Jointing — material vs required SFT',
        orderNo: o, area: a, material: materials,
        check: `Material ${over}% more than required (limit ${Math.round(EXCESS_LIMIT * 100)}%)`,
        answer: `${round(taken)} SFT taken for ${round(need)} SFT required`,
        note: held.map((s) => `Slab ${s.slab || '-'}: ${round(slabSft(s))} SFT`).join(' · '),
        to: 'Jointing Excess', raisedBy, raisedById,
      });
      out.push({ orderNo: o, area: a, need: round(need), taken: round(taken), ...res });
    } catch (e) {
      console.error('[jointing check]', o, a, e.message);
    }
  }
  return out;
}
