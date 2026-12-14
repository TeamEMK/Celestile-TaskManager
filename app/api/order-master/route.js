import { NextResponse } from 'next/server';
import { requireAccess, requireAdmin, currentUser } from '@/lib/api';
import { listMaster, upsertMaster, deleteMaster, importIntoMaster } from '@/lib/orderMaster';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// GET → every order in the master, newest first.
export async function GET() {
  const gate = await requireAccess('/order-master'); if (gate) return gate;
  try {
    return NextResponse.json({ rows: await listMaster() });
  } catch (err) {
    console.error('[order master GET]', err.message);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

// POST { ...fields } → add / update by order no.
// POST { action: 'import' } → fill from CRM FMS + Daily Tasks (admin).
export async function POST(req) {
  const gate = await requireAccess('/order-master'); if (gate) return gate;
  try {
    const body = await req.json();
    const user = await currentUser();
    if (body?.action === 'import') {
      const adminGate = await requireAdmin(); if (adminGate) return adminGate;
      return NextResponse.json({ success: true, ...(await importIntoMaster({ by: user?.name || '' })) });
    }
    const r = await upsertMaster(body || {}, { by: user?.name || '', source: 'Order Master' });
    return NextResponse.json({ success: true, ...r });
  } catch (err) {
    const bad = /order number/i.test(err.message);
    if (!bad) console.error('[order master POST]', err.message);
    return NextResponse.json({ error: err.message }, { status: bad ? 400 : 500 });
  }
}

export async function DELETE(req) {
  const gate = await requireAdmin(); if (gate) return gate;
  try {
    const id = new URL(req.url).searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 });
    await deleteMaster(id);
    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
