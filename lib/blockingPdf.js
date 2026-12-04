/**
 * Slab blocking → PDF to SKM and Design (04-12-2026: "block karte hi SKM
 * aur designer group mai msg jana chahiye, PDF mai"). One PDF per order +
 * area of a blocking: the slabs just blocked, their material / size / SFT,
 * and the total. Sent through the same signed PDF link as the Factory O2D
 * form PDF (lib/intakePdf.js). Groups are the "SKM" and "Design" slots on
 * FMS → QC Alerts → WhatsApp Groups.
 *
 * Best-effort: the blocking is already saved when this runs.
 */
import { storePdfRecord } from '@/lib/intakePdf';
import { getAlertGroups, resolveTargets } from '@/lib/qcAlerts';
import { sendWhatsAppDocument, isWhatsappConfigured } from '@/lib/whatsapp';

const TARGETS = 'SKM, Design';
const num = (v) => parseFloat(String(v ?? '').replace(/[^\d.]/g, '')) || 0;
const round = (n) => Math.round(n * 100) / 100;
const sftOf = (s) => num(s.sft) || (num(s.sizeL) * num(s.sizeW)) / 144;
const safe = (s) => String(s || '').replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '');

/** slabs: the rows just blocked (one order + area). */
export async function sendBlockingPdf({ orderNo, client = '', area = '', slabs = [], blockedBy = '' }) {
  if (!slabs.length) return { skipped: 'no slabs' };
  if (!isWhatsappConfigured()) return { skipped: 'WhatsApp not configured' };
  const targets = resolveTargets(TARGETS, await getAlertGroups(), { orderNo }).filter((t) => t.jid);
  if (!targets.length) return { skipped: 'no SKM / Design group set' };

  const total = slabs.reduce((a, s) => a + sftOf(s), 0);
  const rows = [
    ['Order No.', orderNo],
    ['Client', client || '-'],
    ['Area', area || '-'],
    ['Slabs blocked', String(slabs.length)],
    ['Total SFT', String(round(total))],
    ...slabs.map((s) => [
      `Slab ${s.slab || '-'}`,
      [
        [s.material, s.thickness].filter(Boolean).join(' '),
        num(s.sizeL) && num(s.sizeW) ? `${s.sizeL} x ${s.sizeW}` : '',
        `${round(sftOf(s))} SFT`,
        s.block && s.block !== '-' ? `Block ${s.block}` : '',
        s.key ? `Lot ${s.key}` : '',
      ].filter(Boolean).join('  |  '),
    ]),
  ];
  const { url } = await storePdfRecord({
    fmsName: 'Slab Blocking', submittedBy: blockedBy, at: new Date().toISOString(), orderNo, rows,
  });
  const caption = `🟥 *Slabs blocked* — ${orderNo}${client ? ` · ${client}` : ''}\n📍 ${area || '-'} · ${slabs.length} slab(s) · ${round(total)} SFT${blockedBy ? `\n👤 ${blockedBy}` : ''}`;
  const file = `${safe(orderNo) || 'Order'}-${safe(area) || 'area'}-blocking.pdf`;
  const sent = [];
  for (const t of targets) {
    const r = await sendWhatsAppDocument(t.jid, url, file, caption).catch((e) => ({ ok: false, error: e.message }));
    sent.push({ group: t.name, ok: !!r?.ok });
  }
  return { sent };
}
