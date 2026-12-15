import { NextResponse } from 'next/server';
import { rememberFromIntake } from '@/lib/orderMaster';
import { sheetAccessMessage } from '@/lib/googleCreds';
import { requireAccess, currentUser } from '@/lib/api';
import { getFmsSheet, getIntakeFields, expandIntakeDeptOptions, submitIntakeRow, effectiveIntakeSheet, isSheetTimeout, getFullSteps, writeStepDone, extractSpreadsheetId, writeCells, fullTimestampIST } from '@/lib/fmsSheet';
import { sendIntakePdf } from '@/lib/intakePdf';
import { notifyEnquiryAssigned } from '@/lib/enquiryAlerts';
import { matchesCondition } from '@/lib/fieldVisibility';

// The FMS's first step is done by the form itself when every required
// field it asks for was filled on the form (same column, non-empty) and the
// form wrote into the FMS's own tab. Returns the step name, or null.
async function completeFirstStepFromIntake({ sheet, fields, values, result, user }) {
  const row = result?.targetRow;
  const target = effectiveIntakeSheet(sheet);
  if (!row || extractSpreadsheetId(target.sheet_id) !== extractSpreadsheetId(sheet.sheet_id)
    || String(target.sheet_name).trim() !== String(sheet.sheet_name).trim()) return null;
  const first = (await getFullSteps(sheet.id)).sort((a, b) => Number(a.step_order) - Number(b.step_order))[0];
  const need = (first?.extraRows || []).filter((r) => String(r.required) !== '0');
  if (!first || !need.length) return null;
  const fieldsAt = (col) => fields.filter((x) => String(x.col_letter).toUpperCase() === String(col).toUpperCase());
  const valueOfCol = (col) => {
    for (const f of fieldsAt(col)) { const v = String(values[f.id] ?? '').trim(); if (v) return v; }
    return '';
  };
  const shown = (f) => {
    const dep = String(f.depends_on || '').trim();
    return !dep || matchesCondition(valueOfCol(dep), f.depends_value);
  };
  // What the form wrote there — from the field shown by its condition when
  // several write one column (Enquiry V, 15-12-2026: a Walk-in picks its
  // sales person; Google / Referral go to whoever fills the form): typed, or
  // for a "logged-in user's name" field, the user's own name.
  const typed = (col) => {
    for (const f of fieldsAt(col)) {
      if (!shown(f)) continue;
      const v = f.auto_fill === 'user_name' ? String(user?.name || '').trim() : String(values[f.id] ?? '').trim();
      if (v) return v;
    }
    return '';
  };
  if (!need.every((r) => typed(r.col_letter))) return null;
  await writeStepDone({
    sheet, step: first, rowNumber: row,
    extraInputs: need.map((r) => ({ colLetter: r.col_letter, value: typed(r.col_letter) })),
    doerName: user?.name || '', doerId: user?.id || null,
  });
  await notifyEnquiryAssigned({ sheet, step: first, rowNumber: row }).catch((e) => console.error('[intake → assigned notify]', e.message));

  // A walk-in has already met the team (10-12-2026, Megha ma'am: "agar
  // walk-in hai to directly step 5"): Getting Touch is done (meeting: yes,
  // today) and Update Meeting Status is done as a reschedule, which opens
  // "Follow Up for Meeting" (step 5) — whose Done leads on to Share Quotation.
  const source = fields.find((f) => /source\s*type/i.test(f.field_label || ''));
  if (/enquiry/i.test(String(sheet.fms_name || '')) && source && /walk/i.test(valueOfCol(source.col_letter))) {
    try { await skipWalkInToStep5({ sheet, row, user }); }
    catch (e) { console.error('[intake → walk-in skip]', e.message); }
  }
  return first.step_name;
}

async function skipWalkInToStep5({ sheet, row, user }) {
  const steps = (await getFullSteps(sheet.id)).sort((a, b) => Number(a.step_order) - Number(b.step_order));
  const touch = steps.find((s) => /getting\s*touch/i.test(s.step_name || ''));
  const meeting = steps.find((s) => /update\s*meeting/i.test(s.step_name || ''));
  if (!touch || !meeting) return;
  const now = fullTimestampIST();
  const today = now.slice(0, 10);
  const field = (s, re) => (s.extraRows || []).find((r) => re.test(r.row_label || ''));
  const fixed = field(touch, /meeting\s*fixed|status/i);
  const date = field(touch, /date/i);
  const status = field(meeting, /status/i);
  const writes = [
    { colLetter: touch.actual_col, rowNumber: row, value: now },
    fixed && { colLetter: fixed.col_letter, rowNumber: row, value: 'Yes' },
    date && { colLetter: date.col_letter, rowNumber: row, value: today },
    { colLetter: meeting.actual_col, rowNumber: row, value: now },
    status && { colLetter: status.col_letter, rowNumber: row, value: 'Reschedule' },
  ].filter(Boolean);
  await writeCells(sheet.sheet_id, sheet.sheet_name, writes);
  void user;
}

// GET the configured intake-form fields, for rendering the "+ New Entry" form.
export async function GET(req, { params }) {
  const gate = await requireAccess('fms-intake'); if (gate) return gate;
  try {
    const { id } = await params;
    const sheet = await getFmsSheet(id);
    if (!sheet) return NextResponse.json({ error: 'FMS not found' }, { status: 404 });
    const fields = await expandIntakeDeptOptions(await getIntakeFields(id));
    return NextResponse.json({ fields, formName: sheet.intake_form_name || '' });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

// Validate + append a brand-new row to the FMS's connected Google Sheet.
export async function POST(req, { params }) {
  const gate = await requireAccess('fms-intake'); if (gate) return gate;
  let sheetForError = null;
  try {
    const { id } = await params;
    const { values } = await req.json();
    const sheet = await getFmsSheet(id);
    sheetForError = sheet;
    if (!sheet) return NextResponse.json({ error: 'FMS not found' }, { status: 404 });
    const fields = await getIntakeFields(id);
    if (!fields.length) return NextResponse.json({ error: 'No intake form configured for this FMS' }, { status: 400 });

    const user = await currentUser();
    const result = await submitIntakeRow(effectiveIntakeSheet(sheet), fields, values || {}, { userName: user?.name || '' });
    // The form as a PDF to this FMS's WhatsApp group (Factory O2D → Program
    // Required Factory). Best-effort: the row is already in the sheet.
    let pdf = null;
    try { pdf = await sendIntakePdf({ sheet, fields, values: values || {}, submittedBy: user?.name || '', uploads: result?.uploads || [] }); }
    catch (e) { console.error('[intake pdf]', e.message); }
    // The form already answered the first step (Enquiry: a Walk-in names its
    // Sales Executive on the form, 04-12-2026) → that step is done now, as if
    // its doer had marked it, and the person it names hears about it.
    let firstStepDone = null;
    try { firstStepDone = await completeFirstStepFromIntake({ sheet, fields, values: values || {}, result, user }); }
    catch (e) { console.error('[intake → first step]', e.message); }
    // The order's common details into the Order Master (only what it has
    // blank) — typed once here, filled in everywhere after (14-12-2026).
    try { await rememberFromIntake(fields, values || {}, { by: user?.name || '', fmsName: sheet.fms_name || sheet.sheet_name }); }
    catch (e) { console.error('[intake → order master]', e.message); }
    return NextResponse.json({ success: true, ...result, pdf, firstStepDone });
  } catch (err) {
    const code = err?.code || err?.response?.status;
    if (code === 403) return NextResponse.json({ error: sheetForError ? sheetAccessMessage(effectiveIntakeSheet(sheetForError).sheet_id, effectiveIntakeSheet(sheetForError).sheet_name) : 'Access denied. Sheet write permission needed.' }, { status: 400 });
    if (err.message?.startsWith('Required field')) return NextResponse.json({ error: err.message }, { status: 400 });
    if (err.message?.startsWith('Order number'))   return NextResponse.json({ error: err.message }, { status: 400 });
    // Already entered. 409 rather than 400: nothing about the request is
    // malformed, it just collides with a row that is already there.
    if (err.duplicate) {
      return NextResponse.json({
        error: err.message,
        duplicate: { fieldId: err.duplicate.field?.id, label: err.duplicate.label, row: err.duplicate.row },
      }, { status: 409 });
    }
    // Google didn't answer in time (already retried once) — say so plainly
    // instead of leaking the raw "The operation was aborted." under no
    // explanation. This can time out on the write itself, so it can't
    // promise the row wasn't saved — only that we never got confirmation.
    if (isSheetTimeout(err)) {
      return NextResponse.json({
        error: 'Google Sheets took too long to answer. It is reachable — just slow right now (often because several people are submitting at once). Check the sheet before retrying, in case it actually saved right as the connection timed out.',
        timeout: true,
      }, { status: 504 });
    }

    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
