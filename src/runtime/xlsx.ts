/**
 * Excel workbooks (.xlsx): a zip of XML, read with the built-in zip reader. Each sheet comes out
 * as CSV under its name. Numbers are the values the file stores (a 12% cell reads 0.12; a formula
 * reads its last computed value), and a cell whose number format is a date reads as an ISO date.
 *
 * The file is never trusted: every part is inflated against one shared budget, a sheet is read
 * with plain scans (no regexes that can backtrack across the whole sheet), and reading stops at a
 * cap on cells and on text, so a small zip can't expand into a huge workbook.
 */

import { MAX_INFLATED, readZipEntry } from "./zip.js";

/** The most non-empty cells read from one workbook. */
export const XLSX_MAX_CELLS = 200_000;
/** The most sheets read. */
const MAX_SHEETS = 100;
/** The widest a sheet can be (column XFD). */
const MAX_COLUMNS = 16_384;

export interface XlsxSheet {
  name: string;
  hidden?: true;
  /** The non-empty rows, each cell as text; empty cells inside a row are "". */
  rows: string[][];
}

export interface XlsxResult {
  text: string;
  sheets: XlsxSheet[];
  /** Reading stopped at a cap: some cells, rows or sheets are missing. */
  truncated?: true;
}

export interface XlsxOptions {
  /** The most non-empty cells to read (default 200,000). */
  maxCells?: number;
  /** Stop once this much text is made (default: no limit beyond the cells). */
  maxChars?: number;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML text: entities, and Excel's `_xHHHH_` escapes for characters XML can't hold. */
function unescape(s: string): string {
  if (!s.includes("&") && !s.includes("_x")) return s;
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = unescape(m[2] ?? m[3] ?? "");
  return out;
}

/** The text of a shared string or inline string: its runs, without phonetic hints. */
function richText(xml: string): string {
  let out = "";
  for (const m of xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").replace(/<t\b[^>]*\/>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) out += m[1];
  return unescape(out);
}

/** Whether a number format shows a date or time. */
function isDateFormat(id: number, code: string | undefined): boolean {
  if (code === undefined) return (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);
  const bare = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "").replace(/[_*]./g, "");
  return /[ymdhs]/i.test(bare);
}

/** The indexes of the cell formats (`s=` on a cell) that show a date. */
function dateStyles(xml: string): Set<number> {
  const custom = new Map<number, string>();
  for (const m of xml.matchAll(/<numFmt\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.numFmtId && a.formatCode !== undefined) custom.set(Number(a.numFmtId), a.formatCode);
  }
  const out = new Set<number>();
  const start = xml.indexOf("<cellXfs");
  const end = start < 0 ? -1 : xml.indexOf("</cellXfs>", start);
  if (end < 0) return out;
  let i = 0;
  for (const m of xml.slice(start, end).matchAll(/<xf\b[^>]*>/g)) {
    const id = Number(attrs(m[0]).numFmtId ?? 0);
    if (isDateFormat(id, custom.get(id))) out.add(i);
    i++;
  }
  return out;
}

/** A date serial as ISO text, or the raw text when it is no date. */
function serialToIso(raw: string, date1904: boolean): string {
  const serial = Number(raw);
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return raw;
  // The 1900 system counts a 29 February 1900 that never was: serials from 61 are offset by it.
  if (!date1904 && serial >= 60 && serial < 61) return "1900-02-29";
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : serial >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
  const seconds = Math.round(serial * 86400);
  const iso = new Date(epoch + seconds * 1000).toISOString();
  if (serial < 1) return iso.slice(11, 19);
  return seconds % 86400 === 0 ? iso.slice(0, 10) : iso.slice(0, 19);
}

function csvField(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The column a cell reference ("C7") is in, 0-based, or undefined. */
function columnOf(ref: string | undefined): number | undefined {
  const letters = /^([A-Za-z]{1,3})\d/.exec(ref ?? "")?.[1];
  if (!letters) return undefined;
  let n = 0;
  for (const c of letters.toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64);
  return n >= 1 && n <= MAX_COLUMNS ? n - 1 : undefined;
}

/** A path inside the zip from a relationship target. */
function partPath(target: string): string {
  const parts: string[] = [];
  for (const p of (target.startsWith("/") ? target.slice(1) : `xl/${target}`).split("/")) {
    if (p === "..") parts.pop();
    else if (p && p !== ".") parts.push(p);
  }
  return parts.join("/");
}

/** The text of a workbook: each sheet under its name as CSV, plus the sheets' rows. */
export function xlsxText(bytes: Uint8Array, options: XlsxOptions = {}): XlsxResult {
  const maxCells = options.maxCells ?? XLSX_MAX_CELLS;
  const maxChars = options.maxChars ?? Infinity;
  // One budget for everything inflated, so many modest parts can't add up to a bomb either.
  let budget = MAX_INFLATED;
  const read = (name: string): string | undefined => {
    const b = readZipEntry(bytes, name, budget);
    if (!b) return undefined;
    budget -= b.length;
    return new TextDecoder().decode(b);
  };

  const workbook = read("xl/workbook.xml");
  if (workbook === undefined) throw new Error("no xl/workbook.xml (not an Excel workbook?)");
  const date1904 = ["1", "true"].includes(attrs(/<workbookPr\b[^>]*>/.exec(workbook)?.[0] ?? "")["date1904"] ?? "");
  const targets = new Map<string, string>();
  for (const m of (read("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.Id && a.Target && /\/worksheet$/.test(a.Type ?? "")) targets.set(a.Id, partPath(a.Target));
  }
  const listed = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) => attrs(m[0]));
  const truncatedSheets = listed.length > MAX_SHEETS;
  const declared = listed.slice(0, MAX_SHEETS);
  const sharedXml = read("xl/sharedStrings.xml");
  const shared: string[] = [];
  if (sharedXml) for (const m of sharedXml.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)) shared.push(m[1] ? richText(m[1]) : "");
  const dates = dateStyles(read("xl/styles.xml") ?? "");

  const sheets: XlsxSheet[] = [];
  const blocks: string[] = [];
  let cells = 0;
  let chars = 0;
  let cut: "cells" | "chars" | undefined;

  for (const [n, sheet] of declared.entries()) {
    if (cells >= maxCells) cut = "cells";
    else if (chars >= maxChars) cut = "chars";
    if (cut) break;
    const hidden = sheet.state === "hidden" || sheet.state === "veryHidden";
    const out: XlsxSheet = { name: sheet.name || `Sheet${n + 1}`, ...(hidden ? { hidden: true as const } : {}), rows: [] };
    sheets.push(out);
    const relId = Object.entries(sheet).find(([k]) => k === "id" || k.endsWith(":id"))?.[1] ?? "";
    const path = targets.get(relId) ?? (targets.size ? undefined : `xl/worksheets/sheet${n + 1}.xml`);
    const xml = path ? read(path) : undefined;
    const lines: string[] = [];
    if (xml === undefined) lines.push("(this sheet could not be found in the file)");
    else {
      let row: string[] | undefined;
      let filled = false;
      let cursor = 0;
      const flush = () => {
        if (row && filled) {
          let end = row.length;
          while (end > 0 && !row[end - 1]) end--;
          const values = Array.from({ length: end }, (_, i) => row![i] ?? "");
          out.rows.push(values);
          const line = values.map(csvField).join(",");
          lines.push(line);
          chars += line.length + 1;
        }
        row = undefined;
      };
      let i = 0;
      while (i < xml.length) {
        const lt = xml.indexOf("<", i);
        if (lt < 0) break;
        const next = xml[lt + 1];
        const gt = xml.indexOf(">", lt);
        if (gt < 0) break;
        i = gt + 1;
        if (next === "/") {
          if (xml.startsWith("</row", lt)) flush();
        } else if (xml.startsWith("row", lt + 1) && /[\s>/]/.test(xml[lt + 4] ?? ">")) {
          flush();
          row = [];
          filled = false;
          cursor = 0;
        } else if (next === "c" && /[\s>/]/.test(xml[lt + 2] ?? "")) {
          const selfClosing = xml[gt - 1] === "/";
          let inner = "";
          if (!selfClosing) {
            const close = xml.indexOf("</c>", gt);
            if (close < 0) break;
            inner = xml.slice(gt + 1, close);
            i = close + 4;
          }
          if (!row) {
            // A cell outside any row element: treat it as a row of its own.
            row = [];
            filled = false;
            cursor = 0;
          }
          const a = attrs(xml.slice(lt + 2, selfClosing ? gt - 1 : gt));
          const col = columnOf(a.r) ?? cursor;
          cursor = col + 1;
          if (cursor > MAX_COLUMNS) continue;
          let value = "";
          if (!selfClosing) {
            const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
            const inline = inner.indexOf("<is");
            if (a.t === "inlineStr") value = inline < 0 ? "" : richText(inner.slice(inline));
            else if (v !== undefined) {
              const raw = unescape(v);
              if (a.t === "str" || a.t === "e" || a.t === "d") value = raw;
              else if (a.t === "s") value = shared[Number(raw.trim())] ?? "";
              else if (a.t === "b") value = raw.trim() === "1" ? "TRUE" : "FALSE";
              else value = dates.has(Number(a.s)) ? serialToIso(raw.trim(), date1904) : raw.trim();
            }
          }
          if (value === "") continue;
          if (cells >= maxCells || chars >= maxChars) {
            cut = cells >= maxCells ? "cells" : "chars";
            break;
          }
          row[col] = value;
          filled = true;
          cells++;
        }
      }
      flush();
    }
    const title = `Sheet ${n + 1}: ${out.name}${hidden ? " (hidden)" : ""}`;
    blocks.push(`${title}\n${lines.length ? lines.join("\n") : "(empty)"}`);
    if (cut) break;
  }
  if (cut === "cells") blocks.push(`[... cut: Halo reads at most ${maxCells.toLocaleString("en-US")} non-empty cells of a workbook; the rest was not read]`);
  else if (cut === "chars") blocks.push("[... cut: the rest of the workbook was not read]");
  else if (truncatedSheets) blocks.push(`[... cut: Halo reads the first ${MAX_SHEETS} sheets of a workbook]`);
  return { text: blocks.join("\n\n"), sheets, ...(cut || truncatedSheets ? { truncated: true as const } : {}) };
}
