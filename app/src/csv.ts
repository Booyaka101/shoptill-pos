import { getCurrency } from './money';

// A spreadsheet opens a cell starting with one of these as a formula.
const FORMULA = /^\s*[=+\-@\t\r]/;

export interface CsvOptions {
  delimiter?: string;
  decimalSeparator?: string;
  bom?: boolean;
}

function cell(v: string | number, delimiter: string, decimalSeparator: string) {
  if (typeof v === 'number') {
    const num = decimalSeparator !== '.' ? String(v).replace('.', decimalSeparator) : String(v);
    return num.includes(delimiter) ? `"${num}"` : num;
  }
  const s = FORMULA.test(v) ? `'${v}` : v;
  return s.includes(delimiter) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const toCsv = (rows: (string | number)[][], opts?: CsvOptions) => {
  const curDec = getCurrency().decimal_separator;
  const decimalSeparator = opts?.decimalSeparator ?? (curDec === ',' ? ',' : '.');
  const delimiter = opts?.delimiter ?? (decimalSeparator === ',' ? ';' : ',');
  const body = rows.map((r) => r.map((v) => cell(v, delimiter, decimalSeparator)).join(delimiter)).join('\r\n');
  return opts?.bom ? `\uFEFF${body}` : body;
};
