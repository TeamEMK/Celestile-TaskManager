import { NextResponse } from 'next/server';
import { requireAccess } from '@/lib/api';
import { getFmsSheet, getIntakeFields, effectiveIntakeSheet, fetchRange } from '@/lib/fmsSheet';
import { normalizeOrderNumber } from '@/lib/orderNumber';

/**
 * "Same order number / same phone → baaki details pehle wali entry se le lo,
 * sirf Area Name aur Value nayi" (04-12-2026, CRM Hyd FMS: one entry per area
 * of an order). GET ?col=<letter>&value=<typed> → the latest earlier entry
 * with that value in that column: { row, values: { <col letter>: value } }
 * for the form's own columns. The form fills only boxes still empty and
 * never the area / value / timestamp / file ones.
 *
 * Read-only and advisory: nothing found → { row: null }.
 */
const colIdx = (letter) => [...String(letter || '').toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const digits = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);

export async function GET(req, { params }) {
  const gate = await requireAccess('fms-intake'); if (gate) return gate;
  try {
    const { id } = await params;
    const url = new URL(req.url);
    const col = String(url.searchParams.get('col') || '').toUpperCase();
    const typed = String(url.searchParams.get('value') || '').trim();
    if (!/^[A-Z]{1,3}$/.test(col) || !typed) return NextResponse.json({ row: null });
    const sheet = await getFmsSheet(id);
    if (!sheet) return NextResponse.json({ error: 'FMS not found' }, { status: 404 });
    // CRM flows only for now — a Factory form's per-area SFT / technology
    // must not be copied from another area's entry.
    if (!/crm/i.test(String(sheet.fms_name || ''))) return NextResponse.json({ row: null });
    const fields = await getIntakeFields(id);
    const t = effectiveIntakeSheet(sheet);
    const rows = await fetchRange(t.sheet_id, `${t.sheet_name}!A:BZ`);
    const hr = parseInt(t.header_row) || 1;
    const ci = colIdx(col);
    // Order numbers compare cleaned (H 1774 = H1774), phones by their last ten digits.
    const isPhone = /\d{6,}/.test(typed.replace(/\D/g, '')) && !/^[A-Za-z]/.test(typed);
    const key = isPhone ? digits(typed) : normalizeOrderNumber(typed);
    if (!key) return NextResponse.json({ row: null });
    let hit = -1;
    rows.forEach((r, i) => {
      if (i < hr) return;
      const v = r[ci];
      if (v && (isPhone ? digits(v) === key : normalizeOrderNumber(v) === key)) hit = i;
    });
    if (hit < 0) return NextResponse.json({ row: null });
    const r = rows[hit];
    const values = {};
    for (const f of fields) {
      const c = String(f.col_letter || '').toUpperCase();
      const v = String(r[colIdx(c)] ?? '').trim();
      if (c && v) values[c] = v;
    }
    return NextResponse.json({ row: hit + 1, values });
  } catch (err) {
    // A failed lookup just means nothing is filled in for them.
    console.error('[intake prefill]', err.message);
    return NextResponse.json({ row: null });
  }
}
