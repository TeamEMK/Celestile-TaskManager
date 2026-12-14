import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/api';
import { fmtDMY } from '@/lib/dates';
import { misSummary, misEmployeeTasks } from '@/lib/misReport';

export const maxDuration = 30;

// GET /api/mis?start&end&type=All MIS|Delegation MIS|FMS MIS|Checklist MIS
//   → { rows: per-employee totals + type-wise parts, summary, period, types }
// …&employee=<name>
//   → { tasks: that employee's task rows (in range + next week's plan) }
export async function GET(req) {
  const gate = await requireUser(); if (gate) return gate;
  const url      = new URL(req.url);
  const start    = url.searchParams.get('start');
  const end      = url.searchParams.get('end');
  const type     = url.searchParams.get('type') || 'All MIS';
  const employee = url.searchParams.get('employee');

  if (!start || !end || start > end)
    return NextResponse.json({ error: 'A start date on or before the end date is required' }, { status: 400 });

  try {
    if (employee) {
      const tasks = await misEmployeeTasks(start, end, type, employee);
      return NextResponse.json({ tasks });
    }
    const { rows, summary, types } = await misSummary(start, end, type);
    return NextResponse.json({ rows, summary, types, period: `${fmtDMY(start)} – ${fmtDMY(end)}` });
  } catch (err) {
    console.error('[MIS API]', err.message);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
