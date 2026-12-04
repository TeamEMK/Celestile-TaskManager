import { NextResponse } from 'next/server';
import { sheetAccessMessage } from '@/lib/googleCreds';
import { requireUser, currentUser } from '@/lib/api';
import { isAdminRoles } from '@/lib/pages';
import { getFmsSheet, getFullSteps, writeStepDone, isSheetTimeout, canDoRow, completeOrderSiblings } from '@/lib/fmsSheet';
import { notifyStepDone } from '@/lib/delayAlerts';
import { notifyEnquiryAssigned } from '@/lib/enquiryAlerts';

// Writes the Actual timestamp (+ delay reason + extra fields + doer name)
// back to the exact cells of the live Google Sheet — or, when a checklist
// answer raises a QC alert, the answers alone, leaving the row pending (see
// writeStepDone). The response says which: { held, alerts }.
export async function POST(req, { params }) {
  const gate = await requireUser(); if (gate) return gate;
  let sheetForError = null;
  try {
    const { id, stepId } = await params;
    const { rowNumber, delayReason, extraInputs } = await req.json();
    if (!rowNumber) return NextResponse.json({ error: 'rowNumber required' }, { status: 400 });

    const sheet = await getFmsSheet(id);
    sheetForError = sheet;
    if (!sheet) return NextResponse.json({ error: 'FMS not found' }, { status: 404 });
    const steps = await getFullSteps(id);
    const step = steps.find((s) => String(s.id) === String(stepId));
    if (!step) return NextResponse.json({ error: 'Step not found' }, { status: 404 });

    const user = await currentUser();

    // Only a doer configured on THIS step (or an admin) may complete it.
    // The listing endpoints have always filtered rows down to the caller's own
    // steps, but this write did not check at all: any signed-in user could
    // POST an fmsId + stepId + rowNumber and stamp a completion — with their
    // own name written into the sheet's doer column — on work belonging to
    // someone else, in a flow they were never given.
    const isAdmin = isAdminRoles(user?.roles);
    // A CRM Approval row: only the CRMs of that order's branch (canDoRow).
    const isStepDoer = !isAdmin && await canDoRow(sheet, step, rowNumber, user?.id ?? '');
    if (!isAdmin && !isStepDoer) {
      return NextResponse.json({ error: 'This step is not assigned to you' }, { status: 403 });
    }

    const result = await writeStepDone({
      sheet, step, rowNumber, delayReason, extraInputs, doerName: user?.name || '', doerId: user?.id || null,
    });
    // The step's "on done" group, if any (lib/delayAlerts.js) — not awaited:
    // the completion is saved, the doer shouldn't wait on WhatsApp.
    // Typed answers only — an upload is a data: URI here, and a lone "Done"
    // status says nothing the message doesn't already.
    const answers = (extraInputs || []).map((ei) => {
      const r = (step.extraRows || []).find((x) => String(x.col_letter).toUpperCase() === String(ei.colLetter || '').toUpperCase());
      const value = String(ei.value ?? '').trim();
      if (!r || !value || r.field_type === 'upload' || /^data:/i.test(value) || /^done$/i.test(value)) return null;
      return { label: r.row_label || r.col_letter, value };
    }).filter(Boolean);
    // A follow-up ("Confirmed with client & site engineer? Not yet") goes to
    // the same people as a done would, saying it moved (01-12-2026: the site
    // engineer must hear when a visit is off, not only when it's on).
    if (result.followUp && !result.held) {
      notifyStepDone({ sheet, step, rowNumber, doerName: user?.name || '', answers, rescheduledTo: result.followUp })
        .catch((e) => console.error('[fms follow-up notify]', e.message));
    }
    if (!result.held && !result.sentBack && !result.followUp) {
      notifyStepDone({ sheet, step, rowNumber, doerName: user?.name || '', answers })
        .catch((e) => console.error('[fms done notify]', e.message));
      // An Enquiry lead given to a sales person → their WhatsApp.
      notifyEnquiryAssigned({ sheet, step, rowNumber })
        .catch((e) => console.error('[enquiry assigned notify]', e.message));
    }
    // The order's other area entries waiting on this step (CRM flows,
    // lib/fmsSheet.js completeOrderSiblings) — done with the same answers.
    let alsoDone = 0;
    if (result.actualValue && !result.held && !result.followUp && !result.sentBack) {
      try { alsoDone = await completeOrderSiblings({ sheet, step, rowNumber, doerName: user?.name || '', doerId: user?.id || null }); }
      catch (e) { console.error('[order siblings]', e.message); }
    }
    return NextResponse.json({ success: true, ...result, alsoDone });
  } catch (err) {
    const code = err?.code || err?.response?.status;
    if (code === 403) return NextResponse.json({ error: sheetForError ? sheetAccessMessage(sheetForError.sheet_id, sheetForError.sheet_name) : 'Access denied. Sheet write permission needed.' }, { status: 400 });
    if (err.message?.startsWith('Order number')) return NextResponse.json({ error: err.message }, { status: 400 });
    // Same "Google didn't answer in time" case as the intake route — see the
    // comment there. It can time out on the write itself, so it can't promise
    // the completion wasn't saved.
    if (isSheetTimeout(err)) {
      return NextResponse.json({
        error: 'Google Sheets took too long to answer. It is reachable — just slow right now. Check the row before retrying, in case it actually saved right as the connection timed out.',
        timeout: true,
      }, { status: 504 });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
