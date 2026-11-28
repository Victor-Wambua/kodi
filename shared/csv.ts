/** A small RFC 4180 reader: quoted fields, doubled quotes, CRLF or LF, an optional byte-order mark. */
export const MAX_CSV_BYTES = 1_000_000;
export const MAX_CSV_ROWS = 5_000;

export class CsvError extends Error {}

export function parseCsv(text: string): string[][] {
  if (text.length > MAX_CSV_BYTES)
    throw new CsvError('That file is too large. Keep it under 1 MB.');
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    if (row.length > 1 || (row[0] ?? '').trim() !== '') rows.push(row);
    row = [];
    if (rows.length > MAX_CSV_ROWS)
      throw new CsvError(`That file has more than ${MAX_CSV_ROWS} rows.`);
  };
  while (i < src.length) {
    const ch = src[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') endField();
    else if (ch === '\r') {
      if (src[i + 1] === '\n') i += 1;
      endRow();
    } else if (ch === '\n') endRow();
    else field += ch;
    i += 1;
  }
  if (quoted)
    throw new CsvError('A quoted value is never closed. Check the file for a stray quote mark.');
  if (field !== '' || row.length > 0) endRow();
  return rows;
}
