'use client';
import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useSession } from 'next-auth/react';
import { useConfirmToast } from '../components/ConfirmToast';
import { pickUploadFile } from '../quotation/imageThumb';
import QcAlertsPanel from './QcAlertsPanel';
import PcView from './PcView';
import FmsAssignModal from '../components/FmsAssignModal';
import { ZoomImg } from '../components/ImageLightbox';
import Icon from '../components/Icon';
import { fieldVisibility, colKey, isRequiredField } from '@/lib/fieldVisibility';
import DateField from '../components/DateField';
import OrderNumberInput from '../components/OrderNumberInput';
import { isOrderField, isValidOrderNumber, ORDER_HINT } from '@/lib/orderNumber';
import ImsThicknessSelect from '../components/ImsThicknessSelect';
import { isThicknessField, isMaterialField } from '@/lib/imsFields';
import { isUniqueField, compareKey } from '@/lib/uniqueIntake';
import { CITY_NAMES, stateForCity, isCityField, isStateField } from '@/lib/indianCities';
import { DATE_OFFSET_TYPE, isDateOffsetField, computeDateOffset, parseDateOffsetConfig, serializeDateOffsetConfig, parseDaysTable, formatDaysTable } from '@/lib/dateOffset';
import { fmtDMY, todayISO } from '@/lib/dates';
import { isAdminRoles } from '@/lib/pages';

const PIECES_TYPE = 'pieces';
const FIELD_TYPES = [
  { value: 'text',     label: 'Text' },
  { value: 'order',    label: 'Order Number (H001)' },
  { value: 'thickness', label: 'Thickness (from IMS)' },
  { value: 'number',   label: 'Number' },
  { value: 'date',     label: 'Date' },
  { value: 'link',     label: 'Link' },
  { value: 'dropdown', label: 'Dropdown' },
  { value: 'upload',   label: 'Upload' },
  // Steps only: one thickness box per slab blocked to the row's order +
  // area in the stock list (typed piece count when there are none).
  { value: PIECES_TYPE, label: 'Thickness per Piece' },
  // Intake form only: a date box that fills itself in (start date + days by
  // another field's value) when left blank — see lib/dateOffset.js.
  { value: DATE_OFFSET_TYPE, label: 'Tentative Date (date + days)' },
];

// PDFs are kept as-is (no resize); images are downscaled to a JPEG thumbnail
// so the eventual sheet cell — a Drive URL once uploaded — never sees a huge
// inline blob even transiently. Mirrors AddDelegateModal's pickAttachment.

function blankStep() {
  return {
    stepName: '', doers: [], assigners: [], planCol: '', actualCol: '',
    extraInput: 'no', extraCol: '', showCols: [], delayReasonCol: '', doerNameCol: '', openUrl: '',
    extraRows: [],
  };
}

export default function FMSClient() {
  const { ask, ConfirmUI } = useConfirmToast();
  const { data: session } = useSession();
  const isAdmin = isAdminRoles(session?.user?.roles);
  // access list null/unconfigured → default allow, same rule as canAccess()/canSee() in lib/pages.js
  const canSubmitIntake = isAdmin || session?.user?.access == null || (session?.user?.access || []).includes('fms-intake');

  const [sheets,      setSheets]      = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [activeId,    setActiveId]    = useState(null);
  const [detail,      setDetail]      = useState(null);
  const [loadingDet,  setLoadingDet]  = useState(false);
  const [users,       setUsers]       = useState([]);

  // PC Report (pending across every step) — fetched on demand the first time
  // it's opened for a given FMS, reset whenever the selected FMS changes.
  const [showPc,     setShowPc]     = useState(false);
  const [pcItems,    setPcItems]    = useState(null);
  const [loadingPc,  setLoadingPc]  = useState(false);
  // Assign / Reassign picker opened from the PC view — { fmsId, step, row, currentDoer }.
  const [fmsAssign,  setFmsAssign]  = useState(null);

  // QC Alerts — the O2D rework record + alert group setup (admins).
  const [showQc,     setShowQc]     = useState(false);

  const [modal,   setModal]   = useState(null); // 'add' | 'edit' | null
  const [form,    setForm]    = useState(null);
  const [headers, setHeaders] = useState([]);
  const [headersLoading, setHeadersLoading] = useState(false);
  const [saving,  setSaving]  = useState(false);
  const [err,     setErr]     = useState('');

  // Intake form ("starting form" that appends a brand-new row) config modal.
  // Can target a different sheet/tab/header-row than the FMS's own tracking
  // sheet — intakeSheetId/Name/HeaderRow default to the FMS's own sheet but
  // are editable, and blank out to "use the FMS's sheet" when cleared.
  const [showIntake, setShowIntake] = useState(false);
  const [intakeFields, setIntakeFields] = useState([]);
  const [intakeFormName, setIntakeFormName] = useState('');
  const [intakeSheetId, setIntakeSheetId] = useState('');
  const [intakeSheetName, setIntakeSheetName] = useState('');
  const [intakeHeaderRow, setIntakeHeaderRow] = useState(1);
  const [intakeHeaders, setIntakeHeaders] = useState([]);
  const [intakeHeadersLoading, setIntakeHeadersLoading] = useState(false);
  const [intakeSaving, setIntakeSaving] = useState(false);
  const [intakeErr, setIntakeErr] = useState('');

  // Intake form SUBMIT (fill it in + append a row) — separate from the admin
  // config modal above. submitFields is fetched per FMS just to know whether
  // a form is configured at all (and to render it), gated server-side by
  // requireAccess('fms-intake') on GET /api/fms-tasks/[id]/intake.
  const [submitFields, setSubmitFields] = useState([]);
  const [submitFormName, setSubmitFormName] = useState('');
  const [showSubmitForm, setShowSubmitForm] = useState(false);

  useEffect(() => { loadSheets(); loadUsers(); }, []);

  async function loadUsers() {
    const list = await fetch('/api/users').then((r) => r.json()).catch(() => []);
    setUsers(Array.isArray(list) ? list : []);
  }

  async function loadSheets() {
    setLoadingList(true);
    const list = await fetch('/api/fms').then((r) => r.json()).catch(() => []);
    const arr = Array.isArray(list) ? list : [];
    setSheets(arr);
    setLoadingList(false);
    if (!activeId && arr.length) setActiveId(arr[0].id);
  }

  // Also called right after saving the Intake Form config, so "Submit Entry"
  // reflects field/auto-fill changes immediately instead of showing the
  // stale list fetched on the last activeId switch.
  function loadSubmitFields() {
    if (!activeId || !canSubmitIntake) return;
    fetch(`/api/fms-tasks/${activeId}/intake`).then((r) => r.json()).then((d) => {
      setSubmitFields(d.fields || []);
      setSubmitFormName(d.formName || '');
    }).catch(() => {});
  }

  // Per-flow memory, so flipping between flows doesn't blank the screen and
  // re-download everything: the last step config is shown at once (and
  // refreshed quietly), and the PC Report — a full read of the flow's Google
  // Sheet — is reused for PC_FRESH_MS.
  const PC_FRESH_MS = 30000;
  const detailCache = useRef(new Map());
  const pcCache = useRef(new Map()); // id -> { items, at }
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const forgetFlow = (id) => { detailCache.current.delete(id); pcCache.current.delete(id); };

  useEffect(() => {
    if (!activeId) { setDetail(null); return; }
    let cancelled = false;
    const cachedDetail = detailCache.current.get(activeId);
    const cachedPc = pcCache.current.get(activeId);
    setDetail(cachedDetail || null);
    setLoadingDet(!cachedDetail);
    setShowPc(false);
    setLoadingPc(false); // an in-flight load for the previous flow is ignored
    setPcItems(cachedPc && Date.now() - cachedPc.at < PC_FRESH_MS ? cachedPc.items : null);
    setSubmitFields([]);
    const id = activeId;
    fetch(`/api/fms/${id}`).then((r) => r.json()).then((d) => {
      if (cancelled) return;
      if (d && d.sheet) detailCache.current.set(id, d);
      setDetail(d);
      setLoadingDet(false);
    }).catch(() => { if (!cancelled) setLoadingDet(false); });
    if (canSubmitIntake) loadSubmitFields();
    return () => { cancelled = true; };
  }, [activeId, canSubmitIntake]);

  function loadPc() {
    const id = activeId;
    setLoadingPc(true);
    fetch(`/api/fms/${id}/pc`).then((r) => r.json()).then((d) => {
      const items = d.items || [];
      pcCache.current.set(id, { items, at: Date.now() });
      // A slow response for the previous flow must not land in this one.
      if (activeRef.current !== id) return;
      setPcItems(items); setLoadingPc(false);
    }).catch(() => { if (activeRef.current === id) setLoadingPc(false); });
  }
  function togglePc() {
    setShowPc((v) => !v);
    if (pcItems == null && !loadingPc) loadPc();
  }

  function openAdd() {
    setForm({ fmsName: '', sheetName: '', sheetId: '', headerRow: 1, processCoordinatorId: '', steps: [blankStep()] });
    setHeaders([]);
    setErr('');
    setModal('add');
  }

  async function openEdit() {
    if (!detail) return;
    setForm({
      fmsName: detail.sheet.fms_name || detail.sheet.sheet_name,
      sheetName: detail.sheet.sheet_name, sheetId: detail.sheet.sheet_id,
      headerRow: detail.sheet.header_row || 1,
      processCoordinatorId: detail.sheet.process_coordinator_id || '',
      steps: detail.steps.map((s) => ({
        stepName: s.step_name,
        doers: s.doers.map((d) => d.user_id),
        assigners: (s.assigners || []).map((a) => a.user_id),
        planCol: s.plan_col || '', actualCol: s.actual_col || '',
        extraInput: s.extra_input || 'no', extraCol: s.extra_col || '',
        showCols: s.show_cols_parsed || [],
        delayReasonCol: s.delay_reason_col || '', doerNameCol: s.doer_name_col || '',
        openUrl: s.open_url || '',
        extraRows: (s.extraRows || []).map((r) => ({
          label: r.row_label || r.col_letter, col_letter: r.col_letter,
          field_type: r.field_type || 'text', dropdown_options: r.dropdown_options || '',
          required: isRequiredField(r) ? 1 : 0,
          depends_on: r.depends_on || '', depends_value: r.depends_value || '',
          alert_on: r.alert_on || '', alert_to: r.alert_to || '',
        })),
      })),
    });
    setErr('');
    setModal('edit');
    setHeaders([]);
    if (detail.sheet.sheet_id) await fetchHeaders(detail.sheet.sheet_id, detail.sheet.sheet_name, detail.sheet.header_row);
  }

  function closeModal() { setModal(null); setForm(null); setHeaders([]); }

  async function fetchHeaders(sheetId, sheetName, headerRow) {
    setHeadersLoading(true);
    const r = await fetch('/api/fms/fetch-headers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetId, sheetName, headerRow }),
    }).then((res) => res.json()).catch((e) => ({ error: e.message }));
    setHeadersLoading(false);
    if (r.error) { setErr(r.error); return; }
    setHeaders(r.headers || []);
  }

  async function openIntake() {
    if (!detail) return;
    setIntakeErr('');
    setShowIntake(true);
    setIntakeHeaders([]);
    setIntakeHeadersLoading(true);
    const fieldsRes = await fetch(`/api/fms/${activeId}/intake-fields`).then((r) => r.json()).catch((e) => ({ error: e.message }));
    if (fieldsRes.error) { setIntakeHeadersLoading(false); setIntakeErr(fieldsRes.error); return; }
    setIntakeFields((fieldsRes.fields || []).map((f) => ({
      label: f.field_label || f.col_letter, col_letter: f.col_letter,
      field_type: f.field_type || 'text', dropdown_options: f.dropdown_options || '',
      required: isRequiredField(f) ? 1 : 0,
      unique_value: f.unique_value ? 1 : 0,
      auto_fill: f.auto_fill || '', auto_fill_value: f.auto_fill_value || '',
      depends_on: f.depends_on || '', depends_value: f.depends_value || '',
    })));
    const sId = fieldsRes.intakeSheetId || detail.sheet.sheet_id;
    const sName = fieldsRes.intakeSheetName || detail.sheet.sheet_name;
    const hRow = fieldsRes.intakeHeaderRow || detail.sheet.header_row || 1;
    setIntakeFormName(fieldsRes.intakeFormName || '');
    setIntakeSheetId(sId); setIntakeSheetName(sName); setIntakeHeaderRow(hRow);
    await fetchIntakeHeaders(sId, sName, hRow);
  }
  async function fetchIntakeHeaders(sheetId, sheetName, headerRow) {
    setIntakeHeadersLoading(true);
    const r = await fetch('/api/fms/fetch-headers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetId, sheetName, headerRow }),
    }).then((res) => res.json()).catch((e) => ({ error: e.message }));
    setIntakeHeadersLoading(false);
    if (r.error) { setIntakeErr(r.error); return; }
    setIntakeHeaders(r.headers || []);
  }
  function closeIntake() {
    setShowIntake(false); setIntakeFields([]); setIntakeHeaders([]);
    setIntakeFormName('');
    setIntakeSheetId(''); setIntakeSheetName(''); setIntakeHeaderRow(1);
  }
  function updateIntakeField(i, patch) {
    setIntakeFields((fs) => fs.map((f, fi) => (fi === i ? { ...f, ...patch } : f)));
  }
  function addIntakeField() {
    setIntakeFields((fs) => [...fs, { label: '', col_letter: '', field_type: 'text', dropdown_options: '', required: 1, unique_value: 0, auto_fill: '', auto_fill_value: '', depends_on: '', depends_value: '' }]);

  }
  function removeIntakeField(i) {
    setIntakeFields((fs) => fs.filter((_, fi) => fi !== i));
  }
  async function saveIntake() {
    setIntakeErr('');
    if (!intakeSheetId.trim() || !intakeSheetName.trim()) { setIntakeErr('Sheet ID and Tab Name are required'); return; }
    if (intakeFields.some((f) => !f.col_letter)) { setIntakeErr('Every field needs a column'); return; }
    setIntakeSaving(true);
    try {
      const res = await fetch(`/api/fms/${activeId}/intake-fields`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: intakeFields,
          intakeSheetId, intakeSheetName, intakeHeaderRow, intakeFormName,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setIntakeErr(d.error || 'Failed to save'); return; }
      closeIntake();
      loadSubmitFields();
    } finally { setIntakeSaving(false); }
  }

  function updateStep(i, patch) {
    setForm((f) => ({ ...f, steps: f.steps.map((s, si) => (si === i ? { ...s, ...patch } : s)) }));
  }
  function addStep() { setForm((f) => ({ ...f, steps: [...f.steps, blankStep()] })); }
  function removeStep(i) { setForm((f) => ({ ...f, steps: f.steps.filter((_, si) => si !== i) })); }
  function duplicateStep(i) {
    setForm((f) => {
      const copy = JSON.parse(JSON.stringify(f.steps[i]));
      copy.stepName = copy.stepName + ' (copy)';
      const steps = [...f.steps]; steps.splice(i + 1, 0, copy);
      return { ...f, steps };
    });
  }
  function moveStep(i, dir) {
    setForm((f) => {
      const j = i + dir;
      if (j < 0 || j >= f.steps.length) return f;
      const steps = [...f.steps];
      [steps[i], steps[j]] = [steps[j], steps[i]];
      return { ...f, steps };
    });
  }

  async function save() {
    setErr('');
    if (!form.sheetName.trim()) { setErr('Google Sheet Tab Name required'); return; }
    if (!form.sheetId.trim())   { setErr('Google Sheet ID required'); return; }
    if (form.steps.some((s) => !s.stepName.trim())) { setErr('Please name every step'); return; }
    setSaving(true);
    try {
      const url = modal === 'edit' ? `/api/fms/${activeId}` : '/api/fms';
      const method = modal === 'edit' ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(d.error || 'Failed to save'); setSaving(false); return; }
      closeModal();
      if (activeId) forgetFlow(activeId);
      if (d.id) forgetFlow(d.id);
      await loadSheets();
      if (d.id) setActiveId(d.id);
      else if (activeId) {
        const dd = await fetch(`/api/fms/${activeId}`).then((r) => r.json());
        if (dd && dd.sheet) detailCache.current.set(activeId, dd);
        setDetail(dd);
      }
    } finally { setSaving(false); }
  }

  function deleteSheet() {
    if (!detail) return;
    ask(`Delete "${detail.sheet.fms_name || detail.sheet.sheet_name}"? Step config is removed — the Google Sheet itself is untouched.`, async () => {
      await fetch(`/api/fms/${activeId}`, { method: 'DELETE' });
      forgetFlow(activeId);
      setActiveId(null);
      loadSheets();
    });
  }

  // Opening the raw Google Sheet is admin-only — non-admins work through the
  // app's own views. The API doesn't send them the sheet id at all, so this
  // is belt-and-braces: the column just shows the tab name for them.
  const sheetUrl = isAdmin && detail?.sheet?.sheet_id ? `https://docs.google.com/spreadsheets/d/${detail.sheet.sheet_id}/edit` : null;

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="card p-4 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-lg bg-primary-50 text-primary-600 grid place-items-center shrink-0"><IconLayers /></div>
          <div>
            <div className="section-title">FMS</div>
            <div className="text-[11px] text-slate-500 mt-0.5">{sheets.length} flow{sheets.length === 1 ? '' : 's'} · each points at a live Google Sheet</div>
          </div>
        </div>
        {isAdmin && (
          <div className="flex items-center gap-2">
            <button className={`${showQc ? 'btn-primary' : 'btn-secondary'} btn-sm`} onClick={() => setShowQc((v) => !v)}>QC Alerts</button>
            <button className="btn-primary btn-sm" onClick={openAdd}><PlusIcon /> Add New FMS</button>
          </div>
        )}
      </div>

      {isAdmin && showQc && <QcAlertsPanel />}

      {loadingList ? (
        <div className="card p-10 text-center text-slate-400 text-[13px]">Loading…</div>
      ) : sheets.length === 0 ? (
        <div className="card p-14 text-center">
          <div className="w-12 h-12 rounded-2xl bg-primary-50 grid place-items-center mx-auto mb-3"><IconLayers className="text-primary-500" /></div>
          <div className="text-[13.5px] font-semibold text-slate-700">No FMS flows {isAdmin ? 'yet' : 'visible to you yet'}</div>
          <div className="text-[12px] text-slate-500 mt-0.5">
            {isAdmin ? 'Click "Add New FMS" to point at your first Google Sheet.' : 'Ask an admin to add you as a doer on an FMS step, or set up an open (intake) form you can submit into.'}
          </div>
        </div>
      ) : (
        <>
          <div className="card p-0 overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="table-th">FMS Name</th>
                  <th className="table-th">Steps</th>
                  <th className="table-th">Pending</th>
                  <th className="table-th">Coordinator</th>
                  <th className="table-th">Sheet</th>
                  <th className="table-th text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sheets.map((s) => {
                  const isActive = activeId === s.id;
                  return (
                    <tr key={s.id} onClick={() => setActiveId(s.id)}
                      className={`table-row cursor-pointer ${isActive ? 'bg-primary-50/60' : ''}`}>
                      <td className="table-td font-semibold text-slate-800 whitespace-nowrap">{s.fms_name || s.sheet_name}</td>
                      <td className="table-td">{s.totalSteps ?? 0}</td>
                      <td className="table-td">{s.totalPending ?? 0}</td>
                      <td className="table-td text-slate-500">{s.coordinatorName || '—'}</td>
                      <td className="table-td whitespace-nowrap">
                        {isActive && (sheetUrl ? (
                          <a href={sheetUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                            className="text-primary-600 hover:underline"><Icon name="link" className="w-3.5 h-3.5" /> {detail?.sheet?.sheet_name} <Icon name="external" className="w-3 h-3" /></a>
                        ) : detail?.sheet?.sheet_name ? (
                          <span className="text-slate-500">{detail.sheet.sheet_name}</span>
                        ) : null)}
                      </td>
                      <td className="table-td">
                        {isActive && (
                          loadingDet ? (
                            <span className="text-slate-400 text-[12px]">Loading…</span>
                          ) : detail && (
                            <div className="flex gap-2 flex-wrap justify-end" onClick={(e) => e.stopPropagation()}>
                              {(isAdmin || String(detail?.sheet?.process_coordinator_id || '') === String(session?.user?.id || '')) && (
                                <button className="btn-secondary btn-sm" onClick={togglePc}><Icon name="user" className="w-3.5 h-3.5" /> {showPc ? 'Hide' : ''} PC Report</button>
                              )}
                              {canSubmitIntake && submitFields.length > 0 && (
                                <button className="btn-primary btn-sm" onClick={() => setShowSubmitForm(true)}><Icon name="edit" className="w-3.5 h-3.5" /> {submitFormName || 'Submit Entry'}</button>
                              )}
                              {isAdmin && (
                                <>
                                  <button className="btn-secondary btn-sm" onClick={openIntake}><Icon name="clipboard" className="w-3.5 h-3.5" /> Intake Form</button>
                                  <button className="btn-secondary btn-sm" onClick={openEdit}><Icon name="edit" className="w-3.5 h-3.5" /> Edit</button>
                                  <button className="btn-danger btn-sm" onClick={deleteSheet}><Icon name="trash" className="w-3.5 h-3.5" /> Delete</button>
                                </>
                              )}
                            </div>
                          )
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {showPc && (
            loadingPc || pcItems == null ? (
              <div className="card p-10 text-center text-slate-400 text-[13px]">Loading pending entries…</div>
            ) : (
              <PcView
                items={pcItems}
                // Admins may (re)assign any assigned-mode step; everyone else
                // only the steps they were named an assigner on.
                canAssign={(stepId) => {
                  const st = (detail?.steps || []).find((s) => String(s.id) === String(stepId));
                  if (!st) return false;
                  return isAdmin || (st.assigners || []).some((a) => String(a.user_id) === String(session?.user?.id));
                }}
                onAssign={(it) => {
                  const st = (detail?.steps || []).find((s) => String(s.id) === String(it.stepId));
                  if (!st) return;
                  setFmsAssign({
                    fmsId: activeId, step: st,
                    currentDoer: it.needsAssign ? '' : it.doer,
                    row: { sheetRowNumber: it.rowNumber, orderNo: it.orderNo || '', planValue: it.planValue, data: it.data },
                  });
                }}
              />
            )
          )}
          {fmsAssign && (
            <FmsAssignModal
              fmsId={fmsAssign.fmsId} row={fmsAssign.row} step={fmsAssign.step} currentDoer={fmsAssign.currentDoer}
              onClose={() => setFmsAssign(null)}
              onSaved={() => { setFmsAssign(null); loadPc(); }}
            />
          )}
        </>
      )}

      {ConfirmUI}

      {modal && form && createPortal(
        <div className="fixed inset-0 bg-slate-900/25 backdrop-blur-sm z-50 flex items-start justify-center overflow-y-auto pt-10 px-4 pb-4" onClick={() => !saving && closeModal()}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b border-slate-100 flex items-center gap-3 shrink-0">
              <div className="w-10 h-10 rounded-xl bg-primary-50 text-primary-600 grid place-items-center shrink-0"><IconLayers /></div>
              <div className="flex-1">
                <h2 className="text-base font-semibold text-slate-900">{modal === 'edit' ? 'Edit FMS' : 'New FMS Flow'}</h2>
                <p className="text-[12px] text-slate-500 mt-0.5">Point at a Google Sheet, then configure each step's columns</p>
              </div>
              <button className="btn-secondary btn-sm" onClick={addStep}>+ Add Step</button>
              <button onClick={closeModal} disabled={saving} className="btn-ghost w-8 h-8 !p-0 shrink-0">
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
              </button>
            </div>

            <div className="p-6 space-y-5 overflow-y-auto flex-1">
              {err && <div className="rounded-lg bg-red-50 border border-red-100 text-red-600 text-[12.5px] px-3 py-2">{err}</div>}

              <div className="rounded-xl bg-slate-50 border border-slate-100 p-4 grid grid-cols-2 gap-3">
                <div>
                  <label className="label">FMS Name <span className="text-slate-400 font-normal normal-case">(display name)</span></label>
                  <input className="input" value={form.fmsName} onChange={(e) => setForm((f) => ({ ...f, fmsName: e.target.value }))} placeholder="e.g. Factory O2D, Recruitment FMS…" />
                </div>
                <div>
                  <label className="label">Google Sheet Tab Name</label>
                  <input className="input" value={form.sheetName} onChange={(e) => setForm((f) => ({ ...f, sheetName: e.target.value }))} placeholder="e.g. Sheet1" />
                </div>
                <div>
                  <label className="label">Google Sheet ID <span className="text-slate-400 font-normal normal-case">(or full URL)</span></label>
                  <input className="input" value={form.sheetId} onChange={(e) => setForm((f) => ({ ...f, sheetId: e.target.value }))} placeholder="Sheet ID or full URL" />
                </div>
                <div>
                  <label className="label">Header Row</label>
                  <input type="number" min="1" className="input" value={form.headerRow} onChange={(e) => setForm((f) => ({ ...f, headerRow: Number(e.target.value) || 1 }))} />
                </div>
                <div>
                  <label className="label">Process Coordinator</label>
                  <select className="input" value={form.processCoordinatorId} onChange={(e) => setForm((f) => ({ ...f, processCoordinatorId: e.target.value }))}>
                    <option value="">-- None --</option>
                    {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </div>
                <div className="col-span-2">
                  <button className="btn-secondary btn-sm w-full" disabled={headersLoading || !form.sheetId.trim()}
                    onClick={() => fetchHeaders(form.sheetId, form.sheetName, form.headerRow)}>
                    {headersLoading ? 'Fetching…' : headers.length ? `${headers.length} columns loaded — click to refetch` : 'Fetch Column Headers'}
                  </button>
                </div>
              </div>

              <div className="space-y-4">
                {form.steps.map((s, i) => (
                  <StepBox key={i} idx={i} step={s} total={form.steps.length} headers={headers} users={users}
                    onChange={(patch) => updateStep(i, patch)}
                    onRemove={() => removeStep(i)} onDuplicate={() => duplicateStep(i)}
                    onMove={(dir) => moveStep(i, dir)}
                    fmsSheetId={form.sheetId} fmsSheetName={form.sheetName} fmsHeaderRow={form.headerRow}
                    onLoadedDoers={(userIds) => updateStep(i, { doers: [...new Set([...s.doers, ...userIds])] })}
                  />
                ))}
              </div>
            </div>

            <div className="px-6 py-4 border-t border-slate-100 flex justify-between items-center shrink-0">
              <span className="text-[11.5px] text-slate-400">{form.steps.length} step{form.steps.length === 1 ? '' : 's'}</span>
              <div className="flex gap-2">
                <button className="btn-secondary" onClick={closeModal} disabled={saving}>Cancel</button>
                <button className="btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : modal === 'edit' ? 'Save Changes' : 'Create FMS'}</button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {showIntake && createPortal(
        <div className="fixed inset-0 bg-slate-900/25 backdrop-blur-sm z-50 flex items-start justify-center overflow-y-auto pt-10 px-4 pb-4" onClick={() => !intakeSaving && closeIntake()}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b border-slate-100 flex items-center gap-3 shrink-0">
              <div className="w-10 h-10 rounded-xl bg-primary-50 text-primary-600 grid place-items-center shrink-0"><Icon name="clipboard" className="w-3.5 h-3.5" /></div>
              <div className="flex-1">
                <h2 className="text-base font-semibold text-slate-900">Intake Form</h2>
                <p className="text-[12px] text-slate-500 mt-0.5">The "starting form" — submitting it appends a brand-new row to the sheet configured below</p>
              </div>
              <button onClick={closeIntake} disabled={intakeSaving} className="btn-ghost w-8 h-8 !p-0 shrink-0">
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
              </button>
            </div>

            <div className="p-6 space-y-4 overflow-y-auto flex-1">
              {intakeErr && <div className="rounded-lg bg-red-50 border border-red-100 text-red-600 text-[12.5px] px-3 py-2">{intakeErr}</div>}

              <div className="rounded-xl bg-slate-50 border border-slate-100 p-4 grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <label className="label">Form Name <span className="text-slate-400 font-normal normal-case">(shown to whoever fills it in)</span></label>
                  <input className="input" value={intakeFormName} onChange={(e) => setIntakeFormName(e.target.value)} placeholder="e.g. New Lead Entry" />
                </div>
                <div className="col-span-2">
                  <label className="label">Google Sheet ID <span className="text-slate-400 font-normal normal-case">(or full URL) — defaults to this FMS's own sheet, change to submit into a different one</span></label>
                  <input className="input" value={intakeSheetId} onChange={(e) => setIntakeSheetId(e.target.value)} placeholder="Sheet ID or full URL" />
                </div>
                <div>
                  <label className="label">Google Sheet Tab Name</label>
                  <input className="input" value={intakeSheetName} onChange={(e) => setIntakeSheetName(e.target.value)} placeholder="e.g. Sheet1" />
                </div>
                <div>
                  <label className="label">Header Row</label>
                  <input type="number" min="1" className="input" value={intakeHeaderRow} onChange={(e) => setIntakeHeaderRow(Number(e.target.value) || 1)} />
                </div>
                <div className="col-span-2">
                  <button className="btn-secondary btn-sm w-full" disabled={intakeHeadersLoading || !intakeSheetId.trim()}
                    onClick={() => fetchIntakeHeaders(intakeSheetId, intakeSheetName, intakeHeaderRow)}>
                    {intakeHeadersLoading ? 'Fetching…' : intakeHeaders.length ? `${intakeHeaders.length} columns loaded — click to refetch` : 'Fetch Column Headers'}
                  </button>
                </div>
              </div>

              {intakeFields.length === 0 && !intakeHeadersLoading && (
                <div className="text-[12.5px] text-slate-500">No fields yet — add one for each column you want on the form (e.g. Client Name, Contact Number, Lead Source).</div>
              )}
              <div className="space-y-2.5">
                {intakeFields.map((f, i) => (
                  <ExtraRowConfig key={i} row={f} headers={intakeHeaders} showAutoFill siblings={intakeFields}
                    onChange={(patch) => updateIntakeField(i, patch)}
                    onRemove={() => removeIntakeField(i)}
                  />
                ))}
              </div>
              <button type="button" className="btn-secondary btn-sm" onClick={addIntakeField}>+ Add Field</button>
            </div>

            <div className="px-6 py-4 border-t border-slate-100 flex justify-between items-center shrink-0">
              <span className="text-[11.5px] text-slate-400">{intakeFields.length} field{intakeFields.length === 1 ? '' : 's'}</span>
              <div className="flex gap-2">
                <button className="btn-secondary" onClick={closeIntake} disabled={intakeSaving}>Cancel</button>
                <button className="btn-primary" onClick={saveIntake} disabled={intakeSaving || intakeHeadersLoading}>{intakeSaving ? 'Saving…' : 'Save'}</button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {showSubmitForm && createPortal(
        <IntakeFormModal
          fmsId={activeId}
          fields={submitFields}
          formName={submitFormName}
          onClose={() => setShowSubmitForm(false)}
          onSaved={() => { setShowSubmitForm(false); if (showPc) loadPc(); }}
        />,
        document.body
      )}
    </div>
  );
}

// Multi-select of users with a type-to-filter list. A step uses it twice:
// once for the people who may do the step, once for the people who choose
// the doer at run time (which turns the first list into a pool to pick from).
function UserMultiPicker({ label, hint, selected, users, onChange, placeholder = 'Select users…' }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const boxRef = useRef(null);

  // The picker stays open while several people are ticked, so it needs its
  // own way out: a click anywhere outside it, or Escape. Without this it only
  // closed by hitting the field again and sat on top of the fields below.
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => { if (!boxRef.current?.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const toggle = (uid) => onChange(selected.includes(uid) ? selected.filter((d) => d !== uid) : [...selected, uid]);
  const names = users.filter((u) => selected.includes(u.id)).map((u) => u.name);
  const matches = users.filter((u) => String(u.name || '').toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="relative" ref={boxRef}>
      <label className="label">{label}{hint ? <span className="text-slate-400 font-normal normal-case"> {hint}</span> : null}</label>
      <div onClick={() => { setOpen((v) => !v); setQuery(''); }}
        className="input !text-[12px] cursor-pointer flex flex-wrap gap-1 min-h-[34px] items-center">
        {names.length ? names.map((n) => <span key={n} className="pill bg-primary-50 text-primary-700 !text-[10px]">{n}</span>) : <span className="text-slate-400">{placeholder}</span>}
      </div>
      {open && (
        <div className="absolute z-20 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-elevated overflow-hidden">
          <div className="p-1.5 border-b border-slate-100">
            <input
              autoFocus
              className="input !text-[12px] !py-1"
              placeholder="Type a name…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Enter picks the only match left, so a name can be added
                // without reaching for the mouse.
                if (e.key === 'Enter' && matches.length === 1) { e.preventDefault(); toggle(matches[0].id); setQuery(''); }
              }}
            />
          </div>
          <div className="max-h-[180px] overflow-y-auto">
            {matches.length === 0 ? (
              <div className="px-3 py-3 text-[12px] text-slate-400">No user matches “{query}”</div>
            ) : matches.map((u) => (
              <label key={u.id} className="flex items-center gap-2 px-3 py-1.5 text-[12px] hover:bg-slate-50 cursor-pointer">
                <input type="checkbox" checked={selected.includes(u.id)} onChange={() => toggle(u.id)} className="accent-primary-600" />
                {u.name}
              </label>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 border-t border-slate-100 bg-slate-50/60">
            <span className="text-[11px] text-slate-400">{selected.length} selected</span>
            <button type="button" className="btn-ghost btn-sm !px-2 !py-0.5" onClick={() => setOpen(false)}>Done</button>
          </div>
        </div>
      )}
    </div>
  );
}

function StepBox({ idx, step, total, headers, users, onChange, onRemove, onDuplicate, onMove, fmsSheetId, fmsSheetName, fmsHeaderRow, onLoadedDoers }) {
  const [loadingDoers, setLoadingDoers] = useState(false);
  const [loadDoersMsg, setLoadDoersMsg] = useState('');
  const assigners = step.assigners || [];

  const colOptions = (value, onPick) => (
    headers.length ? (
      <select className="select" value={value} onChange={(e) => onPick(e.target.value)}>
        <option value="">-- Select Column --</option>
        {headers.map((h) => <option key={h.col} value={h.col}>{h.name} (COL {h.col})</option>)}
      </select>
    ) : (
      <input className="input !text-[12px]" value={value} onChange={(e) => onPick(e.target.value)} placeholder="Column e.g. I" />
    )
  );

  async function loadDoersFromColumn() {
    if (!step.doerNameCol || !fmsSheetId) return;
    setLoadingDoers(true); setLoadDoersMsg('');
    const r = await fetch(`/api/fms/sheet-column-values?sheetId=${encodeURIComponent(fmsSheetId)}&tabName=${encodeURIComponent(fmsSheetName)}&col=${encodeURIComponent(step.doerNameCol)}&headerRow=${fmsHeaderRow}`)
      .then((res) => res.json()).catch((e) => ({ error: e.message }));
    setLoadingDoers(false);
    if (r.error) { setLoadDoersMsg(r.error); return; }
    onLoadedDoers(r.matched.map((m) => m.user_id));
    setLoadDoersMsg(`Matched ${r.matched.length}/${r.total_unique}${r.unmatched.length ? ` — unmatched: ${r.unmatched.join(', ')}` : ''}`);
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 relative">
      <div className="flex items-center gap-2 mb-3">
        <div className="text-[11px] font-bold text-primary-600 uppercase tracking-wide">Step {idx + 1}</div>
        <div className="ml-auto flex items-center gap-1">
          <button title="Move up" disabled={idx === 0} onClick={() => onMove(-1)} className="btn-ghost !p-1.5 disabled:opacity-30"><Icon name="chevronUp" className="w-3.5 h-3.5" /></button>
          <button title="Move down" disabled={idx === total - 1} onClick={() => onMove(1)} className="btn-ghost !p-1.5 disabled:opacity-30"><Icon name="chevronDown" className="w-3.5 h-3.5" /></button>
          <button title="Duplicate" onClick={onDuplicate} className="btn-ghost !p-1.5 text-violet-500"><Icon name="clipboard" className="w-3.5 h-3.5" /></button>
          <button title="Delete step" disabled={total === 1} onClick={onRemove} className="btn-ghost !p-1.5 text-red-500 disabled:opacity-30"><Icon name="trash" className="w-3.5 h-3.5" /></button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="label">Step Name</label>
          <input className="input !text-[12px]" value={step.stepName} onChange={(e) => onChange({ stepName: e.target.value })} placeholder="Step Name" />
        </div>
        <UserMultiPicker
          label={assigners.length ? 'Doer pool (picked from at run time)' : 'Step Doer(s)'}
          selected={step.doers} users={users}
          onChange={(doers) => onChange({ doers })}
        />
        <div>
          <label className="label">Plan <span className="text-slate-400 font-normal normal-case">(Plan {idx + 1})</span></label>
          {colOptions(step.planCol, (v) => onChange({ planCol: v }))}
        </div>
        <div>
          <label className="label">Actual <span className="text-slate-400 font-normal normal-case">(Actual {idx + 1})</span></label>
          {colOptions(step.actualCol, (v) => onChange({ actualCol: v }))}
        </div>
      </div>

      {/* Assigned mode: leave empty and the doers above simply share the
          step. Name someone here and, once the previous step is done, THEY
          get an "Assign" task to pick one of the doers for that row — the
          task then shows for that one person only. Needs the Doer Name
          column below, which is where the pick is written. */}
      <div className="mt-3">
        <UserMultiPicker
          label="Who chooses the doer?"
          hint="(optional — leave blank if the doers above share the step)"
          placeholder="Nobody — doers above see every pending row"
          selected={assigners} users={users}
          onChange={(next) => onChange({ assigners: next })}
        />
        {assigners.length > 0 && (
          <div className={`text-[11px] mt-1.5 ${step.doerNameCol && step.doers.length ? 'text-slate-500' : 'text-amber-700'}`}>
            {!step.doers.length
              ? 'Add at least one person to the doer pool above — that is who they will pick from.'
              : !step.doerNameCol
                ? 'Set the Doer Name Column below — the chosen name is saved there.'
                : 'After the previous step is done, these people get an "Assign" task and pick a doer from the pool. Only that doer then sees the row.'}
          </div>
        )}
      </div>

      <div className="mt-3">
        <label className="label">Columns to Show in FMS Tasks <span className="text-slate-400 font-normal normal-case">(blank = show all)</span></label>
        {headers.length ? (
          <div className="flex flex-wrap gap-1.5 p-2 border border-slate-200 rounded-lg bg-white max-h-[120px] overflow-y-auto">
            {headers.map((h) => (
              <label key={h.index} className="flex items-center gap-1 text-[11px] font-medium bg-slate-50 border border-slate-200 rounded-md px-2 py-1 cursor-pointer">
                <input type="checkbox" checked={step.showCols.includes(h.index)}
                  onChange={(e) => onChange({ showCols: e.target.checked ? [...step.showCols, h.index] : step.showCols.filter((x) => x !== h.index) })}
                  className="accent-primary-600 w-3 h-3" />
                {h.name}
              </label>
            ))}
          </div>
        ) : <span className="text-[11.5px] text-slate-400">Will show once headers are loaded</span>}
      </div>

      <div className="mt-3">
        <label className="label">Delay Reason Column <span className="text-slate-400 font-normal normal-case">(where delay reason is saved)</span></label>
        {(() => {
          const val = step.delayReasonCol;
          return headers.length ? (
            <select className="select" value={val} onChange={(e) => onChange({ delayReasonCol: e.target.value })}>
              <option value="">-- None --</option>
              {headers.map((h) => <option key={h.col} value={h.col}>{h.name} (COL {h.col})</option>)}
            </select>
          ) : (
            <input className="input !text-[12px]" value={val} onChange={(e) => onChange({ delayReasonCol: e.target.value })} placeholder="e.g. K" />
          );
        })()}
      </div>

      <div className="mt-3">
        <label className="label">Doer Name Column <span className="text-slate-400 font-normal normal-case">{assigners.length ? '(required — the assigned doer is saved here)' : '(auto-saved on completion)'}</span></label>
        <div className="flex gap-2">
          {headers.length ? (
            <select className="select flex-1" value={step.doerNameCol} onChange={(e) => onChange({ doerNameCol: e.target.value })}>
              <option value="">-- None --</option>
              {headers.map((h) => <option key={h.col} value={h.col}>{h.name} (COL {h.col})</option>)}
            </select>
          ) : (
            <input className="input !text-[12px] flex-1" value={step.doerNameCol} onChange={(e) => onChange({ doerNameCol: e.target.value })} placeholder="e.g. L" />
          )}
          <button type="button" onClick={loadDoersFromColumn} disabled={loadingDoers || !step.doerNameCol}
            className="btn-success btn-sm !px-3 whitespace-nowrap">
            {loadingDoers ? '…' : 'Load Doers'}
          </button>
        </div>
        {loadDoersMsg && <div className="text-[11px] mt-1.5 text-slate-500">{loadDoersMsg}</div>}
      </div>

      <div className="mt-3">
        <label className="label">Open Page on this Step <span className="text-slate-400 font-normal normal-case">(optional — opens in a new tab when someone marks it done)</span></label>
        <input className="input !text-[12px]" value={step.openUrl} onChange={(e) => onChange({ openUrl: e.target.value })} placeholder="e.g. /inventory or a full https:// link" />
      </div>

      <div className="mt-3">
        <label className="label">Extra Input</label>
        <select className="select w-auto" value={step.extraInput} onChange={(e) => onChange({ extraInput: e.target.value })}>
          <option value="no">No</option>
          <option value="yes">Yes</option>
        </select>
      </div>

      {step.extraInput === 'yes' && (
        <div className="mt-3 rounded-lg bg-primary-50/60 p-3 space-y-2.5">
          {step.extraRows.map((r, ri) => (
            <ExtraRowConfig key={ri} row={r} headers={headers} siblings={step.extraRows}
              onChange={(patch) => onChange({ extraRows: step.extraRows.map((er, eri) => (eri === ri ? { ...er, ...patch } : er)) })}
              onRemove={() => onChange({ extraRows: step.extraRows.filter((_, eri) => eri !== ri) })}
            />
          ))}
          <button type="button" className="btn-secondary btn-sm" onClick={() => onChange({ extraRows: [...step.extraRows, { label: '', col_letter: '', field_type: 'text', dropdown_options: '', required: 1, depends_on: '', depends_value: '', alert_on: '', alert_to: '' }] })}>
            + Add Row
          </button>
        </div>
      )}
    </div>
  );
}

function ExtraRowConfig({ row, headers, onChange, onRemove, showAutoFill, siblings = [] }) {
  // "Unique" is an intake-form idea only (showAutoFill marks the intake
  // editor): a step's extra row is filled in against a row that already
  // exists, so there is nothing there for it to be a duplicate of.
  const isOffset = isDateOffsetField(row);
  const showUnique = showAutoFill && !row.auto_fill && !isOffset && row.field_type !== 'upload';
  // Only the intake form computes these (submitIntakeRow) — a step's extra
  // row would just store whatever was typed, so don't offer it there.
  const fieldTypes = FIELD_TYPES.filter((t) => (showAutoFill ? t.value !== PIECES_TYPE : t.value !== DATE_OFFSET_TYPE));
  const gridCols = showAutoFill
    ? `grid-cols-[1fr_1fr_1fr_1fr_auto_${showUnique ? 'auto_' : ''}auto]`
    : 'grid-cols-[1fr_1fr_1fr_auto_auto]';

  // ── Conditional field ("Show only when …") ──────────────────────────
  // Any other field of the same form that has a column can control this one.
  // Auto-filled fields are excluded (they never appear on the form, so their
  // value isn't something the person filling it in can react to), and so is
  // anything that already depends on THIS field — that would be a loop.
  const dependsOnThis = (cand, guard = 0) => {
    const dep = colKey(cand.depends_on);
    if (!dep || guard > 20) return false;
    if (dep === colKey(row.col_letter)) return true;
    const parent = siblings.find((s) => colKey(s.col_letter) === dep);
    return parent ? dependsOnThis(parent, guard + 1) : false;
  };
  const condSources = siblings.filter((s) => s !== row && colKey(s.col_letter) && !s.auto_fill && !dependsOnThis(s));
  // A step's form is filled in against an existing sheet row, so it can also
  // hang off one of that row's own columns — "only when Material is Stone".
  const formCols = new Set(siblings.map((s) => colKey(s.col_letter)));
  const sheetSources = showAutoFill ? [] : headers.filter((h) => !formCols.has(colKey(h.col)));
  const isSheetDep = sheetSources.some((h) => colKey(h.col) === colKey(row.depends_on));
  const parent = siblings.find((s) => colKey(s.col_letter) === colKey(row.depends_on));
  const parentOptions = (parent?.field_type === 'dropdown' ? (parent.dropdown_options || '') : '')
    .split(',').map((o) => o.trim()).filter(Boolean);
  // Fall back to the free-text box if a value was configured that isn't one
  // of the parent's options any more (options edited, or a comma-separated
  // multi-value rule) — otherwise the select would silently misrepresent it.
  const useOptionSelect = parentOptions.length > 0 && (!row.depends_value || parentOptions.includes(row.depends_value));
  // A rule can outlive the field it points at (column changed, field deleted).
  // Keep it visible in the dropdown instead of silently reading as "Always
  // show" — at runtime such a field falls back to always showing.
  const orphanDep = !!colKey(row.depends_on) && !isSheetDep && !condSources.some((s) => colKey(s.col_letter) === colKey(row.depends_on));
  return (
    <div className={`bg-white border border-slate-200 rounded-lg p-2.5 grid ${gridCols} gap-2 items-start`}>
      {headers.length ? (
        <select className="select" value={row.col_letter} onChange={(e) => {
          const h = headers.find((x) => x.col === e.target.value);
          onChange({ col_letter: e.target.value, label: row.label || h?.name || '' });
        }}>
          <option value="">-- Column --</option>
          {headers.map((h) => <option key={h.col} value={h.col}>{h.name} (COL {h.col})</option>)}
        </select>
      ) : (
        <input className="input !text-[11.5px]" value={row.col_letter} onChange={(e) => onChange({ col_letter: e.target.value })} placeholder="Col e.g. AS" />
      )}
      <input className="input !text-[11.5px]" value={row.label} onChange={(e) => onChange({ label: e.target.value })} placeholder="Label" />
      <select className="select" value={row.field_type} onChange={(e) => {
        const t = e.target.value;
        // A Tentative Date is typed OR computed, never server-only, and can't
        // be "required" (blank is the normal case) or unique.
        onChange(t === DATE_OFFSET_TYPE
          ? { field_type: t, auto_fill: '', auto_fill_value: '', required: 0, unique_value: 0 }
          : { field_type: t, ...(isOffset ? { auto_fill_value: '' } : {}) });
      }}>
        {fieldTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
      </select>
      {showAutoFill && (isOffset ? (
        <select className="select" value="" disabled title="Shown on the form as a date box — filled in automatically only when left blank">
          <option value="">Auto if left blank</option>
        </select>
      ) : (
        <select className="select" value={row.auto_fill || ''} onChange={(e) => onChange({ auto_fill: e.target.value, ...(e.target.value ? { depends_on: '', depends_value: '' } : {}) })} title="Auto-fill — skips this field on the submit form and fills it in automatically">
          <option value="">Manual entry</option>
          <option value="timestamp">Current date/time</option>
          <option value="user_name">Logged-in user's name</option>
          <option value="fixed">Fixed value</option>
        </select>
      ))}
      <label className="flex items-center gap-1 text-[10.5px] text-slate-500 whitespace-nowrap pt-2">
        <input type="checkbox" checked={isRequiredField(row)} onChange={(e) => onChange({ required: e.target.checked ? 1 : 0 })} className="accent-primary-600" disabled={!!row.auto_fill || isOffset} />
        Req.
      </label>
      {showUnique && (
        <label className="flex items-center gap-1 text-[10.5px] text-slate-500 whitespace-nowrap pt-2"
          title="No duplicates — a value already entered in this column can't be entered again. Tick this on the enquiry's mobile number so the same enquiry isn't captured twice.">
          <input type="checkbox" checked={!!row.unique_value} onChange={(e) => onChange({ unique_value: e.target.checked ? 1 : 0 })} className="accent-primary-600" />
          Unique
        </label>
      )}

      <button type="button" onClick={onRemove} className="btn-ghost !p-1.5 text-red-500"><Icon name="x" className="w-3.5 h-3.5" /></button>
      {row.field_type === 'dropdown' && (
        <input className="input !text-[11.5px]" style={{ gridColumn: '1 / -1' }} value={row.dropdown_options} onChange={(e) => onChange({ dropdown_options: e.target.value })} placeholder="Comma-separated options e.g. Yes,No,Partial" />
      )}
      {showAutoFill && row.auto_fill === 'fixed' && (
        <input className="input !text-[11.5px]" style={{ gridColumn: '1 / -1' }} value={row.auto_fill_value || ''} onChange={(e) => onChange({ auto_fill_value: e.target.value })} placeholder="Value to always write into this column" />
      )}
      {showAutoFill && isOffset && (
        <DateOffsetConfig row={row} siblings={siblings} onChange={onChange} />
      )}

      {/* Conditional field — e.g. "Program File Received Date" only appears
          once "Program File Received" is set to Yes. */}
      {!row.auto_fill && (
        <div style={{ gridColumn: '1 / -1' }} className="flex flex-wrap items-center gap-1.5 pt-0.5 border-t border-slate-100 mt-0.5">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 shrink-0 pt-1">Show only when</span>
          <select
            className="select !text-[11.5px] w-auto"
            value={colKey(row.depends_on)}
            onChange={(e) => onChange({ depends_on: e.target.value, depends_value: '' })}
            title="Leave as 'Always show' for a normal field"
          >
            <option value="">Always show</option>
            {condSources.map((s) => (
              <option key={s.col_letter} value={colKey(s.col_letter)}>
                {s.label || s.row_label || s.col_letter} (COL {colKey(s.col_letter)})
              </option>
            ))}
            {sheetSources.length > 0 && (
              <optgroup label="Sheet column (this row's value)">
                {sheetSources.map((h) => <option key={'sh' + h.col} value={colKey(h.col)}>{h.name} (COL {h.col})</option>)}
              </optgroup>
            )}
            {orphanDep && <option value={colKey(row.depends_on)}>COL {colKey(row.depends_on)} — not on this form</option>}
          </select>
          {!!row.depends_on && (useOptionSelect ? (
            <select className="select !text-[11.5px] w-auto" value={row.depends_value || ''} onChange={(e) => onChange({ depends_value: e.target.value })}>
              <option value="">is any value</option>
              {parentOptions.map((o) => <option key={o} value={o}>is "{o}"</option>)}
            </select>
          ) : (
            <input className="input !text-[11.5px] flex-1 min-w-[140px]" value={row.depends_value || ''}
              onChange={(e) => onChange({ depends_value: e.target.value })}
              placeholder="is… (blank = any value; comma-separate for several)" />
          ))}
          {orphanDep && (
            <span className="text-[10.5px] text-amber-600">that column isn't a field on this form — this field will always show</span>
          )}
        </div>
      )}

      {/* QC alert — steps only. "Base has 9mm? No" → WhatsApp the Design
          group, and the step stays pending until it is rechecked. Group
          names are set up on the FMS page → QC Alerts. */}
      {!showAutoFill && (
        <div style={{ gridColumn: '1 / -1' }} className="flex flex-wrap items-center gap-1.5 pt-0.5 border-t border-slate-100 mt-0.5">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 shrink-0 pt-1">Alert when</span>
          <input className="input !text-[11.5px] w-28" value={row.alert_on || ''} onChange={(e) => onChange({ alert_on: e.target.value })}
            placeholder="answer e.g. No" title="Answer(s) that raise the alert — comma-separate several" />
          <span className="text-[10.5px] text-slate-400 pt-1">to</span>
          <input className="input !text-[11.5px] flex-1 min-w-[180px]" value={row.alert_to || ''} onChange={(e) => onChange({ alert_to: e.target.value })}
            placeholder="groups e.g. Design, SKM — or Stone Order {branch}, HOD {material}" />
          {!!String(row.alert_on || '').trim() !== !!String(row.alert_to || '').trim() && (
            <span className="text-[10.5px] text-amber-600">fill in both the answer and the group(s)</span>
          )}
        </div>
      )}
    </div>
  );
}

// "Tentative Date" setup: which column holds the start date, which column's
// value picks the number of days, and the name→days table itself. Stored as
// JSON in auto_fill_value (lib/dateOffset.js). This is the sheet's old
// ARRAYFORMULA — TO_DATE(D) + VLOOKUP(J, {"CNC",45; …}) — moved into the app
// so the date can also be picked by hand on the form.
function DateOffsetConfig({ row, siblings, onChange }) {
  const cfg = parseDateOffsetConfig(row);
  // The textarea keeps its own text: re-rendering it from the parsed table
  // on every keystroke would eat a half-typed line ("Inlay:" → gone).
  const [daysText, setDaysText] = useState(() => formatDaysTable(cfg.days));
  const save = (patch) => onChange({ auto_fill_value: serializeDateOffsetConfig({ ...cfg, ...patch }) });
  const sources = siblings.filter((s) => s !== row && colKey(s.col_letter));
  const nameOf = (s) => `${s.label || s.col_letter} (COL ${colKey(s.col_letter)})`;
  const missingCol = (col) => !!col && !sources.some((s) => colKey(s.col_letter) === col);
  const tableSize = Object.keys(cfg.days).length;
  return (
    <div style={{ gridColumn: '1 / -1' }} className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1.5 border-t border-slate-100 mt-0.5">
      <div>
        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 mb-1">Start date column</div>
        <select className="select !text-[11.5px]" value={cfg.dateCol} onChange={(e) => save({ dateCol: e.target.value })}>
          <option value="">-- pick the date field --</option>
          {sources.map((s) => <option key={s.col_letter} value={colKey(s.col_letter)}>{nameOf(s)}</option>)}
          {missingCol(cfg.dateCol) && <option value={cfg.dateCol}>COL {cfg.dateCol} — not on this form</option>}
        </select>
        <div className="text-[10.5px] text-slate-400 mt-0.5">A Date field, or the auto-filled Timestamp.</div>
      </div>
      <div>
        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 mb-1">Days depend on</div>
        <select className="select !text-[11.5px]" value={cfg.byCol} onChange={(e) => save({ byCol: e.target.value })}>
          <option value="">-- pick the field --</option>
          {sources.map((s) => <option key={s.col_letter} value={colKey(s.col_letter)}>{nameOf(s)}</option>)}
          {missingCol(cfg.byCol) && <option value={cfg.byCol}>COL {cfg.byCol} — not on this form</option>}
        </select>
        <div className="text-[10.5px] text-slate-400 mt-0.5">Usually the process / work-type dropdown.</div>
      </div>
      <div>
        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 mb-1">Days per value {tableSize ? `(${tableSize})` : ''}</div>
        <textarea className="input !text-[11.5px] font-mono" rows={5} value={daysText}
          onChange={(e) => { setDaysText(e.target.value); save({ days: parseDaysTable(e.target.value) }); }}
          placeholder={'One per line, Name:days\nCNC:45\nInlay:50\n3D Overlay:50\nScooping:20'} />
      </div>
      <div>
        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 mb-1">Days when value not in the list</div>
        <input type="number" className="input !text-[11.5px]" value={cfg.defaultDays} onChange={(e) => save({ defaultDays: Number(e.target.value) || 0 })} />
        <div className="text-[10.5px] text-slate-400 mt-1.5 leading-snug">
          On the form this is a normal date box. Left blank, it is saved as start date + days.
          Remove any formula from this column in the sheet, or the app's value will break it.
        </div>
      </div>
    </div>
  );
}

// The Tentative Date box on the submit form: pick a date, or leave it blank
// and see the one that will be saved instead.
function DateOffsetInput({ field, value, onChange, preview }) {
  const cfg = parseDateOffsetConfig(field);
  let hint;
  if (value) {
    hint = <span>Picked by hand — <button type="button" className="underline" onClick={() => onChange('')}>clear</button> to go back to auto{preview.iso ? ` (${fmtDMY(preview.iso)})` : ''}</span>;
  } else if (preview.iso) {
    hint = <span>Blank = auto <b className="text-slate-700">{fmtDMY(preview.iso)}</b> ({fmtDMY(preview.startIso)} + {preview.days} days{preview.by ? ` for ${preview.by}` : ''})</span>;
  } else if (!cfg.dateCol) {
    hint = <span className="text-amber-600">Auto date not set up for this field — pick a date, or ask an admin to configure it</span>;
  } else {
    hint = <span>Blank = auto (fill the start date first)</span>;
  }
  return (
    <>
      <DateField className="input" value={value} onChange={(e) => onChange(e.target.value)} placeholder="Auto (or pick a date)" />
      <div className="mt-1 text-[11px] text-slate-500">{hint}</div>
    </>
  );
}

// Fill-in-and-submit form for the intake fields an admin configured — appends
// a brand-new row to the FMS's connected sheet. Distinct from the admin
// config modal above (that one edits which fields exist; this one fills them in).
function IntakeFormModal({ fmsId, fields, formName, onClose, onSaved }) {
  const [values, setValues] = useState({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [savedInfo, setSavedInfo] = useState('');
  // fieldId -> { checking } | { message } | null, for the no-duplicate fields.
  // Answered as they type, so a number already in the sheet is caught at the
  // top of the form instead of after the whole enquiry has been filled in.
  const [dupes, setDupes] = useState({});

  // Conditional fields — a field configured with "Show only when …" appears
  // only once its controlling field holds the configured value (e.g. Program
  // File Received Date once Program File Received = Yes). Recomputed on every
  // keystroke/selection, so the form reveals and hides fields live.
  const shown = useMemo(() => fieldVisibility(fields, (f) => (
    f.auto_fill === 'fixed' ? (f.auto_fill_value || '') : (values[f.id] ?? '')
  )), [fields, values]);

  // Auto-filled fields (Timestamp, logged-in user's name, a fixed value…)
  // are computed server-side on submit — no input for them here.
  const visibleFields = fields.filter((f, i) => shown[i] && !f.auto_fill);
  const autoFields = fields.filter((f, i) => shown[i] && f.auto_fill);

  // City fills State (17-11-2026) — unless State was typed by hand, which a
  // later city change then leaves alone.
  const cityField = fields.find((f) => isCityField(f) && !f.auto_fill);
  const stateField = fields.find((f) => isStateField(f) && !f.auto_fill);
  const setVal = (id, v) => setValues((s) => {
    const next = { ...s, [id]: v };
    if (cityField && stateField && id === cityField.id) {
      const was = String(s[stateField.id] ?? '').trim();
      const found = stateForCity(v);
      if (found && (!was || was === stateForCity(s[id]))) next[stateField.id] = found;
    }
    return next;
  });
  // A picked Area / Location suggestion brings its city and state along.
  // Picking is a deliberate choice of place, so it sets both (18-11-2026:
  // City stayed blank after picking a location); either can still be
  // corrected by hand afterwards.
  const pickPlace = (it) => setValues((s) => {
    const next = { ...s };
    if (cityField && it.city) next[cityField.id] = it.city;
    if (stateField && it.state) next[stateField.id] = it.state;
    return next;
  });

  // What a blank Tentative Date will be saved as, shown under its box as the
  // form is filled. Same arithmetic as the server (lib/dateOffset); the
  // Timestamp auto-fill is today from here.
  const offsetPreview = (f) => computeDateOffset(f, fields, (g) => (
    g.auto_fill === 'timestamp' ? todayISO()
      : g.auto_fill === 'fixed' ? (g.auto_fill_value || '')
      : (values[g.id] ?? '')
  ));

  // Fields that may not repeat, checked against the sheet as they are typed.
  // Debounced, and a reply is dropped if the value moved on while it was in
  // flight — a warning about a number the person has already finished editing
  // is worse than no warning at all.
  const uniqueIds = useMemo(
    () => fields.filter((f) => isUniqueField(f) && !f.auto_fill).map((f) => f.id),
    [fields],
  );
  const uniqueKey = uniqueIds.map((id) => String(values[id] ?? '').trim()).join('|');

  useEffect(() => {
    const pending = uniqueIds.filter((id) => compareKey(values[id] ?? ''));
    if (!pending.length) { setDupes({}); return; }
    setDupes(Object.fromEntries(pending.map((id) => [id, { checking: true }])));

    let dead = false;
    const t = setTimeout(async () => {
      const asked = Object.fromEntries(pending.map((id) => [id, values[id]]));
      const res = await fetch(`/api/fms-tasks/${fmsId}/intake/check`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: asked }),
      }).then((r) => r.json()).catch(() => ({ duplicate: null }));
      if (dead) return;
      const dup = res.duplicate;
      setDupes(Object.fromEntries(pending.map((id) => [
        id, dup && dup.fieldId === id ? { message: dup.message } : null,
      ])));
    }, 450);

    return () => { dead = true; clearTimeout(t); };
    // Keyed on the unique fields' values alone: a keystroke anywhere else on
    // the form must not re-ask, or every field costs a sheet read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uniqueKey, fmsId]);

  const blockingDupe = uniqueIds.map((id) => dupes[id]).find((d) => d?.message);

  // Another area of an order already entered (04-12-2026, CRM Hyd FMS: one
  // entry per area): typing its order number — or the client's phone —
  // fills the boxes still empty from that entry, all but the area, its
  // value, the timestamp and files. The server answers only for CRM flows.
  const [prefillInfo, setPrefillInfo] = useState('');
  // The typed order's areas already on record (Factory O2D / CRM forms) —
  // picking one fills Area / Technology / SFT / Stone Type / Thickness.
  const [orderAreaList, setOrderAreaList] = useState([]);
  const prefillFrom = useMemo(() => {
    const free = (f) => !f.auto_fill && f.field_type !== 'upload';
    return [
      fields.find((f) => free(f) && isOrderField(f)),
      fields.find((f) => free(f) && /phone/i.test(f.field_label || '') && !/arc|architect/i.test(f.field_label || '')),
    ].filter(Boolean);
  }, [fields]);
  const prefillKey = prefillFrom.map((f) => String(values[f.id] ?? '').trim()).join('|');
  useEffect(() => {
    const src = prefillFrom.find((f) => {
      const v = String(values[f.id] ?? '').trim();
      return isOrderField(f) ? isValidOrderNumber(v) : v.replace(/\D/g, '').length >= 10;
    });
    if (!src) { setOrderAreaList([]); return; }
    let dead = false;
    const t = setTimeout(async () => {
      const q = new URLSearchParams({ col: src.col_letter, value: String(values[src.id]).trim() });
      const d = await fetch(`/api/fms-tasks/${fmsId}/intake/prefill?${q}`).then((r) => r.json()).catch(() => ({}));
      if (dead) return;
      setOrderAreaList(Array.isArray(d?.areas) ? d.areas : []);
      if (!d?.values || !Object.keys(d.values).length) {
        setPrefillInfo(d?.client?.name
          ? `Order of ${d.client.name}${d.client.executive ? ` (${d.client.executive})` : ''} — from ${d.client.from}.`
          : '');
        return;
      }
      const skip = (f) => f.auto_fill || f.field_type === 'upload' || prefillFrom.includes(f)
        || /area\s*name|order\s*value|time\s*stamp/i.test(f.field_label || '');
      setValues((s) => {
        const next = { ...s };
        for (const f of fields) {
          const v = d.values[String(f.col_letter || '').toUpperCase()];
          if (skip(f) || !v || String(next[f.id] ?? '').trim()) continue;
          // The sheet says 04/12/2026; a date box wants 2026-12-04.
          const dm = f.field_type === 'date' && String(v).match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
          next[f.id] = dm ? `${dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}` : v;
        }
        return next;
      });
      setPrefillInfo(d.row
        ? `Filled from the earlier entry (sheet row ${d.row}) — check them, and enter this area's name and value.`
        : `Client found (${d.from}) — empty boxes filled in, please check them.`);
    }, 600);
    return () => { dead = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillKey, fmsId]);

  // If this form also captures the stone, the thickness list narrows to the
  // sizes that stone is sold in. No material field is fine — the list is then
  // simply every size in the master.
  const materialValue = (() => {
    const f = fields.find(isMaterialField);
    return f ? (values[f.id] || '') : '';
  })();

  // Drawing Request import — a form that captures Area / Technology / SFT
  // (Design O2D) can be filled from the client's Drawing Request PDF or Excel:
  // one entry per Area + Technology (lib/drawingRequest.js), checked in a
  // table here and then submitted one by one like any other entry.
  const rowFields = useMemo(() => {
    const plain = (f) => !f.auto_fill && f.field_type !== 'upload';
    const by = (re) => fields.find((f) => plain(f) && re.test(f.field_label || ''));
    return {
      area: by(/\barea\b/i),
      technology: by(/technolog/i),
      sft: by(/^(total\s*)?s(q\.?)?\s*ft\b|^sqft$/i),
      stoneType: fields.find((f) => plain(f) && isMaterialField(f)),
      thickness: fields.find((f) => plain(f) && isThicknessField(f)),
    };
  }, [fields]);
  const canImport = !!(rowFields.area && rowFields.technology && rowFields.sft);
  function pickOrderArea(a) {
    const squash = (x) => String(x ?? '').replace(/\s+/g, '').toLowerCase();
    const put = (f, v, next) => {
      if (!f || !String(v ?? '').trim()) return;
      const opts = f.field_type === 'dropdown' ? String(f.dropdown_options || '').split(',').map((o) => o.trim()).filter(Boolean) : [];
      next[f.id] = opts.length ? (opts.find((o) => squash(o) === squash(v)) || next[f.id] || '') : String(v).trim();
    };
    setValues((s) => {
      const next = { ...s };
      put(rowFields.area, a.area, next);
      put(rowFields.technology, a.technology, next);
      put(rowFields.sft, a.sft, next);
      put(rowFields.stoneType, a.stoneType, next);
      put(rowFields.thickness, a.thickness, next);
      // HOD goes with the area on the Factory O2D form (who makes it).
      put(fields.find((f) => !f.auto_fill && /^\s*hod\s*$/i.test(f.field_label || '')), a.hod, next);
      return next;
    });
  }
  const [dr, setDr] = useState(null); // { entries, pieces, fileName } once a file is read
  const [drBusy, setDrBusy] = useState('');
  const drIds = new Set(Object.values(rowFields).filter(Boolean).map((f) => f.id));
  const formFields = dr ? visibleFields.filter((f) => !drIds.has(f.id)) : visibleFields;

  async function readDrawingRequest(file) {
    if (!file) return;
    setErr(''); setDrBusy('Reading the file…');
    try {
      const data = await new Promise((ok, bad) => {
        const r = new FileReader();
        r.onload = () => ok(String(r.result));
        r.onerror = () => bad(new Error('Could not read the file'));
        r.readAsDataURL(file);
      });
      const res = await fetch(`/api/fms-tasks/${fmsId}/intake/drawing-request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: data }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(d.error || 'Could not read the Drawing Request'); return; }
      setDr({ fileName: file.name, pieces: d.pieces || [], stockWarnings: d.stockWarnings || [], entries: d.entries.map((e) => ({ ...e, include: true, status: '' })) });
      // Order number and the file link go in the fields the rows share,
      // unless already filled in.
      setValues((s) => {
        const next = { ...s };
        const order = fields.find((f) => isOrderField(f) && !f.auto_fill);
        if (order && d.orderNo && !String(next[order.id] || '').trim()) next[order.id] = d.orderNo;
        const upload = fields.find((f) => f.field_type === 'upload' && !f.auto_fill);
        if (upload && d.fileUrl && !String(next[upload.id] || '').trim()) next[upload.id] = d.fileUrl;
        return next;
      });
    } catch (e) {
      setErr(`Could not read the Drawing Request: ${e?.message || 'network error'}`);
    } finally { setDrBusy(''); }
  }

  const setEntry = (n, patch) => setDr((s) => ({ ...s, entries: s.entries.map((e, i) => (i === n ? { ...e, ...patch } : e)) }));

  async function submitDrawingRequest() {
    setErr('');
    const missing = formFields.find((f) => isRequiredField(f) && !isDateOffsetField(f) && !String(values[f.id] || '').trim());
    if (missing) { setErr(`"${missing.field_label || missing.col_letter}" is required`); return; }
    const badOrder = formFields.find((f) => (
      isOrderField(f) && String(values[f.id] || '').trim() && !isValidOrderNumber(values[f.id])
    ));
    if (badOrder) { setErr(`"${badOrder.field_label || badOrder.col_letter}" — ${ORDER_HINT}`); return; }
    const todo = dr.entries.map((e, n) => ({ e, n })).filter(({ e }) => e.include && e.status !== 'saved');
    if (!todo.length) { setErr('No rows ticked'); return; }
    const blank = todo.find(({ e }) => ['area', 'technology', 'sft', 'stoneType', 'thickness']
      .some((k) => rowFields[k] && isRequiredField(rowFields[k]) && !String(e[k] ?? '').trim()));
    if (blank) { setErr(`Row ${blank.n + 1} (${blank.e.area || 'no area'}) has an empty box — fill it or untick the row`); return; }

    setSaving(true);
    let failed = 0;
    for (const [k, { e, n }] of todo.entries()) {
      setDrBusy(`Saving ${k + 1} of ${todo.length}…`);
      const payload = {};
      fields.forEach((f, i) => { if (shown[i] && !drIds.has(f.id)) payload[f.id] = values[f.id] ?? ''; });
      for (const key of Object.keys(rowFields)) if (rowFields[key]) payload[rowFields[key].id] = String(e[key] ?? '');
      try {
        const res = await fetch(`/api/fms-tasks/${fmsId}/intake`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ values: payload }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok || !d.cellsWritten || d.verified === false) {
          failed++;
          setEntry(n, { status: d.error || (d.verified === false ? `Row ${d.targetRow} did not save back` : 'Not saved') });
        } else setEntry(n, { status: 'saved', row: d.targetRow });
      } catch (x) {
        failed++;
        setEntry(n, { status: `Failed: ${x?.message || 'network error'}` });
      }
    }
    setDrBusy(''); setSaving(false);
    if (failed) { setErr(`${failed} row${failed > 1 ? 's' : ''} not saved — see the table, then press Submit again for them`); return; }
    setSavedInfo(`${todo.length} entr${todo.length > 1 ? 'ies' : 'y'} saved (verified)`);
    setTimeout(onSaved, 1600);
  }

  async function submit() {
    if (dr) return submitDrawingRequest();
    setErr('');
    const missing = visibleFields.find((f) => isRequiredField(f) && !isDateOffsetField(f) && !String(values[f.id] || '').trim());
    if (missing) { setErr(`"${missing.field_label || missing.col_letter}" is required`); return; }
    // An order number is a join key with no table behind it — one typed
    // "H 1774" splits that job's history in every report that groups by it.
    const badOrder = visibleFields.find((f) => (
      isOrderField(f) && String(values[f.id] || '').trim() && !isValidOrderNumber(values[f.id])
    ));
    if (badOrder) { setErr(`"${badOrder.field_label || badOrder.col_letter}" — ${ORDER_HINT}`); return; }
    // Already entered once. The server refuses it again with the write lock
    // held — this only saves the round trip and says so in the same words.
    if (blockingDupe) { setErr(blockingDupe.message); return; }
    // Drop anything typed into a field that a later answer hid again — the
    // server blanks hidden fields too, this just keeps the two in step.
    const payload = {};
    fields.forEach((f, i) => { if (shown[i]) payload[f.id] = values[f.id] ?? ''; });
    setSaving(true);
    try {
      const res = await fetch(`/api/fms-tasks/${fmsId}/intake`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: payload }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(d.error || 'Failed to submit'); return; }
      // cellsWritten === 0 means none of the configured fields matched a real
      // sheet column — the request "succeeds" with nothing actually written,
      // which used to look identical to a real save. Surface it instead.
      if (!d.cellsWritten) {
        setErr('Nothing was saved — none of the configured fields matched a valid sheet column. Check this form\'s field setup (Column dropdown for each field).');
        return;
      }
      // The API call can report success without the write actually sticking
      // (e.g. a Protected Range silently rejecting the service account's
      // edit) — we read the row straight back server-side to catch that.
      if (d.verified === false) {
        setErr(`Google Sheets accepted the write but row ${d.targetRow} of "${d.sheetName}" doesn't show it back (column${d.mismatchCols?.length > 1 ? 's' : ''} ${(d.mismatchCols || []).join(', ')}). This usually means a Protected Range on that sheet is silently blocking the service account — check Data → Protected sheets and ranges, and make sure the service account email has edit access.`);
        return;
      }
      setSavedInfo(`Saved to row ${d.targetRow} of "${d.sheetName}" (verified)`);
      setTimeout(onSaved, 1400);
    } catch (e) {
      // fetch() itself can reject (dropped connection, proxy timeout on a
      // slow multi-field write, offline) — without this the button just
      // silently reset with no error and nothing saved, indistinguishable
      // from the click not registering at all.
      setErr(`Submit failed: ${e?.message || 'network error'} — check your connection and try again.`);
    } finally { setSaving(false); }
  }

  return (
    <div className="fixed inset-0 bg-slate-900/25 backdrop-blur-sm z-50 flex items-start justify-center overflow-y-auto pt-10 px-4 pb-4" onClick={() => !saving && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-6 py-4 border-b border-slate-100 flex items-center gap-3 shrink-0">
          <div className="w-10 h-10 rounded-xl bg-primary-50 text-primary-600 grid place-items-center shrink-0"><Icon name="edit" className="w-3.5 h-3.5" /></div>
          <div className="flex-1">
            <h2 className="text-base font-semibold text-slate-900">{formName || 'New Entry'}</h2>
            <p className="text-[12px] text-slate-500 mt-0.5">Submitting adds a new row to this FMS's connected sheet</p>
          </div>
          <button onClick={onClose} disabled={saving} className="btn-ghost w-8 h-8 !p-0 shrink-0">
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        <div className="p-6 space-y-4 overflow-y-auto flex-1">
          {err && <div className="rounded-lg bg-red-50 border border-red-100 text-red-600 text-[12.5px] px-3 py-2">{err}</div>}
          {savedInfo && <div className="rounded-lg bg-emerald-50 border border-emerald-100 text-emerald-700 text-[12.5px] px-3 py-2"><Icon name="check" className="w-3.5 h-3.5" /> {savedInfo}</div>}
          {prefillInfo && !savedInfo && <div className="rounded-lg bg-sky-50 border border-sky-100 text-sky-800 text-[12.5px] px-3 py-2">{prefillInfo}</div>}
          {orderAreaList.length > 0 && !savedInfo && !dr && rowFields.area && (
            <div className="rounded-lg bg-sky-50/60 border border-sky-100 px-3 py-2.5">
              <div className="text-[12px] text-sky-900 mb-2">This order's areas on record — pick one to fill Area{rowFields.technology ? ', Technology' : ''}{rowFields.sft ? ', SFT' : ''}{rowFields.stoneType ? ', Stone Type' : ''}{rowFields.thickness ? ', Thickness' : ''}:</div>
              <div className="flex flex-wrap gap-2">
                {orderAreaList.map((a, i) => (
                  <button key={i} type="button" onClick={() => pickOrderArea(a)}
                    title={`${a.source}${a.entered ? ' — already entered in this form' : ''}`}
                    className={`text-left rounded-lg border px-2.5 py-1.5 text-[12px] bg-white hover:border-primary-400 hover:bg-primary-50 ${a.entered ? 'border-slate-200 opacity-60' : 'border-sky-200'}`}>
                    <div className="font-semibold text-slate-800">{a.area}{a.entered ? ' ✓' : ''}</div>
                    <div className="text-[11px] text-slate-500">{[a.technology, a.sft && `${a.sft} sft`, a.stoneType, a.thickness].filter(Boolean).join(' · ')}</div>
                  </button>
                ))}
              </div>
              {orderAreaList.some((a) => a.entered) && <div className="text-[11px] text-slate-500 mt-1.5">✓ = already entered in this form for this order.</div>}
            </div>
          )}
          {autoFields.length > 0 && (
            <div className="text-[11.5px] text-slate-500 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
              <Icon name="clock" className="w-3.5 h-3.5" /> Auto-filled on submit: {autoFields.map((f) => f.field_label || f.col_letter).join(', ')}
            </div>
          )}
          {canImport && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-primary-200 bg-primary-50/40 px-3 py-2.5">
              <div className="flex-1 min-w-[200px] text-[12px] text-slate-600">
                {dr
                  ? <><b>{dr.fileName}</b> — {dr.entries.length} entr{dr.entries.length > 1 ? 'ies' : 'y'} by Area + Technology ({dr.pieces.length} lines). Check them below.</>
                  : <>Client's <b>Drawing Request</b> (PDF / Excel) — fills one entry per Area + Technology.</>}
              </div>
              {drBusy && <span className="text-[11.5px] text-slate-500">{drBusy}</span>}
              <label className={`btn-secondary btn-sm cursor-pointer${drBusy || saving ? ' opacity-50 pointer-events-none' : ''}`}>
                {dr ? 'Another file' : 'Upload Drawing Request'}
                <input type="file" className="hidden" accept=".pdf,.xlsx,.xls,.csv,application/pdf,text/csv"
                  onChange={(e) => { readDrawingRequest(e.target.files?.[0]); e.target.value = ''; }} />
              </label>
              {dr && !saving && (
                <button className="btn-ghost btn-sm" onClick={() => setDr(null)}>Fill by hand</button>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
            {formFields.map((f) => (
              <div key={f.id}>
                <label className="label">
                  {f.field_label || f.col_letter}{isRequiredField(f) ? ' *' : ''}
                  {isUniqueField(f) && !dupes[f.id]?.message && (
                    <span className="ml-1.5 font-normal normal-case text-[10.5px] text-slate-400">
                      {dupes[f.id]?.checking ? 'checking…' : 'no duplicates'}
                    </span>
                  )}
                </label>
                {f.field_type === 'dropdown' ? (
                  <select className="input" value={values[f.id] || ''} onChange={(e) => setVal(f.id, e.target.value)}>
                    <option value="">-- Select --</option>
                    {(f.dropdown_options || '').split(',').map((o) => o.trim()).filter(Boolean).map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </select>
                ) : f.field_type === 'upload' ? (
                  <UploadField value={values[f.id] || ''} onChange={(v) => setVal(f.id, v)} />
                ) : f.field_type === 'date' ? (
                  <DateField className="input" value={values[f.id] || ''} onChange={(e) => setVal(f.id, e.target.value)} />
                ) : isDateOffsetField(f) ? (
                  <DateOffsetInput field={f} value={values[f.id] || ''} onChange={(v) => setVal(f.id, v)} preview={offsetPreview(f)} />
                ) : isOrderField(f) ? (
                  <OrderNumberInput value={values[f.id] || ''} onChange={(e) => setVal(f.id, e.target.value)} />
                ) : isLocationField(f) ? (
                  <LocationInput value={values[f.id] || ''} onChange={(v) => setVal(f.id, v)} onPick={pickPlace} />
                ) : isThicknessField(f) ? (
                  <ImsThicknessSelect
                    value={values[f.id] || ''}
                    material={materialValue}
                    onChange={(e) => setVal(f.id, e.target.value)}
                  />
                ) : (
                  <input
                    className={`input${dupes[f.id]?.message ? ' !border-red-300 !bg-red-50' : ''}`}
                    type={f.field_type === 'number' ? 'number' : f.field_type === 'link' ? 'url' : 'text'}
                    list={cityField && f.id === cityField.id ? `cities-${fmsId}` : undefined}
                    value={values[f.id] || ''}
                    onChange={(e) => setVal(f.id, e.target.value)}
                  />
                )}
                {dupes[f.id]?.message && (
                  <div className="mt-1 text-[11.5px] text-red-600">{dupes[f.id].message}</div>
                )}
              </div>
            ))}
          </div>
          {dr?.stockWarnings?.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-[12px] text-amber-800">
              <div className="font-semibold mb-1">⚠ Check with the stock list before submitting — {dr.stockWarnings.length} stone{dr.stockWarnings.length > 1 ? 's' : ''} asked in a thickness we don't have:</div>
              <ul className="list-disc pl-5 space-y-0.5">
                {dr.stockWarnings.map((w, i) => (
                  <li key={i}>{w.text}{w.areas?.length ? <span className="text-amber-700/80"> · {w.areas.join(', ')}</span> : null}</li>
                ))}
              </ul>
            </div>
          )}
          {cityField && (
            <datalist id={`cities-${fmsId}`}>
              {CITY_NAMES.map((c) => <option key={c} value={c} />)}
            </datalist>
          )}
          {dr && (
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-[12px]">
                <thead className="bg-slate-50 text-slate-500 text-left">
                  <tr>
                    <th className="px-2 py-1.5 w-6"></th>
                    {[['area', 'Area'], ['technology', 'Technology'], ['sft', 'SFT'], ['stoneType', 'Stone Type'], ['thickness', 'Thickness']]
                      .filter(([k]) => rowFields[k]).map(([k, l]) => <th key={k} className="px-2 py-1.5 font-medium">{rowFields[k].field_label || l}</th>)}
                    <th className="px-2 py-1.5 font-medium">2D / 3D</th>
                    <th className="px-2 py-1.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {dr.entries.map((e, n) => {
                    const locked = saving || e.status === 'saved';
                    return (
                      <tr key={n} className={`border-t border-slate-100 align-top${e.include ? '' : ' opacity-50'}`}>
                        <td className="px-2 py-1.5">
                          <input type="checkbox" checked={e.include} disabled={locked} onChange={(x) => setEntry(n, { include: x.target.checked })} />
                        </td>
                        {['area', 'technology', 'sft', 'stoneType', 'thickness'].filter((k) => rowFields[k]).map((k) => (
                          <td key={k} className="px-1 py-1">
                            <input className={`input !py-1 !text-[12px] ${k === 'sft' ? 'w-20' : k === 'area' ? 'min-w-[170px]' : 'min-w-[110px]'}`}
                              type={k === 'sft' ? 'number' : 'text'} value={e[k] ?? ''} disabled={locked}
                              list={k === 'technology' ? `dr-tech-${fmsId}` : undefined}
                              onChange={(x) => setEntry(n, { [k]: x.target.value })} />
                          </td>
                        ))}
                        <td className="px-2 py-1.5 text-slate-500">{e.dim}</td>
                        <td className="px-2 py-1.5 text-[11px] whitespace-nowrap">
                          {e.status === 'saved' ? <span className="text-emerald-600">Saved · row {e.row}</span>
                            : e.status ? <span className="text-red-600 whitespace-normal">{e.status}</span>
                            : <span className="text-slate-400">{e.lines} line{e.lines > 1 ? 's' : ''}</span>}
                          {e.stockWarning && e.status !== 'saved' && (
                            <div className="mt-1 max-w-[260px] whitespace-normal text-amber-700 font-medium">⚠ {e.stockWarning}</div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <datalist id={`dr-tech-${fmsId}`}>
                {String(rowFields.technology?.dropdown_options || '').split(',').map((o) => o.trim()).filter(Boolean).map((o) => <option key={o} value={o} />)}
              </datalist>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-100 flex justify-end gap-2 shrink-0">
          <button className="btn-secondary" onClick={onClose} disabled={saving || !!savedInfo}>Cancel</button>
          <button className="btn-primary" onClick={submit} disabled={saving || !!savedInfo || !!blockingDupe}
            title={blockingDupe ? blockingDupe.message : undefined}>
            {saving ? 'Submitting…' : dr ? `Submit ${dr.entries.filter((e) => e.include && e.status !== 'saved').length} entries` : 'Submit'}
          </button>

        </div>
      </div>
    </div>
  );
}

// "Area / Location", "Address", "Locality" — not a design form's "Area Name"
// (a room of the house, not a place on a map).
const isLocationField = (f) => (f.field_type || 'text') === 'text' && /location|address|locality/i.test(f.field_label || '');

// "Area / Location" with suggestions as you type, as a map search gives them
// (/api/places). Picking one fills the box and hands its city / state to
// onPick; typing freely still works — a suggestion is never required.
function LocationInput({ value, onChange, onPick }) {
  const [items, setItems] = useState([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const typed = useRef(false);

  useEffect(() => {
    const q = String(value || '').trim();
    if (!typed.current || q.length < 3) { setItems([]); return; }
    let dead = false;
    const t = setTimeout(async () => {
      const list = await fetch(`/api/places?q=${encodeURIComponent(q)}`).then((r) => r.json()).catch(() => []);
      if (!dead) { setItems(Array.isArray(list) ? list : []); setActive(-1); setOpen(true); }
    }, 350);
    return () => { dead = true; clearTimeout(t); };
  }, [value]);

  const pick = (it) => {
    typed.current = false;
    onChange(it.label);
    onPick?.(it);
    setOpen(false); setItems([]);
  };

  return (
    <div className="relative">
      <input
        className="input" value={value} autoComplete="off" placeholder="Start typing — e.g. Gachibowli"
        onChange={(e) => { typed.current = true; onChange(e.target.value); }}
        onFocus={() => items.length && setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (!open || !items.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(items.length - 1, a + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
          else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(items[active]); }
          else if (e.key === 'Escape') setOpen(false);
        }}
      />
      {open && items.length > 0 && (
        <ul className="absolute z-20 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-64 overflow-y-auto text-[12.5px]">
          {items.map((it, i) => (
            <li key={it.label}
              className={`px-3 py-2 cursor-pointer flex items-start gap-2 ${i === active ? 'bg-primary-50' : 'hover:bg-slate-50'}`}
              onMouseDown={(e) => { e.preventDefault(); pick(it); }}>
              <svg className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 21s-7-6.2-7-11a7 7 0 1 1 14 0c0 4.8-7 11-7 11z" /><circle cx="12" cy="10" r="2.5" /></svg>
              <span><span className="font-medium text-slate-800">{it.name}</span>
                <span className="text-slate-500">{it.label.slice(it.name.length)}</span></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// File picker for 'upload' fields — images get downscaled to a JPEG thumbnail,
// PDFs are kept as-is; the resulting data: URI is swapped for a Drive URL
// server-side (see submitIntakeRow / writeStepDone) once actually submitted.
function UploadField({ value, onChange }) {
  const [busy, setBusy] = useState(false);
  const [pickErr, setPickErr] = useState('');
  const isImage = (value || '').startsWith('data:image/');
  const isPdf = (value || '').startsWith('data:application/pdf');
  const isZip = (value || '').startsWith('data:application/zip') || (value || '').startsWith('data:application/x-zip-compressed');
  const isRar = (value || '').startsWith('data:application/vnd.rar') || (value || '').startsWith('data:application/x-rar-compressed');
  return (
    <div>
      <input
        type="file"
        accept="image/*,application/pdf,.zip,application/zip,application/x-zip-compressed,.rar,application/vnd.rar,application/x-rar-compressed"
        className="input !py-1.5"
        onChange={async (e) => {
          const file = e.target.files[0];
          e.target.value = '';
          if (!file) return;
          setBusy(true);
          setPickErr('');
          try { onChange(await pickUploadFile(file)); }
          catch (err) { setPickErr(err?.message || 'Could not read that file — try again.'); }
          finally { setBusy(false); }
        }}
      />
      {busy && <div className="text-[11px] text-slate-400 mt-1">Processing…</div>}
      {!busy && pickErr && <div className="text-[11.5px] text-red-600 mt-1">{pickErr}</div>}
      {!busy && value && (
        <div className="flex items-center gap-2 mt-1.5">
          {isImage
            ? <ZoomImg src={value} className="w-10 h-10 object-cover rounded border border-slate-200" />
            : <span className="text-[11.5px] text-slate-600"><Icon name="file" className="w-3.5 h-3.5" /> {isPdf ? 'PDF attached' : isZip ? 'Zip attached' : isRar ? 'RAR attached' : 'File attached'}</span>}
          <button type="button" className="text-[11px] text-red-500 hover:underline" onClick={() => onChange('')}>Remove</button>
        </div>
      )}
    </div>
  );
}

function PlusIcon() { return <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14" /></svg>; }
function IconLayers(props) { return <svg {...props} className={`w-[18px] h-[18px] ${props.className || ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m12 2 9 5-9 5-9-5 9-5z" /><path d="m3 12 9 5 9-5" /><path d="m3 17 9 5 9-5" /></svg>; }
