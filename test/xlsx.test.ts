/** Excel workbooks: read as text by the Documents provider and by the runtime for a model. */

import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { parse } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { sniff } from "../src/runtime/media";
import { xlsxText } from "../src/runtime/xlsx";
import { readZipEntry } from "../src/runtime/zip";
import { documentText } from "../src/runtime/providers/media-files";

const enc = (s: string) => new TextEncoder().encode(s);
const quiet = { log() {}, warn() {} };

/** A zip; each entry stored, or deflated when `deflate` is set. `lie` is the size the directory claims. */
function zip(files: Record<string, string | Uint8Array>, opts: { deflate?: boolean; lie?: number } = {}): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? enc(content) : content;
    const packed = opts.deflate ? new Uint8Array(deflateRawSync(data)) : data;
    const method = opts.deflate ? 8 : 0;
    const claimed = opts.lie ?? data.length;
    const n = enc(name);
    const crc = Bun.hash.crc32(data);
    const local = new Uint8Array(30 + n.length + packed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, claimed, true);
    lv.setUint16(26, n.length, true);
    local.set(n, 30);
    local.set(packed, 30 + n.length);
    const central = new Uint8Array(46 + n.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, packed.length, true);
    cv.setUint32(24, claimed, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, offset, true);
    central.set(n, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const dir = Buffer.concat(centrals);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, dir.length, true);
  ev.setUint32(16, offset, true);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}

const sheetXml = (rows: string) => `<?xml version="1.0"?><worksheet xmlns="x"><dimension ref="A1:Z99"/><sheetData>${rows}</sheetData></worksheet>`;
const rel = (id: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}"/>`;

/** A workbook shaped like Excel's: sheet order differs from file order, and a hidden sheet. */
function workbook(extra: Record<string, string> = {}, bookPr = "") {
  return zip({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook xmlns:r="r">${bookPr}<sheets><sheet name="Q3 &amp; Q4" sheetId="1" r:id="rId2"/><sheet name="Scratch" sheetId="2" state="hidden" r:id="rId1"/><sheet name="Blank" sheetId="3" r:id="rId3"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${rel("rId1", "worksheets/sheet1.xml")}${rel("rId2", "/xl/worksheets/sheet2.xml")}${rel("rId3", "worksheets/sheet3.xml")}<Relationship Id="rId9" Type="x/styles" Target="styles.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst><si><t>Name</t></si><si><t>Amount</t></si><si><r><t>Ana </t></r><r><rPr/><t>Díaz</t></r><rPh sb="0"><t>IGNORED</t></rPh></si><si><t>said "hi", ok</t></si><si><t>a&amp;b_x000D_c</t></si><si/></sst>`,
    "xl/styles.xml": `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/></numFmts><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"><alignment/></xf><xf numFmtId="9"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": sheetXml(`<row r="1"><c r="A1" t="inlineStr"><is><t>secret</t></is></c></row>`),
    "xl/worksheets/sheet2.xml": sheetXml(
      [
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>5</v></c></row>`,
        `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="3"><v>0.12</v></c><c r="D2" t="b"><v>1</v></c></row>`,
        `<row r="3"/>`,
        `<row r="4"><c r="A4" t="s"><v>3</v></c><c r="B4"><f>SUM(B1:B2)</f><v>40</v></c><c r="C4" t="e"><v>#DIV/0!</v></c><c r="E4" t="str"><f>A1</f><v>Name</v></c></row>`,
        `<row r="5"><c r="A5" s="1"><v>45992</v></c><c r="B5" s="2"><v>45992.5</v></c><c r="C5" s="1"><v>0.75</v></c><c r="D5" t="s"><v>4</v></c></row>`,
        `<row r="6"><c r="C6"/><c r="D6" t="b"><v>0</v></c></row>`,
      ].join(""),
    ),
    "xl/worksheets/sheet3.xml": sheetXml(""),
    ...extra,
  });
}

describe("xlsxText", () => {
  test("sheets by name, in the workbook's order, with shared strings, types, dates and gaps", () => {
    const { text, sheets, truncated } = xlsxText(workbook());
    expect(truncated).toBeUndefined();
    expect(text).toBe(
      [
        "Sheet 1: Q3 & Q4",
        "Name,Amount",
        "Ana Díaz,0.12,,TRUE",
        '"said ""hi"", ok",40,#DIV/0!,,Name',
        "2025-12-01,2025-12-01T12:00:00,18:00:00,a&b\rc",
        ",,,FALSE",
        "",
        "Sheet 2: Scratch (hidden)",
        "secret",
        "",
        "Sheet 3: Blank",
        "(empty)",
      ]
        .join("\n")
        // The cell with a carriage return is quoted.
        .replace("a&b\rc", '"a&b\rc"'),
    );
    expect(sheets.map((s) => [s.name, s.hidden ?? false, s.rows.length])).toEqual([["Q3 & Q4", false, 5], ["Scratch", true, 1], ["Blank", false, 0]]);
  });

  test("the 1904 date system, and a number that is no date", () => {
    const wb = workbook({}, `<workbookPr date1904="1"/>`);
    expect(xlsxText(wb).text).toContain("2029-12-02"); // 45992 days after 1904-01-01
    expect(xlsxText(workbook()).text).not.toContain("2029-12-02");
    expect(xlsxText(workbook()).sheets[0]!.rows[1]).toEqual(["Ana Díaz", "0.12", "", "TRUE"]);
  });

  test("a file that is not a workbook, or is not a zip", () => {
    expect(() => xlsxText(zip({ "word/document.xml": "<w/>" }))).toThrow(/no xl\/workbook\.xml/);
    expect(() => xlsxText(enc("plain text"))).toThrow();
  });

  test("a workbook with no relationships falls back to sheetN.xml", () => {
    const wb = zip({ "xl/workbook.xml": `<workbook><sheets><sheet name="Only" sheetId="1" r:id="rId1"/></sheets></workbook>`, "xl/worksheets/sheet1.xml": sheetXml(`<row><c t="inlineStr"><is><t>a</t></is></c><c t="inlineStr"><is><t>b</t></is></c></row>`) });
    expect(xlsxText(wb).text).toBe("Sheet 1: Only\na,b");
  });

  test("stops at the cell cap and says so", () => {
    const rows = Array.from({ length: 50 }, (_, r) => `<row>${Array.from({ length: 10 }, (_, c) => `<c t="inlineStr"><is><t>${r}.${c}</t></is></c>`).join("")}</row>`).join("");
    const wb = zip({ "xl/workbook.xml": `<workbook><sheets><sheet name="Big" sheetId="1"/></sheets></workbook>`, "xl/worksheets/sheet1.xml": sheetXml(rows) });
    const r = xlsxText(wb, { maxCells: 25 });
    expect(r.truncated).toBe(true);
    expect(r.sheets[0]!.rows).toHaveLength(3); // two whole rows and half of a third
    expect(r.text.split("\n").at(-1)).toMatch(/cut: Halo reads at most 25 non-empty cells/);
    // Exactly at the cap loses nothing.
    expect(xlsxText(wb, { maxCells: 500 }).truncated).toBeUndefined();
    // The text cap stops reading too.
    expect(xlsxText(wb, { maxChars: 40 }).truncated).toBe(true);
  });

  test("a cell far out in a sheet doesn't make a huge row, and a column past XFD is dropped", () => {
    const wb = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1"/></sheets></workbook>`,
      "xl/worksheets/sheet1.xml": sheetXml(`<row r="1048576"><c r="XFD1048576" t="inlineStr"><is><t>far</t></is></c><c r="XFE1048576" t="inlineStr"><is><t>past</t></is></c></row>`),
    });
    const { rows } = xlsxText(wb).sheets[0]!;
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toHaveLength(16_384);
    expect(rows[0]!.at(-1)).toBe("far");
  });
});

describe("a workbook is not trusted", () => {
  test("a part that inflates past its limit is refused, whatever size the zip claims", () => {
    const bomb = new Uint8Array(60_000_000).fill(97);
    for (const lie of [undefined, 100]) {
      const wb = zip({ "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1"/></sheets></workbook>`, "xl/worksheets/sheet1.xml": bomb }, { deflate: true, lie });
      expect(wb.length).toBeLessThan(1_000_000);
      expect(() => xlsxText(wb)).toThrow(/too large/);
    }
  });

  test("many parts can't add up past the shared budget", () => {
    const part = new Uint8Array(30_000_000).fill(32);
    const wb = zip({ "xl/workbook.xml": `<workbook><sheets><sheet name="A" sheetId="1"/><sheet name="B" sheetId="2"/></sheets></workbook>`, "xl/worksheets/sheet1.xml": part, "xl/worksheets/sheet2.xml": part }, { deflate: true });
    expect(() => xlsxText(wb)).toThrow(/too large/);
  });

  test("readZipEntry takes a smaller limit", () => {
    const wb = zip({ "a.xml": new Uint8Array(1000).fill(65) }, { deflate: true });
    expect(readZipEntry(wb, "a.xml", 1000)!.length).toBe(1000);
    expect(() => readZipEntry(wb, "a.xml", 999)).toThrow(/too large/);
    expect(() => readZipEntry(zip({ "a.xml": new Uint8Array(1000) }), "a.xml", 999)).toThrow(/too large/);
  });

  test("unterminated cells and rows read quickly (no quadratic scan)", () => {
    const wb = zip({ "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1"/></sheets></workbook>`, "xl/worksheets/sheet1.xml": sheetXml('<row><c r="A1" t="s">'.repeat(100_000) + "<c ".repeat(100_000)) });
    const t = performance.now();
    expect(xlsxText(wb).text).toBe("Sheet 1: S\n(empty)");
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("as a Document", () => {
  const book = workbook();

  test("it is told by its bytes", () => {
    expect(sniff(book)).toMatchObject({ kind: "document", format: "xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    // The name doesn't matter.
    expect(sniff(book, "report.docx")).toMatchObject({ format: "xlsx" });
  });

  test("Docs.extract returns the text and each sheet's records", async () => {
    const src = `tool Docs : Documents()
pipeline Text(doc: Document) -> Result:
  doc |> Docs.extract(doc)`;
    const rt = new HaloRuntime({ env: {}, logger: quiet }).load(parse(src));
    const out = (await rt.run("Text", { doc: book })).output as any;
    expect(out.type).toBe("xlsx");
    expect(out.text).toStartWith("Sheet 1: Q3 & Q4\nName,Amount\n");
    expect(out.sheets.map((s: any) => s.name)).toEqual(["Q3 & Q4", "Scratch", "Blank"]);
    expect(out.sheets[0].rows[0]).toMatchObject({ Name: "Ana Díaz", Amount: "0.12", column_3: "", column_4: "TRUE" });
    expect(out.sheets[1]).toMatchObject({ hidden: true });
    expect(out.truncated).toBeUndefined();
  });

  test("Docs.extract's maxChars cuts the text", async () => {
    const src = `tool Docs : Documents()
pipeline Text(doc: Document) -> Result:
  doc |> Docs.extract(doc, maxChars: 30)`;
    const rt = new HaloRuntime({ env: {}, logger: quiet }).load(parse(src));
    const out = (await rt.run("Text", { doc: book })).output as any;
    expect(out.text.length).toBe(30);
    expect(out.truncated).toBe(true);
  });

  test("Docs.extract on a path reads a .xlsx file", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "halo-xlsx-"));
    try {
      writeFileSync(join(dir, "book.xlsx"), book);
      writeFileSync(join(dir, "book.bin"), book);
      const src = `tool Docs : Documents(root: ${JSON.stringify(dir)})
pipeline Text(name: String) -> Result:
  name |> Docs.extract(name)`;
      const rt = new HaloRuntime({ env: {}, logger: quiet }).load(parse(src));
      expect(((await rt.run("Text", { name: "book.xlsx" })).output as any).type).toBe("xlsx");
      // No extension: the bytes say it is a workbook, not a Word file.
      expect(((await rt.run("Text", { name: "book.bin" })).output as any).type).toBe("xlsx");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a model gets it as text, cut at the prompt's limit", async () => {
    const ref = { $media: "document", sha256: "0".repeat(64), type: "x", size: book.length, format: "xlsx", name: "book.xlsx" } as const;
    const out = await documentText(ref, book);
    expect(out).toMatchObject({ format: "xlsx" });
    expect(out.text).toContain("Sheet 2: Scratch (hidden)");
  });
});
