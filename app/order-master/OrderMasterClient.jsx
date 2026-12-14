'use client';
import { useEffect, useMemo, useState } from 'react';
import { PageHeader, Modal, SearchInput } from '../components/ui';
import { usePaged, Pager } from '../components/Pager';
import { useConfirmToast } from '../components/ConfirmToast';
import OrderNumberInput from '../components/OrderNumberInput';
import { isValidOrderNumber, ORDER_HINT } from '@/lib/orderNumber';

// Order Master — one record per order, typed once; every form fills the
// client's details from here when its order no. or mobile is entered
// (14-12-2026 review).

const FIELDS = [
  { k: 'order_number',    label: 'Order No.',        required: true },
  { k: 'client_name',     label: 'Client Name',      required: true },
  { k: 'phone',           label: 'Mobile',           required: true, tel: true },
  { k: 'alt_phone',       label: 'Alternate Mobile', tel: true },
  { k: 'email',           label: 'Email' },
  { k: 'architect_name',  label: 'Architect Name' },
  { k: 'architect_phone', label: 'Architect Mobile', tel: true },
  { k: 'site_address',    label: 'Site Address',     wide: true },
  { k: 'city',            label: 'City' },
  { k: 'branch',          label: 'Branch',           options: ['Hyderabad', 'Bangalore'] },
  { k: 'executive',       label: 'Sales Executive' },
  { k: 'crm',             label: 'CRM' },
  { k: 'order_value',     label: 'Order Value (₹)',  number: true },
  { k: 'lead_id',         label: 'Lead ID' },
  { k: 'notes',           label: 'Notes',            wide: true },
];
const blank = () => Object.fromEntries(FIELDS.map((f) => [f.k, '']));

export default function OrderMasterClient({ isAdmin }) {
  const [rows, setRows]       = useState([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ]             = useState('');
  const [branch, setBranch]   = useState('');
  const [form, setForm]       = useState(null); // { ...fields, _isNew }
  const [saving, setSaving]   = useState(false);
  const [msg, setMsg]         = useState('');
  const [hint, setHint]       = useState('');
  const { ask, ConfirmUI } = useConfirmToast();

  async function load() {
    setLoading(true);
    try {
      const d = await fetch('/api/order-master').then((r) => r.json());
      setRows(d.rows || []);
      if (d.error) setMsg(d.error);
    } catch (e) { setMsg(e.message); }
    setLoading(false);
  }
  useEffect(() => { load(); }, []);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const digits = s.replace(/\D/g, '');
    return rows.filter((r) => (!branch || r.branch === branch) && (!s
      || FIELDS.some((f) => String(r[f.k] || '').toLowerCase().includes(s))
      || (digits.length >= 4 && [r.phone, r.alt_phone, r.architect_phone].some((p) => String(p || '').replace(/\D/g, '').includes(digits)))));
  }, [rows, q, branch]);
  const { pageRows, pager } = usePaged(shown, { resetKey: [q, branch] });

  function openNew() { setForm({ ...blank(), _isNew: true }); setHint(''); setMsg(''); }
  function openEdit(r) { setForm({ ...blank(), ...Object.fromEntries(FIELDS.map((f) => [f.k, r[f.k] ?? ''])), _isNew: false }); setHint(''); setMsg(''); }

  // New entry: a typed order no. / mobile the system already knows fills the
  // rest (CRM FMS, Enquiry, Daily Tasks) — only the empty boxes.
  async function prefill(by, value) {
    if (!form?._isNew) return;
    const v = String(value || '').trim();
    if (!v || (by === 'phone' && v.replace(/\D/g, '').length < 10)) return;
    if (by === 'order' && rows.some((r) => r.order_number === v)) {
      setHint(`${v} is already in the master — saving updates that record.`);
    }
    try {
      const d = await fetch(`/api/client-lookup?${by}=${encodeURIComponent(v)}`).then((r) => r.json());
      if (!d?.found) return;
      const map = {
        client_name: d.client, phone: d.phone, alt_phone: d.altPhone, email: d.email, order_number: d.orderNumber,
        architect_name: d.arcName, architect_phone: d.arcPhone, site_address: d.siteAddress || d.location,
        city: d.city, branch: d.branch, executive: d.executive, crm: d.crm, order_value: d.orderValue, lead_id: d.leadId,
      };
      setForm((f) => {
        if (!f) return f;
        const next = { ...f };
        for (const [k, val] of Object.entries(map)) if (val && !String(next[k] || '').trim()) next[k] = val;
        return next;
      });
      setHint(`Found in ${(d.sources || []).join(', ')} — empty boxes filled in, please check.`);
    } catch { /* nothing filled */ }
  }

  async function save() {
    const miss = FIELDS.find((f) => f.required && !String(form[f.k] || '').trim());
    if (miss) { setMsg(`${miss.label} is required.`); return; }
    if (!isValidOrderNumber(form.order_number)) { setMsg(ORDER_HINT); return; }
    setSaving(true); setMsg('');
    try {
      const { _isNew, ...data } = form;
      const r = await fetch('/api/order-master', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Save failed');
      setForm(null); await load();
      setMsg(d.created ? `Order ${data.order_number} added.` : `Order ${data.order_number} updated.`);
    } catch (e) { setMsg(e.message); }
    setSaving(false);
  }

  async function runImport() {
    setMsg('Importing orders from CRM FMS and Daily Tasks…');
    try {
      const r = await fetch('/api/order-master', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'import' }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Import failed');
      setMsg(`Import done: ${d.orders} orders found — ${d.created} added, ${d.filled} had empty details filled.`);
      await load();
    } catch (e) { setMsg(e.message); }
  }

  function remove(r) {
    ask(`Delete order ${r.order_number} from the master?`, async () => {
      await fetch(`/api/order-master?id=${encodeURIComponent(r.id)}`, { method: 'DELETE' });
      load();
    });
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <PageHeader icon="clientmaster" title="Order Master"
        subtitle={<span>Enter an order&apos;s details once — every form fills them in from the order no. or the client&apos;s mobile.</span>}>
        {isAdmin && <button onClick={runImport} className="btn-secondary">⇩ Import from CRM / Daily Tasks</button>}
        <button onClick={openNew} className="btn-primary">+ Add Order</button>
      </PageHeader>

      <div className="card p-3 flex flex-wrap gap-2 items-center">
        <SearchInput value={q} onChange={setQ} placeholder="Search order no., client, mobile, architect…" className="w-80" />
        <select value={branch} onChange={(e) => setBranch(e.target.value)} className="input !w-44">
          <option value="">All branches</option>
          <option>Hyderabad</option>
          <option>Bangalore</option>
        </select>
        <span className="text-xs text-slate-500 ml-auto">{shown.length} of {rows.length} orders</span>
      </div>

      {msg && !form && <div className="rounded-lg border border-sky-200 bg-sky-50 text-sky-800 text-sm px-4 py-2.5">{msg}</div>}

      <div className="card overflow-hidden">
        {loading ? <div className="p-10 text-center text-sm text-slate-400">Loading…</div>
          : !shown.length ? (
            <div className="p-10 text-center text-sm text-slate-500">
              {rows.length ? 'No order matches.' : 'No orders yet — add one, or import the existing ones.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    {['Order No.', 'Client', 'Mobile', 'Architect', 'Site / City', 'Branch', 'Executive / CRM', 'Order Value', ''].map((h) => <th key={h} className="table-th whitespace-nowrap">{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((r) => (
                    <tr key={r.id} className="table-row cursor-pointer" onClick={() => openEdit(r)}>
                      <td className="table-td font-semibold text-primary-700 whitespace-nowrap">{r.order_number}</td>
                      <td className="table-td">{r.client_name || '—'}</td>
                      <td className="table-td whitespace-nowrap tabular-nums">{r.phone || '—'}{r.alt_phone ? <div className="text-[11px] text-slate-400">{r.alt_phone}</div> : null}</td>
                      <td className="table-td">{r.architect_name || '—'}{r.architect_phone ? <div className="text-[11px] text-slate-400">{r.architect_phone}</div> : null}</td>
                      <td className="table-td max-w-[240px]">{[r.site_address, r.city].filter(Boolean).join(', ') || '—'}</td>
                      <td className="table-td">{r.branch || '—'}</td>
                      <td className="table-td">{[r.executive, r.crm].filter(Boolean).join(' / ') || '—'}</td>
                      <td className="table-td tabular-nums whitespace-nowrap">{r.order_value ? `₹ ${Number(r.order_value).toLocaleString('en-IN')}` : '—'}</td>
                      <td className="table-td text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <button onClick={() => openEdit(r)} className="btn-ghost text-xs">Edit</button>
                        {isAdmin && <button onClick={() => remove(r)} className="btn-ghost text-xs text-red-600">Delete</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager {...pager} noun="order" />
            </div>
          )}
      </div>

      {form && (
        <Modal onClose={() => !saving && setForm(null)} closable={!saving} maxW="max-w-3xl">
          <div className="px-6 py-4 border-b border-slate-100 flex items-center">
            <h2 className="text-base font-semibold text-slate-900 flex-1">{form._isNew ? 'Add Order' : `Edit ${form.order_number}`}</h2>
            <button onClick={() => setForm(null)} className="btn-ghost w-8 h-8 !p-0">✕</button>
          </div>
          <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-3">
            {form._isNew && <div className="sm:col-span-2 text-xs text-slate-500">Type the order no. or mobile first — details already in the system are filled in.</div>}
            {FIELDS.map((f) => (
              <div key={f.k} className={f.wide ? 'sm:col-span-2' : ''}>
                <label className="label">{f.label}{f.required && <span className="text-red-500"> *</span>}</label>
                {f.k === 'order_number' ? (
                  <OrderNumberInput value={form.order_number} disabled={!form._isNew}
                    onChange={(e) => setForm({ ...form, order_number: e.target.value })}
                    onBlur={(e) => prefill('order', e.target.value)} />
                ) : f.options ? (
                  <select className="input" value={form[f.k]} onChange={(e) => setForm({ ...form, [f.k]: e.target.value })}>
                    <option value="">—</option>
                    {f.options.map((o) => <option key={o}>{o}</option>)}
                  </select>
                ) : f.wide ? (
                  <textarea className="input" rows={2} value={form[f.k]} onChange={(e) => setForm({ ...form, [f.k]: e.target.value })} />
                ) : (
                  <input className="input" type={f.number ? 'number' : 'text'} inputMode={f.tel ? 'tel' : undefined}
                    value={form[f.k]} onChange={(e) => setForm({ ...form, [f.k]: e.target.value })}
                    onBlur={f.k === 'phone' ? (e) => prefill('phone', e.target.value) : undefined} />
                )}
              </div>
            ))}
          </div>
          {(hint || msg) && (
            <div className="px-6 pb-2 space-y-1">
              {hint && <div className="text-[12.5px] text-sky-700">{hint}</div>}
              {msg && <div className="text-[12.5px] text-red-600">{msg}</div>}
            </div>
          )}
          <div className="px-6 py-4 border-t border-slate-100 flex justify-end gap-2">
            <button onClick={() => setForm(null)} className="btn-secondary" disabled={saving}>Cancel</button>
            <button onClick={save} className="btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </Modal>
      )}
      {ConfirmUI}
    </div>
  );
}
