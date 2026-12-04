import { NextResponse } from 'next/server';
import { checkJointingExcess } from '@/lib/jointingCheck';
import { sendBlockingPdf } from '@/lib/blockingPdf';
import { sendWhatsApp, slabBlockedMessage, slabReleasedMessage, isWhatsappConfigured } from '@/lib/whatsapp';
import { requireAccess, currentUser } from '@/lib/api';
import { isValidOrderNumber, normalizeOrderNumber, ORDER_HINT } from '@/lib/orderNumber';
import { maybeUploadToDriveWithLink } from '@/lib/googleDrive';
import { listSlabs, resolveRow, appendSlabs, writeRows, deleteRow, nextLotKey, publicSlab } from '@/lib/imsSheet';

// The slab register lives in the factory's IMS spreadsheet, not in the app's
// own database — the older Apps Script forms still write to it too. See
// lib/imsSheet.js for the layout and the row-identity rules.

// Slab block/release alerts go to the inventory WhatsApp *group*, not a single
// number. formatNumber() passes a …@g.us JID through untouched.
const NOTIFY = () => process.env.INVENTORY_NOTIFY || '120363428784416671@g.us';

// A slab blocked to "SARJAPUR DISPLAY" instead of its order number is
// invisible to Inventory Step 2 and the FMS step that opens it — the doer
// lands on "No slabs for this order" (B507, 29-10-2026). Order numbers are
// normalised (b 507 → B507) and anything that isn't one is refused.
// Returns [value, error].
function checkOrderNo(v) {
  if (v === undefined || v === null || String(v).trim() === '') return [v, null];
  const n = normalizeOrderNumber(v);
  return isValidOrderNumber(n) ? [n, null] : [null, `"${String(v).trim()}" is not an order number. ${ORDER_HINT}`];
}

export async function GET() {
  const gate = await requireAccess('/inventory'); if (gate) return gate;
  try {
    const rows = await listSlabs();
    return NextResponse.json(rows.map(publicSlab));
  } catch (err) {
    console.error('[inventory GET]', err.message);
    return NextResponse.json({ error: 'Failed to load inventory' }, { status: 500 });
  }
}

export async function POST(req) {
  const gate = await requireAccess('/inventory'); if (gate) return gate;
  try {
    const body = await req.json();
    const entries = Array.isArray(body.entries) ? body.entries : [];
    if (!entries.length) return NextResponse.json({ error: 'No entries' }, { status: 400 });

    // One Uniquekey per Inward submission, matching the old form. The client
    // posts in small batches, so it passes the key back for batches 2..n.
    const lotKey = String(body.lotKey || '').trim() || await nextLotKey();
    const createdAt = new Date().toISOString();

    // Photos become shareable Drive links: that is what the sheet has always
    // held, and a cell is capped at 50,000 characters so base64 is not an
    // option here.
    for (const e of entries) {
      const [orderNo, bad] = checkOrderNo(e.orderNo);
      if (bad) return NextResponse.json({ error: bad }, { status: 400 });
      e.orderNo = orderNo;
    }

    const rows = [];
    for (const e of entries) {
      const slabPhoto = await maybeUploadToDriveWithLink(e.slabPhoto, 'slab-photo');
      rows.push({
        createdAt, key: lotKey, slab: e.slab || '', block: e.block || '-',
        material: e.material || '', thickness: e.thickness || '',
        sizeL: e.sizeL || '', sizeW: e.sizeW || '', sft: e.sft || '',
        slabPhoto: slabPhoto || '', status: e.status || 'Available', updatedAt: '',
        orderNo: e.orderNo || '', client: e.client || '', area: e.area || '',
        cutting: e.cutting || '', cuttingReason: e.cuttingReason || '',
        cuttingSizeL: e.cuttingSizeL || '', cuttingSizeW: e.cuttingSizeW || '',
        remarks: e.remarks || '',
      });
    }

    const count = await appendSlabs(rows);
    return NextResponse.json({ ok: true, count, lotKey }, { status: 201 });
  } catch (err) {
    console.error('[inventory POST]', err.message);
    return NextResponse.json({ error: 'Failed to save inventory entries' }, { status: 500 });
  }
}

// Only status/order/client/area move in the multi-select "Add Slabs" path;
// per-slab detail edits (size, photo, …) come through the single-id path.
const BULK_FIELDS = ['status', 'orderNo', 'client', 'area'];
const EDIT_FIELDS = ['slab', 'material', 'thickness', 'sizeL', 'sizeW', 'sft', 'slabPhoto',
  'status', 'orderNo', 'client', 'area', 'remarks'];

async function notifyStatus(prev, next) {
  if (!isWhatsappConfigured()) return;
  try {
    if (prev.status !== 'Blocked' && next.status === 'Blocked') {
      await sendWhatsApp(NOTIFY(), slabBlockedMessage(next));
    } else if (prev.status === 'Blocked' && next.status === 'Available') {
      await sendWhatsApp(NOTIFY(), slabReleasedMessage(next));
    }
  } catch (err) { console.error('[inventory notify]', err.message); }
}

export async function PATCH(req) {
  const gate = await requireAccess('/inventory'); if (gate) return gate;
  try {
    const e = await req.json();
    const [orderNo, bad] = checkOrderNo(e.orderNo);
    if (bad) return NextResponse.json({ error: bad }, { status: 400 });
    if (e.orderNo !== undefined) e.orderNo = orderNo;
    const ids = Array.isArray(e.ids) && e.ids.length ? e.ids : (e.id ? [e.id] : []);
    if (!ids.length) return NextResponse.json({ error: 'id required' }, { status: 400 });

    const fields = Array.isArray(e.ids) && e.ids.length ? BULK_FIELDS : EDIT_FIELDS;
    const updatedAt = new Date().toISOString();

    // Independent row lookups (each a read against the IMS cache) — a bulk
    // status change on dozens of slabs was resolving them one at a time.
    const resolved = await Promise.all(ids.map((id) => resolveRow(id)));
    // Slabs are blocked per area of an order (04-12-2026: "block karte time
    // area bhi dalega") — the form asks for it; this holds any other caller
    // to the same rule.
    if (e.status === 'Blocked' && !String(e.area ?? '').trim()
      && resolved.some((r) => r && r.status !== 'Blocked' && !String(r.area || '').trim())) {
      return NextResponse.json({ error: 'Area is required to block a slab.' }, { status: 400 });
    }

    const updates = [];
    const notify = [];
    for (const cur of resolved) {
      if (!cur) continue;
      const prev = { ...cur };
      const next = { ...cur, updatedAt };
      for (const f of fields) if (e[f] !== undefined && e[f] !== null) next[f] = e[f];
      // A photo edit may arrive as a fresh base64 capture — park it in Drive
      // before it ever reaches a cell. Only ever reachable for a single-id
      // edit (slabPhoto isn't in BULK_FIELDS), so this doesn't repeat.
      if (fields.includes('slabPhoto') && e.slabPhoto !== undefined) {
        next.slabPhoto = await maybeUploadToDriveWithLink(e.slabPhoto, 'slab-photo');
      }
      updates.push({ row: cur.__row, obj: next });
      notify.push([prev, next]);
    }

    if (!updates.length) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    await writeRows(updates);
    // Independent WhatsApp sends (notifyStatus already catches its own
    // errors) — a multi-slab bulk edit was sending these one at a time too.
    await Promise.all(notify.map(([prev, next]) => notifyStatus(prev, next)));
    // Newly blocked for an order: more than 10% over the area's required SFT
    // goes to WhatsApp (lib/jointingCheck.js). Not awaited by the doer's
    // save beyond this point's own errors — it catches them itself.
    const blockedNow = notify.filter(([prev, next]) => next.status === 'Blocked' && prev.status !== 'Blocked' && next.orderNo)
      .map(([, next]) => ({ orderNo: next.orderNo, area: next.area }));
    if (blockedNow.length) {
      const who = await currentUser().catch(() => null);
      // The blocking as a PDF to SKM + Design, one per order + area
      // (lib/blockingPdf.js).
      const groups = new Map();
      for (const [prev, next] of notify) {
        if (next.status !== 'Blocked' || prev.status === 'Blocked' || !next.orderNo) continue;
        const k = `${String(next.orderNo).toUpperCase()}|${String(next.area || '').trim().toUpperCase()}`;
        if (!groups.has(k)) groups.set(k, { orderNo: next.orderNo, client: next.client, area: next.area, slabs: [] });
        groups.get(k).slabs.push(next);
      }
      for (const g of groups.values()) {
        try { await sendBlockingPdf({ ...g, blockedBy: who?.name || '' }); }
        catch (err) { console.error('[blocking pdf]', err.message); }
      }
      await checkJointingExcess(blockedNow, { source: 'Slab blocking', raisedBy: who?.name || '', raisedById: who?.id || null });
    }

    return NextResponse.json({ ok: true, count: updates.length });
  } catch (err) {
    console.error('[inventory PATCH]', err.message);
    return NextResponse.json({ error: 'Failed to update inventory' }, { status: 500 });
  }
}

export async function DELETE(req) {
  const gate = await requireAccess('/inventory'); if (gate) return gate;
  try {
    const id = new URL(req.url).searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 });
    const cur = await resolveRow(id);
    if (!cur) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    await deleteRow(cur.__row);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[inventory DELETE]', err.message);
    return NextResponse.json({ error: 'Failed to delete inventory row' }, { status: 500 });
  }
}
