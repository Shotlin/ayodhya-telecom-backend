// Picks the useful facts out of the words read from a bill, a box label or an ID paper.
// Everything here is a suggestion for a person to check, never taken as true on its own.
import { gstinChecksumOk, imeiOk, serialKey, states } from '../lib/util.ts';

const lines = (t: string) => t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const amount = (s: string) => Math.round(Number(s.replace(/[,\s]/g, '')) || 0);

function imeisIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<!\d)\d[\d ]{13,18}\d(?!\d)/g)) {
    const d = m[0].replace(/\D/g, '');
    if (imeiOk(d)) out.add(d);
    // Two numbers printed side by side, with only a space between.
    else if (d.length === 30) for (const half of [d.slice(0, 15), d.slice(15)]) if (imeiOk(half)) out.add(half);
  }
  return [...out];
}

/** "2026-12-31" from 31/12/2026, 31-Dec-26 and the like; '' when there is none. */
export function findDate(text: string): string {
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const m = /(?<!\d)(\d{1,2})[\s\-/.](\d{1,2}|[A-Za-z]{3,9})[\s\-/.,]+(\d{4}|\d{2})(?!\d)/.exec(text);
  if (!m) return '';
  const day = Number(m[1]);
  const month = /^\d+$/.test(m[2]) ? Number(m[2]) : months.indexOf(m[2].slice(0, 3).toLowerCase()) + 1;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || month > 12 || d.getUTCDate() !== day) return '';
  return d.toISOString().slice(0, 10);
}

export function parseInvoice(text: string) {
  const upper = text.toUpperCase();
  const gstins = [...new Set([...upper.matchAll(/\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]/g)].map((m) => m[0]))];
  const gstin = gstins.find(gstinChecksumOk) ?? gstins[0] ?? '';
  const billNo = /(?:invoice|bill|inv)\s*(?:no|number|#)\.?\s*[:\-]?\s*([A-Z0-9][A-Z0-9/\-]{1,19})/i.exec(text)?.[1] ?? '';
  let total = 0;
  for (const m of text.matchAll(/(?:grand\s*total|net\s*amount|total\s*amount|amount\s*payable|total)\D{0,14}?([\d,]{2,12}(?:\.\d{1,2})?)/gi)) total = Math.max(total, amount(m[1]));
  const supplier = lines(text).find((l) => /[A-Za-z]{3}/.test(l) && !/invoice|bill|original|duplicate|gstin|estimate|cash memo/i.test(l))?.slice(0, 80) ?? '';
  return {
    supplier, gstin, gstinValid: !!gstin && gstinChecksumOk(gstin), state: states[gstin.slice(0, 2)] ?? '', billNo, date: findDate(text), total, imeis: imeisIn(text),
  };
}

export function parseLabel(text: string) {
  const serial = serialKey(/(?:s\/n|serial(?:\s*(?:no|number))?|\bsn\b)\s*[.:#\-]*\s*([A-Z0-9]{6,20})/i.exec(text)?.[1] ?? '');
  const storage = /\b(\d{1,4})\s*GB\b(?!\s*RAM)/i.exec(text)?.[0] ?? '';
  return {
    imeis: imeisIn(text),
    serial,
    model: /model(?:\s*(?:no|number|name))?\s*[.:#\-]+\s*([^\n]{2,40})/i.exec(text)?.[1].trim() ?? '',
    storage: storage.replace(/\s+/g, ' ').toUpperCase(),
    mrp: amount(/M\.?R\.?P\.?\D{0,12}?([\d,]{2,9})/i.exec(text)?.[1] ?? ''),
  };
}

// Aadhaar numbers end in a Verhoeff check digit.
const D = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]];
const P = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]];
export const verhoeffOk = (digits: string) => [...digits].reverse().reduce((c, ch, i) => D[c][P[i % 8][Number(ch)]], 0) === 0;

/** The full Aadhaar number never leaves this function: only its last four digits are given back. */
export function parseId(text: string) {
  const upper = text.toUpperCase();
  const born = /(?:DOB|DATE OF BIRTH|BIRTH)[^\d\n]{0,12}(\d{1,2}[\s\-/.]\d{1,2}[\s\-/.]\d{4})/i.exec(text)?.[1] ?? '';
  const aadhaar = [...text.matchAll(/(?<!\d)[2-9]\d{3}[ \-]?\d{4}[ \-]?\d{4}(?!\d)/g)].map((m) => m[0].replace(/\D/g, '')).find(verhoeffOk);
  const pan = /\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b/.exec(upper)?.[0];
  const dl = /\b[A-Z]{2}[ \-]?\d{2}[ \-]?(?:19|20)\d{2}\d{7}\b/.exec(upper)?.[0];
  const voter = /\b[A-Z]{3}\d{7}\b/.exec(upper)?.[0];
  const kind = aadhaar ? 'Aadhaar' : pan ? 'PAN card' : dl ? 'Driving licence' : voter ? 'Voter card' : '';
  const number = aadhaar ? `XXXX XXXX ${aadhaar.slice(-4)}` : (pan ?? dl ?? voter ?? '');
  return { kind, number, last4: (aadhaar ?? pan ?? dl ?? voter ?? '').replace(/[^A-Z0-9]/g, '').slice(-4), born: findDate(born) };
}
