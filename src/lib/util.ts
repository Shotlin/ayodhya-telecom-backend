import { randomBytes, randomInt } from 'node:crypto';

export type J = Record<string, any>;

export const rid = (prefix: string, bytes = 9) => `${prefix}_${randomBytes(bytes).toString('base64url')}`;
export const digits4 = () => String(randomInt(0, 10_000)).padStart(4, '0');
export const digitsOnly = (s: string) => String(s ?? '').replace(/\D/g, '');

/** The last ten digits, so +91 and 0 in front do not make a second person. */
export const phone10 = (s: string) => {
  const d = digitsOnly(s);
  return d.length > 10 ? d.slice(-10) : d;
};
export const mobileOk = (s: string) => /^[6-9]\d{9}$/.test(s);

/** A real IMEI has 15 digits and its last one is a checksum (Luhn). */
export function imeiOk(s: string): boolean {
  if (!/^\d{15}$/.test(s) || /^(\d)\1+$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let x = s.charCodeAt(i) - 48;
    if (i % 2 === 1) {
      x *= 2;
      if (x > 9) x -= 9;
    }
    sum += x;
  }
  return sum % 10 === 0;
}

/** An IMEI or serial as it is stored: capitals, no spaces or dashes. */
export const serialKey = (s: unknown) => String(s ?? '').toUpperCase().replace(/[\s-]/g, '');

export const gstinShape = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const gstinOk = (s: string) => gstinShape.test(s.toUpperCase());

/** The 15th character of a real GSTIN is worked out from the first 14. */
export function gstinChecksumOk(s: string): boolean {
  if (!gstinOk(s)) return false;
  const set = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = set.indexOf(s[i].toUpperCase()) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return set[(36 - (sum % 36)) % 36] === s[14].toUpperCase();
}

export const ifscOk = (s: string) => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(s.trim().toUpperCase());
export const upiOk = (s: string) => /^[A-Za-z0-9._-]{2,}@[A-Za-z]{2,}$/.test(s.trim());

/** Money typed or stored as anything becomes whole rupees. */
export const int = (v: unknown, or = 0) => {
  const n = typeof v === 'number' ? v : Number(v);
  return v === null || v === '' || v === undefined || !Number.isFinite(n) ? or : Math.round(n);
};

/** Dart and most calculators round halves away from zero. */
export const round0 = (n: number) => Math.sign(n) * Math.round(Math.abs(n));

/** Chat must not become a way to swap phone numbers. */
export const hidePhones = (s: string) => s.replace(/(?:\+?\d[\s\-.]?){10,}/g, '••••••••••');

/* ---------- time, always India ---------- */
export const IST = 330 * 60_000;
export const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const local = (ms: number) => new Date(ms + IST);
export const istDay = (ms = Date.now()) => local(ms).toISOString().slice(0, 10);
export const clock = (ms: number) => {
  const d = local(ms);
  const h = d.getUTCHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
export const dayName = (ms: number, now = Date.now()) => {
  const d = local(ms);
  if (istDay(ms) === istDay(now)) return 'Today';
  if (istDay(ms) === istDay(now - 86_400_000)) return 'Yesterday';
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
};

export const states: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland',
  '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra, Nagar Haveli and Daman, Diu', '27': 'Maharashtra',
  '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
};
