import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/api';
import { lookupClient } from '@/lib/clientLookup';

export const dynamic = 'force-dynamic';

// GET /api/client-lookup?phone=… | ?order=… → what the system already
// knows about that client (lib/clientLookup.js). Advisory: a failure is
// just "nothing found".
export async function GET(req) {
  const gate = await requireUser(); if (gate) return gate;
  const url = new URL(req.url);
  try {
    return NextResponse.json(await lookupClient({
      phone: url.searchParams.get('phone') || '',
      order: url.searchParams.get('order') || '',
    }));
  } catch (err) {
    console.error('[client lookup]', err.message);
    return NextResponse.json({ found: false });
  }
}
