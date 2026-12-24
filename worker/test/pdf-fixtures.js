// Real PDFs for the worker tests, built the way the page builds them: the
// bundled blank Plan Signatures page with marks drawn on it by the repo's own
// copy of pdf-lib. Everything is synthetic: made-up names and random dots.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const require = createRequire(import.meta.url);
const {
  PDFDocument, PDFName, PDFOperator, PDFRawStream, StandardFonts, degrees, popGraphicsState, pushGraphicsState, translate
} = require("../../pdf-lib.min.js");
const { SECTION_II_FIELDS } = require("../../form-stamp.js");

export const PAGE_WIDTH = 595.44;
export const PAGE_HEIGHT = 770.57;

/** assets/plan-signatures-blank.pdf, the page every signed PDF starts from. */
export const TEMPLATE = new Uint8Array(readFileSync(new URL("../../assets/plan-signatures-blank.pdf", import.meta.url)));

function seedOf(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0 || 1;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A small see-through PNG of ink-coloured dots, different for every seed: a stand-in for a signature image. */
function inkPng(width, height, seed) {
  const row = width * 4 + 1;
  const raw = Buffer.alloc(row * height);
  let s = seed;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      const at = y * row + 1 + x * 4;
      raw[at] = 26;
      raw[at + 1] = 39;
      raw[at + 2] = 68;
      raw[at + 3] = (s >>> 16) % 3 === 0 ? 255 : 0;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

async function saved(pdf, options) {
  return new Uint8Array(await pdf.save(options));
}

/** Complete signing stages. The seed makes different signers' images distinct. */
export const CLIENT_CHECKS = [
  { check: { x: 57.31, top: 73.97 } },
  { check: { x: 57.31, top: 91.96 } },
  { check: { x: 181.93, top: 145.61 } }
];
export const NP_CHECKS = [
  { check: { x: 458.22, top: 424.41 } },
  { check: { x: 452.46, top: 434.02 } }
];
export function clientSigned(name = "Alex Sample", save) {
  return stamped(TEMPLATE, [...CLIENT_CHECKS, "personSig", "personPrint", "personDate"], { header: name, seed: name, save });
}

const QP_MARKS = ["qpSig", "qpAgency", "qpDate"];

export function dualSigned(client, name = "Jordan Quinn", save) {
  return stamped(client, QP_MARKS, { seed: name, save });
}

/** Section III (A) can follow Section I directly or a completed Section II. */
export function npSigned(previous, name = "Sample NP", save) {
  return stamped(previous, [...NP_CHECKS, "npSig", "npPrint", "npLicense", "npDate"], { seed: name, save });
}

/** `source` with Section II marks, then changed by `change(pdf, page)` before saving. */
export function alteredDual(source, change) {
  return stamped(source, QP_MARKS, { change });
}

/** `source` re-saved after `change(pdf, page)`, with nothing else added. */
export async function altered(source, change, options) {
  const pdf = await PDFDocument.load(source);
  await change(pdf, pdf.getPages()[0]);
  return saved(pdf, options);
}

/** A one-page PDF of the right size that is not the Plan Signatures page. */
export async function otherPage(width = PAGE_WIDTH, height = PAGE_HEIGHT) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([width, height]);
  page.drawText("Synthetic page that is not the Plan Signatures form", { x: 72, y: height - 72, size: 12, font });
  return saved(pdf);
}

export { degrees, PDFDocument, PDFName, PDFOperator, PDFRawStream };

/**
 * Where the page hangs each picture, in points from the top-left corner: the
 * left edge, the printed line, how far the picture hangs below that line, and
 * the largest size it is given. Section I is FIELDS.person and FIELDS.lrp in
 * index.html. Section II uses form-stamp.js. Section III uses the positions
 * from the signing contract so these fixtures work with earlier frontends.
 */
export const PAGE_FIELDS = {
  personSig: { x: 75.0, lineTop: 170.6, hang: 1.35, maxW: 146, maxH: 10.2 },
  personPrint: { x: 266.0, lineTop: 170.6, hang: 1.15, maxW: 146, maxH: 8.4 },
  personDate: { x: 457.4, lineTop: 170.6, hang: 2.0, maxW: 38.4, maxH: 15.2 },
  personTime: { x: 497.0, lineTop: 170.6, hang: 1.7, maxW: 68, maxH: 12.4 },
  lrpSig: { x: 75.0, lineTop: 197.6, hang: 1.35, maxW: 146, maxH: 10.2 },
  lrpPrint: { x: 266.0, lineTop: 197.6, hang: 1.15, maxW: 146, maxH: 8.4 },
  lrpDate: { x: 457.4, lineTop: 197.6, hang: 2.0, maxW: 38.4, maxH: 15.2 },
  lrpTime: { x: 497.0, lineTop: 197.6, hang: 1.7, maxW: 68, maxH: 12.4 },
  qpSig: { ...SECTION_II_FIELDS.sig, maxH: SECTION_II_FIELDS.sig.h },
  qpAgency: { ...SECTION_II_FIELDS.agency, maxH: SECTION_II_FIELDS.agency.h },
  qpDate: SECTION_II_FIELDS.date,
  qpTime: SECTION_II_FIELDS.time,
  npSig: { x: 76.5, lineTop: 453.7, hang: 1.35, maxW: 135, maxH: 11 },
  npPrint: { x: 221.5, lineTop: 453.7, hang: 1.15, maxW: 115, maxH: 9.2, baselineTop: 453.2 },
  npLicense: { x: 386.8, lineTop: 453.7, hang: 1.15, maxW: 36, maxH: 9.2, baselineTop: 453.2 },
  npDate: { x: 458.2, lineTop: 453.7, hang: 2.0, maxW: 38.4, maxH: 15.2 }
};

/**
 * `source` with ink pictures added the way the page adds them (overlayPdf in
 * index.html): each one starts at its field's left edge and its bottom edge
 * hangs `hang` points below the printed line.
 *
 * A mark is a PAGE_FIELDS name (drawn at the field's largest size) or
 * { field, width, height }, or a free { x, bottom, width, height } in points
 * from the top-left corner. `shift: [dx, dy]` first moves the drawing space,
 * so the picture lands dx right and dy up of where its own numbers say.
 * { field, text } draws a typed value. `header` adds a typed header value.
 */
export async function stamped(source, marks, { header = "", seed = "", change, save } = {}) {
  const pdf = await PDFDocument.load(source);
  const page = pdf.getPages()[0];
  let count = 0;
  let font;
  for (const entry of marks) {
    const mark = typeof entry === "string" ? { field: entry } : entry;
    const field = mark.field ? PAGE_FIELDS[mark.field] : {};
    const x = mark.x ?? field.x;
    if (mark.shift) page.pushOperators(pushGraphicsState(), translate(mark.shift[0], mark.shift[1]));
    if (mark.check) {
      const cx = mark.check.x, cy = PAGE_HEIGHT - mark.check.top;
      page.drawLine({ start: { x: cx + 1, y: cy - 4 }, end: { x: cx + 3.2, y: cy - 6.5 }, thickness: 1.2 });
      page.drawLine({ start: { x: cx + 3.2, y: cy - 6.5 }, end: { x: cx + 6.8, y: cy - 1.2 }, thickness: 1.2 });
    } else if (mark.text !== undefined) {
      font ??= await pdf.embedFont(StandardFonts.Helvetica);
      const y = PAGE_HEIGHT - (mark.bottom ?? field.baselineTop ?? field.lineTop);
      page.drawText(mark.text, { x, y, size: field.size ?? 8, font });
    } else {
      const picture = await pdf.embedPng(inkPng(60, 18, seedOf(seed + count++ + (mark.field || "free"))));
      page.drawImage(picture, {
        x,
        y: PAGE_HEIGHT - (mark.bottom ?? field.lineTop + field.hang),
        width: mark.width ?? field.maxW,
        height: mark.height ?? field.maxH
      });
    }
    if (mark.shift) page.pushOperators(popGraphicsState());
  }
  if (header) {
    font ??= await pdf.embedFont(StandardFonts.Helvetica);
    page.drawText(header, { x: 113, y: PAGE_HEIGHT - 46.2, size: 8, font });
  }
  if (change) await change(pdf, page);
  return saved(pdf, save);
}

/** For altered(): moves /Rotate off the page and onto the page list, where the page inherits it from. */
export function inheritRotation(angle) {
  return (pdf, page) => {
    page.node.delete(PDFName.of("Rotate"));
    pdf.catalog.Pages().set(PDFName.of("Rotate"), pdf.context.obj(angle));
  };
}

/** For altered(): slips a new content stream in at `index` that moves everything drawn after it by (dx, dy). */
export function moveDrawingAt(index, dx, dy) {
  return (pdf, page) => {
    const contents = page.node.Contents();
    const at = index < 0 ? contents.size() + index : index;
    contents.insert(at, pdf.context.register(pdf.context.contentStream([translate(dx, dy)])));
  };
}

/** For altered(): draws another one-page PDF onto the page as a form, which is not a picture. */
export function drawForm(x, top, width, height) {
  return async (pdf, page) => {
    const [form] = await pdf.embedPdf(await otherPage(width, height));
    page.drawPage(form, { x, y: PAGE_HEIGHT - top - height, width, height });
  };
}

/** For altered(): moves the page's size (/MediaBox) onto the page list, where the page inherits it from. */
export function inheritSize(width, height) {
  return (pdf, page) => {
    page.node.delete(PDFName.of("MediaBox"));
    pdf.catalog.Pages().set(PDFName.of("MediaBox"), pdf.context.obj([0, 0, width, height]));
  };
}

/**
 * Leave room for the variable size of the compressed cross-reference stream.
 * Fill the remainder with whitespace before startxref, preserving all offsets.
 */
export async function paddedTo(source, size) {
  let out = source;
  const pad = size - source.length - 256;
  if (pad > 0) {
    const pdf = await PDFDocument.load(source);
    pdf.context.register(pdf.context.stream(new Uint8Array(pad)));
    out = await saved(pdf);
  }
  const at = Buffer.from(out.buffer, out.byteOffset, out.length).lastIndexOf("\nstartxref");
  if (at < 0 || out.length > size) throw new Error("could not pad the PDF to exactly " + size + " bytes");
  const result = new Uint8Array(size);
  const end = at + size - out.length;
  result.set(out.subarray(0, at));
  result.fill(32, at, end);
  result.set(out.subarray(at), end);
  return result;
}

/** Bytes that only look like a PDF from the first five. For size and header checks. */
export function fakePdf(marker = "synthetic", size = 0) {
  const text = new TextEncoder().encode("%PDF-1.7\n% synthetic " + marker + " page\n%%EOF\n");
  const bytes = new Uint8Array(Math.max(size, text.length));
  bytes.set(text);
  return bytes;
}
