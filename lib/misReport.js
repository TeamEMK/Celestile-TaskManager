// MIS report data — one task list per employee across Delegation, FMS and
// Checklist, so the summary table, the type-wise score chips and the
// per-employee breakdown popup are all built from the same rows
// (14-12-2026: "ese bnao report, sort and clickable").
import { pool, ensureSchema } from '@/lib/db';
import { forEachFmsMisRow } from '@/lib/fmsSheet';

export const MIS_TYPES = ['delegation', 'fms', 'checklist'];
const TAB_TYPE = { 'Delegation MIS': 'delegation', 'FMS MIS': 'fms', 'Checklist MIS': 'checklist' };

export const misKey = (n) => String(n || '').trim().toLowerCase().replace(/\s+/g, ' ');

const dstr = (v) => {
  if (!v) return '';
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
};
const addDays = (iso, n) => {
  const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// 0–100 for completion, minus up to 50 for work past its due date.
export function misScore(s) {
  return s.total > 0 ? Math.round((s.completed / s.total) * 100 - (s.delayed / s.total) * 50) : null;
}

/**
 * Every task in [start, end] plus the following week's plan, as flat rows:
 * { type, owner, description, assignedBy, dueDate, status, completedDate,
 *   remark, nextWeek }. `types` limits which sources are read.
 */
async function collectTasks(start, end, types) {
  await ensureSchema();
  const today = new Date().toISOString().slice(0, 10);
  const nextEnd = addDays(end, 7);
  const out = [];

  const jobs = [];
  if (types.includes('delegation')) {
    jobs.push((async () => {
      const [[dels], [users]] = await Promise.all([
        pool.query('SELECT id, description, doer, status, due_date, created_at, completed_at, delegated_by, remarks FROM delegations'),
        pool.query('SELECT id, name FROM users'),
      ]);
      const nameById = Object.fromEntries(users.map((u) => [String(u.id), u.name]));
      for (const d of dels) {
        const day = dstr(d.due_date) || dstr(d.created_at);
        if (!day || day < start || day > nextEnd) continue;
        const done = d.status === 'done';
        const nextWeek = day > end;
        if (nextWeek && done) continue;
        out.push({
          type: 'delegation', owner: String(d.doer || 'Unknown').trim(),
          description: String(d.description || '').slice(0, 160),
          assignedBy: nameById[String(d.delegated_by)] || d.delegated_by || '—',
          dueDate: day,
          status: done ? 'done' : (d.status === 'revise' || d.status === 'revise_requested') ? 'revise'
            : day < today ? 'delayed' : 'pending',
          completedDate: done ? dstr(d.completed_at) : '',
          remark: String(d.remarks || '').trim(),
          nextWeek,
        });
      }
    })());
  }

  if (types.includes('fms')) {
    jobs.push(forEachFmsMisRow(start, nextEnd, (r) => {
      const nextWeek = r.planDate > end;
      if (nextWeek && r.done) return;
      for (const owner of r.owners) {
        out.push({
          type: 'fms', owner,
          description: `${r.fmsName} · ${r.stepName}${r.orderNo ? ` (${r.orderNo})` : ''}`,
          assignedBy: '—', dueDate: r.planDate || '',
          status: r.done ? 'done' : r.delayed ? 'delayed' : 'pending',
          completedDate: r.done ? r.actualValue : '',
          remark: r.delayReason || '',
          nextWeek,
        });
      }
    }).catch((e) => console.error('[MIS] FMS read failed:', e.message)));
  }

  if (types.includes('checklist')) {
    jobs.push((async () => {
      const [[masters], [completions]] = await Promise.all([
        pool.query('SELECT id, task, assigned_to, frequency FROM masters'),
        pool.query('SELECT master_id, completed_at, date FROM checklist_completions WHERE date BETWEEN ? AND ?', [start, end])
          .catch(() => [[]]),
      ]);
      const lastDone = {};
      for (const c of completions) {
        const k = String(c.master_id), when = dstr(c.completed_at) || dstr(c.date);
        if (!lastDone[k] || when > lastDone[k]) lastDone[k] = when;
      }
      for (const m of masters) {
        const doneOn = lastDone[String(m.id)];
        out.push({
          type: 'checklist', owner: String(m.assigned_to || 'Unknown').trim(),
          description: String(m.task || '—'), assignedBy: m.frequency || '—',
          dueDate: end,
          status: doneOn ? 'done' : end < today ? 'delayed' : 'pending',
          completedDate: doneOn || '', remark: '', nextWeek: false,
        });
      }
    })());
  }

  await Promise.all(jobs);
  return out;
}

const blank = () => ({ total: 0, completed: 0, pending: 0, delayed: 0, revised: 0 });
function tally(s, t) {
  s.total++;
  if (t.status === 'done') s.completed++;
  else {
    s.pending++;
    if (t.status === 'delayed') s.delayed++;
    if (t.status === 'revise') s.revised++;
  }
}

/** Per-employee summary rows for one MIS tab. */
export async function misSummary(start, end, tab) {
  const types = TAB_TYPE[tab] ? [TAB_TYPE[tab]] : MIS_TYPES;
  const [tasks, [users]] = await Promise.all([
    collectTasks(start, end, types),
    pool.query('SELECT name, department FROM users'),
  ]);
  // One department per spelling (14-12-2026: "Designer" and "designer"
  // showed as two — "ek mein club kar do"): case, stray quotes and spaces
  // don't make a new department; the capitalised spelling is shown.
  const deptClean = (d) => String(d || '').replace(/["']/g, '').replace(/\s+/g, ' ').trim();
  const deptName = {};
  for (const u of users) {
    const d = deptClean(u.department), k = d.toLowerCase();
    if (d && (!deptName[k] || (/^[a-z]/.test(deptName[k]) && /^[A-Z]/.test(d)))) deptName[k] = d;
  }
  const deptOf = {};
  for (const u of users) {
    const d = deptClean(u.department);
    deptOf[misKey(u.name)] = d ? deptName[d.toLowerCase()] : '';
  }

  const emp = {};
  for (const t of tasks) {
    const k = misKey(t.owner) || 'unknown';
    const e = emp[k] || (emp[k] = {
      name: t.owner, department: deptOf[k] || '', nextWeek: 0, ...blank(),
      parts: Object.fromEntries(types.map((x) => [x, blank()])),
    });
    if (t.nextWeek) { e.nextWeek++; continue; }
    tally(e, t); tally(e.parts[t.type], t);
  }
  const rows = Object.values(emp)
    .filter((e) => e.total > 0 || e.nextWeek > 0)
    .map((e) => {
      for (const p of Object.values(e.parts)) p.score = misScore(p);
      return { ...e, score: misScore(e) ?? 0 };
    });
  const sum = (f) => rows.reduce((s, e) => s + e[f], 0);
  const summary = {
    'Total Tasks': sum('total'), 'Employees': rows.length,
    'Completed': sum('completed'), 'Pending': sum('pending'), 'Delayed': sum('delayed'),
  };
  return { rows, summary, types };
}

/** One employee's task rows (in range + next week's plan) for the popup. */
export async function misEmployeeTasks(start, end, tab, employee) {
  const types = TAB_TYPE[tab] ? [TAB_TYPE[tab]] : MIS_TYPES;
  const want = misKey(employee);
  const tasks = (await collectTasks(start, end, types)).filter((t) => misKey(t.owner) === want);
  const order = { delegation: 1, fms: 2, checklist: 0 };
  return tasks.sort((a, b) => (order[a.type] - order[b.type])
    || (a.nextWeek - b.nextWeek) || String(a.dueDate).localeCompare(String(b.dueDate)));
}
