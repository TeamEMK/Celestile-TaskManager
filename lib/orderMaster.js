/**
 * Order Master — one record per order, typed once (14-12-2026: "order number
 * ka master data bnao, ek jagah data dala, fir kahin bhi mobile number ya
 * order number dala to common data aa jaaye").
 *
 * Filled three ways:
 *  - by hand on the Order Master page (/order-master)
 *  - from any FMS intake form that carries an order no. (CRM Hyd FMS, Factory
 *    O2D …) — only boxes the master still has empty, never over what
 *    someone typed on the master
 *  - one-off import of the orders already in the CRM FMS and Daily Tasks
 *
 * lib/clientLookup.js reads it first, so the master's spelling wins
 * everywhere a phone or an order no. is typed.
 */
import { pool, ensureSchema } from '@/lib/db';
import { newId } from '@/lib/ids';
import { normalizeOrderNumber, isValidOrderNumber } from '@/lib/orderNumber';
import { fetchRange } from '@/lib/fmsSheet';

export const MASTER_FIELDS = [
  'order_number', 'client_name', 'phone', 'alt_phone', 'email', 'architect_name', 'architect_phone',
  'site_address', 'city', 'branch', 'executive', 'crm', 'order_value', 'lead_id', 'notes',
];

export const phoneKey = (v) => {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};

const nowStr = () => {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
};

// Order no. → its branch: H… Hyderabad, B… Bangalore (HD/BD display too).
export function branchOfOrder(order) {
  const o = normalizeOrderNumber(order);
  if (/^H/.test(o)) return 'Hyderabad';
  if (/^B/.test(o)) return 'Bangalore';
  return '';
}

// A form box's label → the master field it holds ('' = none). Shared by the
// intake hook here and the intake prefill (fill the form from the master).
export function masterFieldForLabel(label, fieldType = '') {
  const l = String(label || '');
  if (/order\s*(no|number|#)/i.test(l)) return 'order_number';
  if (/arc(hitect)?\.?\s*(phone|mobile|no)/i.test(l)) return 'architect_phone';
  if (/arc(hitect)?\.?\s*name|^\s*architect\s*$/i.test(l)) return 'architect_name';
  if (/alt(ernate)?\s*(phone|mobile|no)/i.test(l)) return 'alt_phone';
  if (/phone|mobile|contact\s*no|whatsapp/i.test(l)) return 'phone';
  if (/client\s*name|full\s*name|customer\s*name|^\s*name\s*$/i.test(l)) return 'client_name';
  if (/e-?mail/i.test(l)) return 'email';
  if (/site\s*address|address|location/i.test(l) && !/area\s*name/i.test(l)) return 'site_address';
  if (/^\s*city\s*$/i.test(l)) return 'city';
  if (/^\s*crm\s*$/i.test(l)) return 'crm';
  if (/executive|sales\s*person/i.test(l) && !/filler/i.test(l)) return 'executive';
  if (/order\s*value/i.test(l)) return 'order_value';
  if (/^\s*(lead|enquiry)\s*(id|no)/i.test(l)) return 'lead_id';
  if (/^\s*branch\s*$/i.test(l) && fieldType !== 'upload') return 'branch';
  return '';
}

export async function listMaster() {
  await ensureSchema();
  const [rows] = await pool.query('SELECT * FROM order_master');
  return (rows || []).sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
}

/** { order?, phone? } → the master record, or null. */
export async function findMaster({ order = '', phone = '' } = {}) {
  const o = normalizeOrderNumber(order), p = phoneKey(phone);
  if (!o && !p) return null;
  const rows = await listMaster();
  if (o) {
    const hit = rows.find((r) => normalizeOrderNumber(r.order_number) === o);
    if (hit) return hit;
  }
  if (p) {
    // A client with several orders → their latest one.
    const hit = rows.find((r) => phoneKey(r.phone) === p || phoneKey(r.alt_phone) === p);
    if (hit) return hit;
  }
  return null;
}

const clean = (k, v) => {
  const s = String(v ?? '').trim();
  if (k === 'order_number') return normalizeOrderNumber(s);
  if (k === 'order_value' && /^0+(\.0+)?$/.test(s)) return '';
  return s;
};

/**
 * Insert or update one order. `onlyEmpty` (the form hook, the import): fill
 * only what the master has blank. Returns { id, created, changed }.
 */
export async function upsertMaster(data, { by = '', source = '', onlyEmpty = false } = {}) {
  await ensureSchema();
  const order = clean('order_number', data.order_number);
  if (!order || !isValidOrderNumber(order)) throw new Error('A valid order number is required');
  const rec = Object.fromEntries(MASTER_FIELDS.map((k) => [k, clean(k, data[k])]));
  rec.order_number = order;
  if (!rec.branch) rec.branch = branchOfOrder(order);

  const existing = await findMaster({ order });
  if (!existing) {
    const id = newId('OM');
    const cols = ['id', ...MASTER_FIELDS, 'source', 'created_at', 'updated_at', 'updated_by'];
    const vals = [id, ...MASTER_FIELDS.map((k) => rec[k] || ''), source, nowStr(), nowStr(), by];
    await pool.query(`INSERT INTO order_master (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
    return { id, created: true, changed: true };
  }
  const set = {};
  for (const k of MASTER_FIELDS) {
    if (k === 'order_number') continue;
    const now = String(existing[k] ?? '').trim();
    if (onlyEmpty ? (!now && rec[k]) : (rec[k] !== now && (k in data))) set[k] = rec[k];
  }
  if (!Object.keys(set).length) return { id: existing.id, created: false, changed: false };
  const keys = Object.keys(set);
  await pool.query(
    `UPDATE order_master SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ?, updated_by = ? WHERE id = ?`,
    [...keys.map((k) => set[k]), nowStr(), by, existing.id]);
  return { id: existing.id, created: false, changed: true };
}

export async function deleteMaster(id) {
  await ensureSchema();
  await pool.query('DELETE FROM order_master WHERE id = ?', [id]);
}

/** An FMS intake form was saved: remember its order's common details. */
export async function rememberFromIntake(fields, values, { by = '', fmsName = '' } = {}) {
  const data = {};
  for (const f of fields || []) {
    const k = masterFieldForLabel(f.field_label, f.field_type);
    const v = String(values?.[f.id] ?? '').trim();
    if (!k || !v || data[k]) continue;
    data[k] = v;
  }
  if (!data.order_number || !isValidOrderNumber(data.order_number)) return null;
  return upsertMaster(data, { by, source: fmsName || 'FMS form', onlyEmpty: true });
}

/**
 * One-off fill from what is already in the system: the CRM Hyd FMS form,
 * the Factory O2D order form and Daily Task rows that carry an order no.
 * Never overwrites.
 */
export async function importIntoMaster({ by = '' } = {}) {
  const found = new Map(); // order → data
  const add = (d, source) => {
    const o = normalizeOrderNumber(d.order_number);
    if (!o || !isValidOrderNumber(o)) return;
    const cur = found.get(o) || { order_number: o, __source: source };
    for (const [k, v] of Object.entries(d)) {
      const s = String(v ?? '').trim();
      if (s && !/^0+(\.0+)?$/.test(s) && !cur[k]) cur[k] = s;
    }
    found.set(o, cur);
  };

  // CRM Hyd FMS form columns, newest row first so its values win.
  try {
    const rows = await fetchRange('12Xw2M66G6G0InsXXkwjH8ixRqimIyGMVqSPlR4Gb9y8', 'FMS!A:R');
    const h = (rows[5] || []).map((x) => String(x || '').trim());
    const map = h.map((label) => masterFieldForLabel(label));
    rows.slice(6).reverse().forEach((r) => {
      const d = {};
      map.forEach((k, i) => { if (k && !d[k] && String(r[i] ?? '').trim()) d[k] = r[i]; });
      add(d, 'CRM FMS');
    });
  } catch (e) { console.error('[order master import] CRM:', e.message); }

  // Factory O2D order form ("Live form", header row 1): order no., client,
  // executive.
  try {
    const rows = await fetchRange('1-WAv9-TD7pPDiNEHMVERUM2Rn1zvoM8eBEes7lV6rOE', 'Live form!A:H');
    const map = (rows[0] || []).map((label) => masterFieldForLabel(label));
    rows.slice(1).reverse().forEach((r) => {
      const d = {};
      map.forEach((k, i) => { if (k && !d[k] && String(r[i] ?? '').trim()) d[k] = r[i]; });
      add(d, 'Factory O2D');
    });
  } catch (e) { console.error('[order master import] Factory:', e.message); }

  // Daily Task rows, newest first.
  await ensureSchema();
  const [dts] = await pool.query(
    'SELECT entry_date, created_at, client, client_number, order_number, arc_name, arc_phone, executive, site_location, order_value, branch FROM daily_tasks');
  (dts || []).filter((r) => String(r.order_number || '').trim())
    .sort((a, b) => String(b.entry_date || b.created_at || '').localeCompare(String(a.entry_date || a.created_at || '')))
    .forEach((r) => add({
      order_number: r.order_number, client_name: r.client, phone: r.client_number,
      architect_name: r.arc_name, architect_phone: r.arc_phone, executive: r.executive,
      site_address: r.site_location, order_value: r.order_value,
    }, 'Daily Task'));

  let created = 0, filled = 0;
  for (const d of found.values()) {
    const { __source, ...data } = d;
    try {
      const r = await upsertMaster(data, { by, source: __source, onlyEmpty: true });
      if (r.created) created++; else if (r.changed) filled++;
    } catch (e) { console.error('[order master import]', d.order_number, e.message); }
  }
  return { orders: found.size, created, filled };
}
