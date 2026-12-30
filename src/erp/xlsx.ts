// GSTR-1 written into the official GSTN offline-tool template (assets/gstr1-template-v2.2.xlsx):
// data goes from row 5 of each sheet, in the styles the template already has there.
import { readFile } from 'node:fs/promises';
import { pack, readZip, unpack, writeZip } from '../lib/zip.ts';
import { IST } from '../lib/util.ts';
import type { Cell, Gstr1, Table } from './gstr1.ts';

const SHEETS: Record<keyof Gstr1, string> = {
  b2b: 'sheet2', b2cl: 'sheet4', b2cs: 'sheet6', cdnr: 'sheet8', cdnur: 'sheet10', hsn_b2b: 'sheet19', hsn_b2c: 'sheet20', docs: 'sheet21',
};

const column = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : column(Math.floor(i / 26) - 1) + column(i % 26));
const xml = (s: string) => s.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function cell(ref: string, style: string | undefined, v: Cell): string {
  const s = style ? ` s="${style}"` : '';
  if (v === '') return `<c r="${ref}"${s}/>`;
  if (typeof v === 'number') return `<c r="${ref}"${s}><v>${v}</v></c>`;
  if (typeof v === 'object') return `<c r="${ref}"${s}><v>${Math.floor((v.date + IST) / 86_400_000) + 25569}</v></c>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
}

function fill(sheet: string, table: Table): string {
  const styles = new Map<string, string>();
  const row5 = /<row r="5"[^>]*?>(.*?)<\/row>/s.exec(sheet)?.[1] ?? '';
  for (const m of row5.matchAll(/<c r="([A-Z]+)5"(?: s="(\d+)")?/g)) styles.set(m[1], m[2]);
  const rows = (table.rows.length ? table.rows : [[]]).map((r, i) => {
    const n = 5 + i;
    const cells = r.length ? r.map((v, c) => cell(`${column(c)}${n}`, styles.get(column(c)), v)) : [...styles].map(([col, s]) => cell(`${col}${n}`, s, ''));
    return `<row r="${n}">${cells.join('')}</row>`;
  });
  const from = sheet.search(/<row r="5"[\s>]/);
  const end = sheet.indexOf('</sheetData>');
  if (end < 0) throw new Error('unexpected template');
  return sheet.slice(0, from < 0 ? end : from) + rows.join('') + sheet.slice(end);
}

let template: Buffer | undefined;

export async function gstr1Workbook(data: Gstr1): Promise<Buffer> {
  template ??= await readFile(new URL('../../assets/gstr1-template-v2.2.xlsx', import.meta.url));
  const want = new Map(Object.entries(SHEETS).map(([k, v]) => [`xl/worksheets/${v}.xml`, data[k as keyof Gstr1]]));
  const out = readZip(template).map((e) => {
    const table = want.get(e.name);
    if (table) return pack(e.name, Buffer.from(fill(unpack(e).toString('utf8'), table)));
    // The totals at the top of each sheet are worked out again when the file is opened.
    if (e.name === 'xl/workbook.xml') return pack(e.name, Buffer.from(unpack(e).toString('utf8').replace(/<calcPr[^>]*\/>/, '<calcPr calcId="191029" fullCalcOnLoad="1"/>')));
    return e;
  });
  return writeZip(out);
}
