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
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { storePdfRecord } from '@/lib/intakePdf';
import { getDrive } from '@/lib/googleDrive';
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
  const { url } = await storePdfRecord({
    kind: 'blocking', fmsName: 'Slab Blocking', submittedBy: blockedBy, at: new Date().toISOString(),
    orderNo, client, area, total: round(total),
    slabs: slabs.map((s) => ({
      slab: s.slab || '', material: s.material || '', thickness: s.thickness || '',
      sizeL: s.sizeL || '', sizeW: s.sizeW || '', sft: round(sftOf(s)), block: s.block || '', key: s.key || '',
      photo: s.slabPhoto || '',
    })),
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

/* ── the PDF (rendered when WhatsApp fetches the link) ─────────────────── */

const PW = 595.28, PH = 841.89, PM = 36;
const DARK = rgb(42 / 255, 34 / 255, 24 / 255);
const HEAD = rgb(36 / 255, 48 / 255, 32 / 255);
const MUTED = rgb(110 / 255, 100 / 255, 88 / 255);
const CARD = rgb(250 / 255, 247 / 255, 242 / 255);
const winAnsi = (s) => String(s ?? '').replace(/[^ -~ -ÿ]/g, '?');

// The slab photo from Drive ("…/file/d/<id>/view" — what the stock entry
// form saved). null when it can't be read or isn't a JPG / PNG.
async function slabPhoto(link) {
  const m = String(link || '').match(/\/d\/([\w-]{10,})|[?&]id=([\w-]{10,})|\/api\/drive\/([\w-]{10,})/);
  const id = m && (m[1] || m[2] || m[3]);
  if (!id) return null;
  try {
    const r = await getDrive().files.get({ fileId: id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer', timeout: 20000 });
    return Buffer.from(r.data);
  } catch (e) {
    console.error('[blocking pdf] photo', id, e.message);
    return null;
  }
}

export async function generateBlockingPdf(rec) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page = doc.addPage([PW, PH]);
  let y = PH - PM;
  const text = (t, x, yy, size = 10, f = font, color = DARK) => page.drawText(winAnsi(t), { x, y: yy, size, font: f, color });

  page.drawRectangle({ x: PM, y: y - 34, width: PW - 2 * PM, height: 34, color: HEAD });
  text('Slab Blocking', PM + 10, y - 22, 14, bold, rgb(1, 1, 1));
  y -= 50;
  const when = new Date(rec.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  text(`Blocked ${when}${rec.submittedBy ? ` by ${rec.submittedBy}` : ''}`, PM, y, 9, font, MUTED);
  y -= 20;
  for (const [l, v] of [['Order No.', rec.orderNo], ['Client', rec.client || '-'], ['Area', rec.area || '-'],
    ['Slabs blocked', String((rec.slabs || []).length)], ['Total SFT', String(rec.total ?? '')]]) {
    text(l, PM + 6, y, 10, bold); text(v, PM + 140, y, 10); y -= 16;
  }
  y -= 8;

  const IMG_W = 230, IMG_H = 170, CARD_H = IMG_H + 20;
  for (const s of rec.slabs || []) {
    if (y - CARD_H < PM) { page = doc.addPage([PW, PH]); y = PH - PM; }
    page.drawRectangle({ x: PM, y: y - CARD_H, width: PW - 2 * PM, height: CARD_H, color: CARD });
    let ty = y - 20;
    text(`Slab ${s.slab || '-'}`, PM + 10, ty, 13, bold); ty -= 20;
    for (const [l, v] of [
      ['Material', [s.material, s.thickness].filter(Boolean).join(' ')],
      ['Size', s.sizeL && s.sizeW ? `${s.sizeL} x ${s.sizeW}` : '-'],
      ['SFT', String(s.sft)],
      ['Block', s.block && s.block !== '-' ? s.block : '-'],
      ['Lot', s.key || '-'],
    ]) { text(l, PM + 10, ty, 9.5, bold, MUTED); text(v || '-', PM + 70, ty, 9.5); ty -= 15; }

    const bytes = s.photo ? await slabPhoto(s.photo) : null;
    let img = null;
    if (bytes) {
      try { img = bytes[0] === 0x89 ? await doc.embedPng(bytes) : await doc.embedJpg(bytes); } catch { img = null; }
    }
    const ix = PW - PM - IMG_W - 10, iy = y - 10 - IMG_H;
    if (img) {
      const sc = Math.min(IMG_W / img.width, IMG_H / img.height);
      const w = img.width * sc, h = img.height * sc;
      page.drawImage(img, { x: ix + (IMG_W - w) / 2, y: iy + (IMG_H - h) / 2, width: w, height: h });
    } else {
      page.drawRectangle({ x: ix, y: iy, width: IMG_W, height: IMG_H, borderColor: MUTED, borderWidth: 0.5 });
      text(s.photo ? 'Photo could not be loaded' : 'No photo on this slab', ix + 40, iy + IMG_H / 2, 9, font, MUTED);
    }
    y -= CARD_H + 10;
  }
  return doc.save();
}
