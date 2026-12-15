import * as XLSX from 'xlsx';
import Papa from 'papaparse';

export interface ParsedWorksheet {
  name: string;
  headers: string[];
  rows: Record<string, unknown>[];
  rawRowCount: number;
  headerRowIndex: number;
  detectedTallyHeader: boolean;
}

export interface ParsedSpreadsheet {
  fileName: string;
  fileType: 'xlsx' | 'xls' | 'csv';
  sheetNames: string[];
  activeSheet: string;
  sheets: Record<string, ParsedWorksheet>;
}

const MONTHS_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Parse Excel serial numbers, Indian date formats (DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY),
 * and ISO YYYY-MM-DD strings into YYYY-MM-DD.
 */
export function parseIndianDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;

  if (value instanceof Date) {
    if (isNaN(value.getTime())) return null;
    return formatYmd(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }

  // Excel serial number (days since 1899-12-30)
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 1 && value <= 100000) {
      const parsed = XLSX.SSF.parse_date_code(value);
      if (parsed && isValidCalendarDate(parsed.y, parsed.m, parsed.d)) {
        return formatYmd(parsed.y, parsed.m, parsed.d);
      }
    }
    return null;
  }

  const raw = String(value).trim();
  if (!raw) return null;

  // Numeric string representing Excel serial (e.g. "46005")
  if (/^\d{5}(\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (num >= 20000 && num <= 80000) {
      const parsed = XLSX.SSF.parse_date_code(num);
      if (parsed && isValidCalendarDate(parsed.y, parsed.m, parsed.d)) {
        return formatYmd(parsed.y, parsed.m, parsed.d);
      }
    }
  }

  // ISO YYYY-MM-DD or YYYY/MM/DD (with optional time)
  const isoMatch = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (isValidCalendarDate(y, m, d)) {
      return formatYmd(y, m, d);
    }
    return null;
  }

  // Indian DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY (2 or 4 digit year)
  const dmyMatch = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:\s.*)?$/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    let y = Number(dmyMatch[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (isValidCalendarDate(y, m, d)) {
      return formatYmd(y, m, d);
    }
    return null;
  }

  // Tally format: DD-MMM-YYYY, DD-MMM-YY, DD MMM YYYY (e.g. 14-Dec-2026)
  const dMonYMatch = raw.match(/^(\d{1,2})[\s/-]([A-Za-z]{3,9})[\s/-](\d{2,4})$/);
  if (dMonYMatch) {
    const d = Number(dMonYMatch[1]);
    const m = MONTHS_MAP[dMonYMatch[2].toLowerCase()];
    let y = Number(dMonYMatch[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (m && isValidCalendarDate(y, m, d)) {
      return formatYmd(y, m, d);
    }
    return null;
  }

  return null;
}

export interface ParsedCurrencyResult {
  amount: number | null;
  direction?: 'debit' | 'credit';
  isNegative: boolean;
}

/**
 * Parse Indian currency formatting (₹1,25,000.50, Rs. 5000, 12,000 Dr, (500))
 */
export function parseIndianCurrency(value: unknown): ParsedCurrencyResult {
  if (value === null || value === undefined || value === '') {
    return { amount: null, isNegative: false };
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { amount: null, isNegative: false };
    const rounded = Math.round(value * 100) / 100;
    return {
      amount: Math.abs(rounded),
      isNegative: rounded < 0,
      direction: rounded < 0 ? 'credit' : 'debit',
    };
  }

  let raw = String(value).trim();
  if (!raw) return { amount: null, isNegative: false };

  let direction: 'debit' | 'credit' | undefined;
  if (/\bdr\.?$/i.test(raw)) {
    direction = 'debit';
    raw = raw.replace(/\bdr\.?$/i, '').trim();
  } else if (/\bcr\.?$/i.test(raw)) {
    direction = 'credit';
    raw = raw.replace(/\bcr\.?$/i, '').trim();
  }

  let isNegative = false;
  if (/^\(.*\)$/.test(raw)) {
    isNegative = true;
    raw = raw.slice(1, -1).trim();
  }

  // Strip currency symbols, commas, and whitespace
  const cleaned = raw.replace(/[₹,\s]/g, '').replace(/^(rs\.?|inr)/i, '').trim();
  if (!cleaned) return { amount: null, isNegative: false };

  if (!/^[+-]?\d+(\.\d+)?$/.test(cleaned)) {
    return { amount: null, isNegative: false };
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num)) return { amount: null, isNegative: false };

  if (num < 0) isNegative = true;
  const absRounded = Math.round(Math.abs(num) * 100) / 100;

  return {
    amount: absRounded,
    direction: direction || (isNegative ? 'credit' : undefined),
    isNegative,
  };
}

/**
 * Preserve original string representation for phones/IDs while stripping invisible whitespace.
 */
export function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return Number.isInteger(value) ? String(value) : String(value);
  }
  return String(value).trim();
}

/**
 * Normalize phone number for matching without discarding leading zeros on original storage if needed.
 */
export function normalizePhoneForMatch(phone: unknown): string {
  const digits = stringifyCell(phone).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

export function cleanPhoneDisplay(phone: unknown): string {
  const raw = stringifyCell(phone);
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  // Keep leading zeros if user explicitly supplied e.g. landline or 11-digit code
  if (/^0\d+$/.test(raw)) {
    return raw;
  }
  return digits || raw;
}

export function isValidPhone(phone: string): boolean {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 13;
}

export function isValidGSTIN(gstin: string): boolean {
  if (!gstin) return true;
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstin.trim().toUpperCase());
}

/**
 * Detect header row index from a 2D worksheet matrix.
 * Skips Tally banner/title rows that typically have only 1 non-empty cell.
 */
export function detectHeaderRowIndex(matrix: unknown[][]): { headerRowIndex: number; detectedTallyHeader: boolean } {
  let detectedTallyHeader = false;
  const maxScan = Math.min(matrix.length, 15);

  for (let r = 0; r < maxScan; r++) {
    const row = matrix[r] || [];
    const nonEmpty = row
      .map((cell) => stringifyCell(cell))
      .filter((v) => v.length > 0);

    if (nonEmpty.length === 1) {
      const text = nonEmpty[0].toLowerCase();
      if (
        text.includes('tally') ||
        text.includes('sundry debtors') ||
        text.includes('sales register') ||
        text.includes('bills receivable') ||
        text.includes('ledger')
      ) {
        detectedTallyHeader = true;
      }
    }

    if (nonEmpty.length >= 2) {
      return { headerRowIndex: r, detectedTallyHeader };
    }
  }

  return { headerRowIndex: 0, detectedTallyHeader };
}

function makeUniqueHeaders(rawHeaders: unknown[]): string[] {
  const seen = new Map<string, number>();
  return rawHeaders.map((cell, idx) => {
    const base = stringifyCell(cell) || `Column_${idx + 1}`;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });
}

function isRowBlank(row: unknown[]): boolean {
  return row.every((cell) => stringifyCell(cell) === '');
}

function isSummaryFooterRow(rowObj: Record<string, unknown>, headers: string[]): boolean {
  const firstVal = stringifyCell(rowObj[headers[0]]).toLowerCase();
  return firstVal === 'grand total' || firstVal === 'total';
}

/**
 * Convert a SheetJS worksheet into structured headers & rows.
 */
export function extractWorksheetData(
  sheet: XLSX.WorkSheet,
  sheetName: string,
  overrideHeaderRow?: number
): ParsedWorksheet {
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: true,
    defval: '',
    blankrows: false,
  });

  if (matrix.length === 0) {
    return {
      name: sheetName,
      headers: [],
      rows: [],
      rawRowCount: 0,
      headerRowIndex: 0,
      detectedTallyHeader: false,
    };
  }

  const auto = detectHeaderRowIndex(matrix);
  const headerRowIndex = overrideHeaderRow !== undefined ? overrideHeaderRow : auto.headerRowIndex;
  const rawHeaderRow = matrix[headerRowIndex] || [];
  const headers = makeUniqueHeaders(rawHeaderRow);

  // Also grab formatted text map for cells with leading zeros or custom formats
  const range = sheet['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : null;
  const rows: Record<string, unknown>[] = [];

  for (let r = headerRowIndex + 1; r < matrix.length; r++) {
    const rawRow = matrix[r] || [];
    if (isRowBlank(rawRow)) continue;

    const record: Record<string, unknown> = {};
    headers.forEach((header, colIdx) => {
      let val = rawRow[colIdx];
      if (range) {
        const cellAddr = XLSX.utils.encode_cell({ r: range.s.r + r, c: range.s.c + colIdx });
        const cellObj = sheet[cellAddr] as XLSX.CellObject | undefined;
        if (cellObj) {
          // Preserve string cells (including leading zeros) or formatted text for phone-like strings
          if (cellObj.t === 's') {
            val = cellObj.v;
          } else if (cellObj.t === 'n' && cellObj.z && XLSX.SSF.is_date(cellObj.z)) {
            val = cellObj.v; // keep Excel serial for date parser
          } else if (cellObj.t === 'n' && cellObj.w && /^0\d+$/.test(cellObj.w.trim())) {
            val = cellObj.w.trim();
          }
        }
      }
      record[header] = val ?? '';
    });

    if (!isSummaryFooterRow(record, headers)) {
      rows.push(record);
    }
  }

  return {
    name: sheetName,
    headers,
    rows,
    rawRowCount: rows.length,
    headerRowIndex,
    detectedTallyHeader: auto.detectedTallyHeader,
  };
}

/**
 * Parse an ArrayBuffer (.xlsx / .xls) safely without executing macros.
 */
export function parseExcelBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  fileType: 'xlsx' | 'xls' = 'xlsx'
): ParsedSpreadsheet {
  const workbook = XLSX.read(buffer, {
    type: 'array',
    cellDates: false,
    cellNF: true,
    cellText: false,
    bookVBA: false,
  });

  const sheetNames = workbook.SheetNames || [];
  if (sheetNames.length === 0) {
    throw new Error('The Excel workbook contains no worksheets.');
  }

  const sheets: Record<string, ParsedWorksheet> = {};
  for (const name of sheetNames) {
    const ws = workbook.Sheets[name];
    if (ws) {
      sheets[name] = extractWorksheetData(ws, name);
    }
  }

  // Prefer the first non-empty worksheet
  const firstNonEmpty = sheetNames.find((name) => (sheets[name]?.rows.length || 0) > 0) || sheetNames[0];

  return {
    fileName,
    fileType,
    sheetNames,
    activeSheet: firstNonEmpty,
    sheets,
  };
}

/**
 * Parse CSV text via PapaParse into the exact same ParsedSpreadsheet shape.
 */
export function parseCsvText(csvText: string, fileName: string): ParsedSpreadsheet {
  const result = Papa.parse<Record<string, unknown>>(csvText, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.trim(),
  });

  if (result.errors && result.errors.length > 0 && (!result.data || result.data.length === 0)) {
    throw new Error(`CSV parsing error: ${result.errors[0].message}`);
  }

  const headers = (result.meta.fields || []).filter((h) => h.length > 0);
  const rows = (result.data || []).filter((row) =>
    Object.values(row).some((v) => stringifyCell(v) !== '')
  );

  const sheetName = 'CSV Data';
  return {
    fileName,
    fileType: 'csv',
    sheetNames: [sheetName],
    activeSheet: sheetName,
    sheets: {
      [sheetName]: {
        name: sheetName,
        headers,
        rows,
        rawRowCount: rows.length,
        headerRowIndex: 0,
        detectedTallyHeader: false,
      },
    },
  };
}

/**
 * Unified browser File parser for .xlsx, .xls, and .csv.
 */
export async function parseSpreadsheetFile(file: File): Promise<ParsedSpreadsheet> {
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (ext === 'xlsx' || ext === 'xls') {
    const buffer = await file.arrayBuffer();
    return parseExcelBuffer(buffer, file.name, ext);
  }
  if (ext === 'csv') {
    const text = await file.text();
    return parseCsvText(text, file.name);
  }
  throw new Error('Unsupported file type. Please upload a .xlsx, .xls, or .csv file.');
}
