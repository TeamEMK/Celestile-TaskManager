'use client';
import { useState, useEffect, useMemo, useRef } from 'react';
import { StatCard } from '@/app/components/ui';
import DateField from '../components/DateField';
import { downloadCsv } from '@/lib/csv';

// MIS Report — per-employee table across Delegation / FMS / Checklist,
// sortable on every column, each row opening that employee's task
// breakdown (14-12-2026: "ese bnao report, sort and clickable").

const TABS = ['All MIS', 'Delegation MIS', 'FMS MIS', 'Checklist MIS'];
const TYPE_META = {
  checklist:  { label: 'Checklist',  short: 'CL',  icon: '✅' },
  delegation: { label: 'Delegation', short: 'Del', icon: '📋' },
  fms:        { label: 'FMS',        short: 'FMS', icon: '📊' },
};
const TYPE_ORDER = ['checklist', 'delegation', 'fms'];

export default function MISClient({ initialStart, initialEnd, initialType }) {
  const [start,   setStart]   = useState(initialStart);
  const [end,     setEnd]     = useState(initialEnd);
  const [tab,     setTab]     = useState(TABS.includes(initialType) ? initialType : 'All MIS');
  const [dept,    setDept]    = useState('');
  const [rows,    setRows]    = useState([]);
  const [summary, setSummary] = useState({});
  const [period,  setPeriod]  = useState('');
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState('');
  const [sort,    setSort]    = useState({ key: 'score', dir: 'desc' });
  const [modal,   setModal]   = useState(null); // { row, tasks|null }
  const reqId = useRef(0);

  async function generate(forTab = tab) {
    if (!start || !end) { setError('Select a start and end date.'); return; }
    const id = ++reqId.current;
    setLoading(true); setError(''); setModal(null);
    try {
      const res  = await fetch(`/api/mis?start=${start}&end=${end}&type=${encodeURIComponent(forTab)}`);
      const json = await res.json();
      if (id !== reqId.current) return;
      if (!res.ok) throw new Error(json.error || 'Report failed');
      setRows(json.rows || []); setSummary(json.summary || {}); setPeriod(json.period || '');
    } catch (e) {
      if (id !== reqId.current) return;
      setRows([]); setSummary({}); setPeriod(''); setError(e.message);
    }
    if (id === reqId.current) setLoading(false);
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { generate(); }, []);

  function switchTab(t) {
    if (t === tab) return;
    setTab(t); generate(t);
  }

  async function openDetail(row) {
    setModal({ row, tasks: null });
    try {
      const res  = await fetch(`/api/mis?start=${start}&end=${end}&type=${encodeURIComponent(tab)}&employee=${encodeURIComponent(row.name)}`);
      const json = await res.json();
      setModal((m) => (m && m.row === row ? { row, tasks: json.tasks || [] } : m));
    } catch { setModal((m) => (m && m.row === row ? { row, tasks: [] } : m)); }
  }

  const departments = useMemo(
    () => [...new Set(rows.map((r) => r.department).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [rows]);

  const shown = useMemo(() => {
    const list = dept ? rows.filter((r) => (dept === '—' ? !r.department : r.department === dept)) : rows.slice();
    const { key, dir } = sort;
    const mul = dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      const x = a[key], y = b[key];
      const c = typeof x === 'string' || typeof y === 'string'
        ? String(x || '').localeCompare(String(y || ''))
        : (x ?? 0) - (y ?? 0);
      return c * mul || String(a.name).localeCompare(String(b.name));
    });
    return list;
  }, [rows, dept, sort]);

  const shownSummary = useMemo(() => {
    if (!dept) return summary;
    const sum = (f) => shown.reduce((s, e) => s + (e[f] || 0), 0);
    return { 'Total Tasks': sum('total'), 'Employees': shown.length, 'Completed': sum('completed'), 'Pending': sum('pending'), 'Delayed': sum('delayed') };
  }, [dept, shown, summary]);

  function toggleSort(key) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' || key === 'department' ? 'asc' : 'desc' }));
  }

  function exportCSV() {
    if (!shown.length) { setError('Generate the report first.'); return; }
    const parts = TYPE_ORDER.filter((t) => shown.some((r) => r.parts?.[t]));
    downloadCsv(`MIS_${tab.replace(/\s/g, '_')}_${start}_to_${end}.csv`,
      ['#', 'Employee', 'Department', 'Total', 'Pending', 'Completed', 'Delayed', 'Next Week Plan', 'Overall Score %',
        ...parts.map((t) => `${TYPE_META[t].label} Score %`)],
      shown.map((r, i) => [i + 1, r.name, r.department, r.total, r.pending, r.completed, r.delayed, r.nextWeek, r.score,
        ...parts.map((t) => r.parts?.[t]?.score ?? '')]));
  }

  return (
    <div className="space-y-5 animate-fade-in">
      <div>
        <h1 className="page-title">MIS Report</h1>
        <p className="page-sub">Performance &amp; completion analytics across employees</p>
      </div>

      {/* Filters */}
      <div className="card p-5 space-y-4">
        <div className="flex items-end gap-3 flex-wrap">
          <div>
            <label className="label">Start Date</label>
            <DateField value={start} onChange={(e) => setStart(e.target.value)} className="input !w-44" />
          </div>
          <div>
            <label className="label">End Date</label>
            <DateField value={end} onChange={(e) => setEnd(e.target.value)} className="input !w-44" />
          </div>
          <div>
            <label className="label">Department</label>
            <select value={dept} onChange={(e) => setDept(e.target.value)} className="input !w-52">
              <option value="">All Departments</option>
              {departments.map((d) => <option key={d} value={d}>{d}</option>)}
              {rows.some((r) => !r.department) && <option value="—">No department</option>}
            </select>
          </div>
          <button onClick={() => generate()} disabled={loading} className="btn-primary">
            {loading ? <><Spinner /> Generating…</> : 'Generate'}
          </button>
          <button onClick={exportCSV} className="btn-secondary">⬇ Excel (CSV)</button>
        </div>
        <div className="inline-flex gap-1 p-1 rounded-xl bg-slate-100 flex-wrap">
          {TABS.map((t) => (
            <button key={t} onClick={() => switchTab(t)}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition ${tab === t ? 'bg-white text-primary-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}>
              {t}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="rounded-lg border border-red-200 bg-red-50 text-red-700 text-sm px-4 py-2.5">{error}</div>}

      {period && (
        <div className="text-xs text-slate-500 -mb-2">
          <span className="font-semibold text-slate-700">{tab}</span> · {period}{dept ? ` · ${dept === '—' ? 'No department' : dept}` : ''}
          {loading && <span className="ml-2 text-primary-600">updating…</span>}
        </div>
      )}
      {Object.keys(shownSummary).length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {Object.entries(shownSummary).map(([k, v], i) => (
            <StatCard key={k} label={k} value={v} tone={['gold', 'emerald', 'amber', 'violet', 'red'][i % 5]} />
          ))}
        </div>
      )}

      {/* Employee table */}
      <div className="card overflow-hidden">
        {loading && !rows.length ? (
          <div className="p-14 text-center text-sm text-slate-400"><Spinner className="mx-auto mb-2 text-primary-400" />Loading report…</div>
        ) : !shown.length ? (
          <div className="p-14 text-center text-sm font-medium text-slate-700">
            {period ? 'No tasks in this period.' : 'Select a date range and click Generate.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-100/80">
                <tr>
                  <SortTh k="name" sort={sort} onSort={toggleSort} className="min-w-[200px]">
                    Employee <span className="normal-case font-normal text-slate-400">(click for breakdown)</span>
                  </SortTh>
                  <SortTh k="total" sort={sort} onSort={toggleSort} center>Total</SortTh>
                  <SortTh k="pending" sort={sort} onSort={toggleSort} center>Pending</SortTh>
                  <SortTh k="completed" sort={sort} onSort={toggleSort} center>Completed</SortTh>
                  <SortTh k="delayed" sort={sort} onSort={toggleSort} center>Delayed</SortTh>
                  <SortTh k="nextWeek" sort={sort} onSort={toggleSort} center>📅 Next Week Plan</SortTh>
                  <SortTh k="score" sort={sort} onSort={toggleSort} className="min-w-[230px]">Overall Score</SortTh>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const g = grade(r.score, r.total);
                  return (
                    <tr key={r.name} onClick={() => openDetail(r)} className="border-t border-slate-100 hover:bg-primary-50/40 cursor-pointer transition">
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-primary-700 underline underline-offset-2 decoration-primary-300">{r.name}</div>
                        <div className="text-[11.5px] text-slate-500">{r.department || '—'}</div>
                      </td>
                      <td className="px-4 py-3.5 text-center font-bold text-slate-800 tabular-nums">{r.total}</td>
                      <td className="px-4 py-3.5 text-center font-semibold text-red-600 tabular-nums">{r.pending}</td>
                      <td className="px-4 py-3.5 text-center font-semibold text-emerald-600 tabular-nums">{r.completed}</td>
                      <td className="px-4 py-3.5 text-center font-semibold text-red-600 tabular-nums">{r.delayed}</td>
                      <td className="px-4 py-3.5 text-center text-slate-600 tabular-nums">{r.nextWeek || '—'}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1 mb-1">
                          {TYPE_ORDER.filter((t) => r.parts?.[t]?.total).map((t) => {
                            const ps = r.parts[t].score;
                            return (
                              <span key={t} className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${grade(ps, 1).chip}`}>
                                {TYPE_META[t].short}: {ps}%
                              </span>
                            );
                          })}
                        </div>
                        <div className={`text-base font-bold tabular-nums ${g.text}`}>{r.score}%</div>
                        <div className={`text-[10.5px] font-medium ${g.text}`}>{g.label}</div>
                        <div className="mt-1 h-1.5 w-full bg-slate-200 rounded-full overflow-hidden">
                          <div className={`h-full rounded-full ${g.bar}`} style={{ width: `${Math.max(0, Math.min(r.score, 100))}%` }} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {modal && <DetailModal modal={modal} tab={tab} onClose={() => setModal(null)} />}
    </div>
  );
}

function SortTh({ k, sort, onSort, center, className = '', children }) {
  const active = sort.key === k;
  return (
    <th onClick={() => onSort(k)}
      className={`table-th select-none cursor-pointer hover:text-slate-900 whitespace-nowrap ${center ? 'text-center' : ''} ${className}`}>
      {children}
      <span className={`ml-1 ${active ? 'text-primary-600' : 'text-slate-300'}`}>{active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
    </th>
  );
}

const STATUS = {
  done:    { label: 'Done',    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  pending: { label: 'Pending', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  delayed: { label: 'Pending', cls: 'bg-red-50 text-red-700 border-red-200' },
  revise:  { label: 'Revise',  cls: 'bg-orange-50 text-orange-700 border-orange-200' },
};

function DetailModal({ modal, tab, onClose }) {
  const { row, tasks } = modal;
  const [full,   setFull]   = useState(false);
  const [type,   setType]   = useState('');
  const [status, setStatus] = useState('');
  const [q,      setQ]      = useState('');

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const types = TYPE_ORDER.filter((t) => row.parts?.[t]);
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (tasks || []).filter((t) => (!type || t.type === type)
      && (!status || (status === 'next' ? t.nextWeek : !t.nextWeek && (status === 'pending' ? t.status !== 'done' : t.status === status)))
      && (!needle || [t.description, t.assignedBy, t.remark].some((v) => String(v || '').toLowerCase().includes(needle))));
  }, [tasks, type, status, q]);

  const groups = [];
  for (const t of TYPE_ORDER) {
    const list = filtered.filter((x) => x.type === t && !x.nextWeek);
    if (list.length) groups.push({ key: t, title: `${TYPE_META[t].icon} ${TYPE_META[t].label} (${list.length} tasks)`, score: row.parts?.[t]?.score, list });
  }
  const next = filtered.filter((x) => x.nextWeek);
  if (next.length) groups.push({ key: 'next', title: `📅 Next Week Plan (${next.length} tasks)`, list: next });

  const g = grade(row.score, row.total);
  const typeTitle = tab === 'All MIS' ? 'Checklist + Delegation + FMS' : tab.replace(' MIS', '');

  return (
    <div className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-50 flex items-start justify-center overflow-y-auto p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}
        className={`bg-white rounded-2xl shadow-2xl w-full flex flex-col ${full ? 'max-w-none h-[calc(100vh-2rem)]' : 'max-w-6xl max-h-[90vh] mt-6'}`}>
        <div className="flex items-center gap-3 px-6 py-4 border-b border-slate-100">
          <h2 className="flex-1 text-base font-bold text-slate-900">
            {row.name} — All Tasks ({typeTitle})
            {row.department && <span className="ml-2 text-xs font-normal text-slate-500">{row.department}</span>}
          </h2>
          <button onClick={() => setFull((f) => !f)} className="btn-ghost w-8 h-8 !p-0" title={full ? 'Exit full screen' : 'Full screen'}>⛶</button>
          <button onClick={onClose} className="btn-ghost w-8 h-8 !p-0" title="Close">✕</button>
        </div>

        <div className="mx-6 mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
          <div className="flex flex-wrap items-stretch gap-3">
            <div className="pr-4">
              <div className="text-[10.5px] font-bold uppercase tracking-wider text-slate-500">Overall MIS Score</div>
              <div className={`text-3xl font-extrabold tabular-nums ${g.text}`}>{row.score}%</div>
              <div className={`text-[11px] font-medium ${g.text}`}>{g.label}</div>
            </div>
            {types.map((t) => {
              const p = row.parts[t];
              const pg = grade(p.score, p.total);
              return (
                <button key={t} onClick={() => setType((cur) => (cur === t ? '' : t))}
                  className={`min-w-[140px] text-left rounded-lg border bg-white px-3 py-2 transition ${type === t ? 'border-primary-400 ring-2 ring-primary-100' : 'border-slate-200 hover:border-slate-300'}`}>
                  <div className="text-[10.5px] font-bold uppercase tracking-wider text-slate-600">{TYPE_META[t].icon} {TYPE_META[t].label}</div>
                  <div className={`text-lg font-bold tabular-nums ${p.total ? pg.text : 'text-slate-400'}`}>{p.total ? `${p.score}%` : '—'}</div>
                  <div className="text-[11px] text-slate-500">{p.total} task(s) · {p.completed} done</div>
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-4 text-sm font-semibold">
            <span className="text-slate-700">Total: {row.total}</span>
            <span className="text-emerald-600">Done: {row.completed}</span>
            <span className="text-amber-600">Pending: {row.pending}</span>
            <span className="text-red-600">Delayed: {row.delayed}</span>
            {row.nextWeek > 0 && <span className="text-slate-500">Next week: {row.nextWeek}</span>}
          </div>
          <div className="flex flex-wrap gap-2 items-center">
            <select value={type} onChange={(e) => setType(e.target.value)} className="input !w-40 !py-1.5 text-sm">
              <option value="">All types</option>
              {types.map((t) => <option key={t} value={t}>{TYPE_META[t].label}</option>)}
            </select>
            <select value={status} onChange={(e) => setStatus(e.target.value)} className="input !w-44 !py-1.5 text-sm">
              <option value="">All statuses</option>
              <option value="done">Done</option>
              <option value="pending">Pending (all)</option>
              <option value="delayed">Overdue</option>
              <option value="revise">Revise</option>
              <option value="next">Next week plan</option>
            </select>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="🔍 Search task / assigned by / remark…" className="input !w-80 !py-1.5 text-sm" />
            <button onClick={() => { setType(''); setStatus(''); setQ(''); }} className="btn-secondary !py-1.5 text-sm">Reset</button>
            <span className="text-xs text-slate-500">{filtered.length} rows</span>
          </div>
        </div>

        <div className="px-6 pt-4 pb-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-500">All tasks in date range</div>
        <div className="flex-1 overflow-auto mx-6 mb-4 border border-slate-200 rounded-xl min-h-[200px]">
          {tasks === null ? (
            <div className="p-10 text-center text-sm text-slate-400"><Spinner className="mx-auto mb-2 text-primary-400" />Loading…</div>
          ) : !groups.length ? (
            <div className="p-10 text-center text-sm text-slate-400">No tasks found.</div>
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-slate-50 z-10">
                <tr>
                  <th className="table-th">Description</th>
                  <th className="table-th">Assigned By</th>
                  <th className="table-th">Due Date</th>
                  <th className="table-th">Status</th>
                  <th className="table-th">Completed Date</th>
                  <th className="table-th">Remark</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((grp) => (
                  <GroupRows key={grp.key} grp={grp} />
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="px-6 py-3 border-t border-slate-100 flex justify-end">
          <button onClick={onClose} className="btn-secondary">Close</button>
        </div>
      </div>
    </div>
  );
}

function GroupRows({ grp }) {
  const gg = grp.score == null ? null : grade(grp.score, 1);
  return (
    <>
      <tr className="bg-slate-50/80 border-t border-slate-200">
        <td colSpan={6} className={`px-4 py-2 text-[13px] font-bold ${gg ? gg.text : 'text-slate-600'}`}>
          {grp.title}{gg ? ` — Score: ${grp.score}%` : ''}
        </td>
      </tr>
      {grp.list.map((t, i) => {
        const st = STATUS[t.status] || { label: t.status, cls: 'bg-slate-50 text-slate-600 border-slate-200' };
        return (
          <tr key={`${grp.key}-${i}`} className="border-t border-slate-100">
            <td className="px-4 py-2.5 text-slate-800 max-w-[420px]">{t.description}</td>
            <td className="px-4 py-2.5 text-slate-500 whitespace-nowrap">{t.assignedBy || '—'}</td>
            <td className="px-4 py-2.5 text-slate-600 whitespace-nowrap tabular-nums">{dmy(t.dueDate)}</td>
            <td className="px-4 py-2.5"><span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${st.cls}`}>{t.nextWeek ? 'Planned' : st.label}</span></td>
            <td className="px-4 py-2.5 whitespace-nowrap text-[12.5px]">
              {t.status === 'done' ? <span className="text-emerald-700">{dmy(t.completedDate)}</span>
                : t.status === 'delayed' && !t.nextWeek ? <span className="text-red-600 font-semibold">⏰ Overdue</span>
                : <span className="text-slate-400">—</span>}
            </td>
            <td className="px-4 py-2.5 text-slate-500 max-w-[220px] text-[12.5px]">{t.remark || '—'}</td>
          </tr>
        );
      })}
    </>
  );
}

// yyyy-mm-dd → dd-mm-yyyy; anything else (an FMS actual like
// "10/12/2026 14:22:00") is shown as written.
function dmy(v) {
  if (!v) return '—';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(v);
}

// Score bands — "Perfect" used to show for anything ≥ 0%, a 25% included.
function grade(score, total) {
  if (!total || score == null) return { label: 'No tasks', text: 'text-slate-400', bar: 'bg-slate-300', chip: 'bg-slate-50 text-slate-500 border-slate-200' };
  if (score >= 90) return { label: 'Excellent', text: 'text-emerald-600', bar: 'bg-emerald-500', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  if (score >= 70) return { label: 'Good', text: 'text-lime-600', bar: 'bg-lime-500', chip: 'bg-lime-50 text-lime-700 border-lime-200' };
  if (score >= 40) return { label: 'Average', text: 'text-amber-600', bar: 'bg-amber-500', chip: 'bg-amber-50 text-amber-700 border-amber-200' };
  return { label: 'Needs Improvement', text: 'text-red-500', bar: 'bg-red-500', chip: 'bg-red-50 text-red-700 border-red-200' };
}

function Spinner({ className = '' }) {
  return (
    <svg className={`w-4 h-4 animate-spin ${className}`} viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" strokeOpacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
