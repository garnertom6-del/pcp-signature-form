/**
 * A small byte-level reader for the PDFs this form makes: the bundled Plan
 * Signatures page with marks added by pdf-lib. No dependencies.
 *
 *   inspectPlanPage(bytes, { template, stage })
 *       one complete, upright, portrait page of the right size?
 *       with { template: true }: built on the bundled blank page?
 *       with { stage: "client" }: also the client's stage of it, signed in
 *       Section I and with nothing yet in Section II or III?
 *   sameClientPage(previous, upload, { stage: "qp" | "np" })
 *       does the upload preserve the previous signed page and add only the
 *       required stage (Section II by default, or Section III A)?
 *
 * It reads objects the way pdf-lib writes them: every "N 0 obj" in file order
 * (stream data is skipped by /Length), plus the dictionaries packed inside
 * Flate object streams. Anything outside that shape is refused, not guessed at.
 *
 * The drawing reader follows images, text runs and paths in the subset
 * of PDF operators this form uses. Unsupported drawings fail stage checks.
 *
 * What this does NOT prove:
 *   - what a picture shows. A blank or wrong picture in the right field counts
 *     as a signature here.
 *   - the exact pixels a renderer paints, including font or stroke outlines,
 *     or the meaning of any text. This checks placement, not field values.
 *   - that the cross-reference table is sound, or that every PDF reader will
 *     pick the same objects. The file is read front to back, not through xref.
 *   - who signed. There is no cryptographic signature on the page.
 */

export class PdfCheckError extends Error {}

const PAGE_WIDTH = 595.44;
const PAGE_HEIGHT = 770.57;
const SIZE_TOLERANCE = 3;
const TAIL_BYTES = 1024;
const MAX_DICTIONARY_BYTES = 1024 * 1024;
const MAX_OBJECT_STREAMS = 64;
const MAX_PACKED_OBJECTS = 20000;
const MAX_INFLATED_BYTES = 4 * 1024 * 1024;
const MAX_CONTENT_STREAMS = 64;
const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_SAVED_STATES = 64;
const MAX_MARKS = 512;

/**
 * The two streams that make up assets/plan-signatures-blank.pdf: what the page
 * draws, and the picture of the printed form it draws. A session only starts
 * from a file that still holds both. worker/test recomputes these from the
 * bundled file, so a new blank page fails the tests until they are updated.
 */
export const TEMPLATE_STREAMS = [
  { role: "content", bytes: 2638, sha256: "305ee6a2037528a04fcdd1a241839c5d38130253be24ef4549768ea71320c46b" },
  { role: "image", bytes: 382310, sha256: "27c82d320fc17969a9611e46f059889df42aeca6cad62ecbcad3a6aac88d7501" }
];

function fail(reason) {
  throw new PdfCheckError(reason);
}

/* ------------------------------------------------------------------ bytes */

const isWhite = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
const isDigit = (c) => c >= 48 && c <= 57;
// ( ) < > [ ] { } / %
const isDelimiter = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
const isRegular = (c) => c !== undefined && !isWhite(c) && !isDelimiter(c);

function ascii(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

const OBJ = ascii("obj");
const STREAM = ascii("stream");
const ENDSTREAM = ascii("endstream");
const END_OF_FILE = ascii("%%EOF");
const STARTXREF = ascii("startxref");
const TRAILER = ascii("trailer");

function startsWith(b, at, word) {
  if (at < 0 || at + word.length > b.length) return false;
  for (let i = 0; i < word.length; i++) if (b[at + i] !== word[i]) return false;
  return true;
}

function indexOfWord(b, word, from) {
  for (let i = b.indexOf(word[0], from); i !== -1; i = b.indexOf(word[0], i + 1)) {
    if (startsWith(b, i, word)) return i;
  }
  return -1;
}

function skipWhite(b, i, end) {
  while (i < end && isWhite(b[i])) i++;
  return i;
}

function latin1(b, from, to) {
  let out = "";
  for (let i = from; i < to; i += 8192) out += String.fromCharCode.apply(null, b.subarray(i, Math.min(to, i + 8192)));
  return out;
}

function sameBytes(a, aFrom, aTo, b, bFrom, bTo) {
  const n = aTo - aFrom;
  if (n !== bTo - bFrom) return false;
  let i = 0;
  if (n >= 4096) {
    // DataView handles unaligned offsets and subarrays without copying the PDF.
    const x = new DataView(a.buffer, a.byteOffset + aFrom, n);
    const y = new DataView(b.buffer, b.byteOffset + bFrom, n);
    for (; i + 4 <= n; i += 4) if (x.getUint32(i) !== y.getUint32(i)) return false;
  }
  for (; i < n; i++) if (a[aFrom + i] !== b[bFrom + i]) return false;
  return true;
}

/** b[i] is "(". Returns the index just past the matching ")", or -1. */
function endOfLiteral(b, i, end) {
  let depth = 0;
  for (; i < end; i++) {
    const c = b[i];
    if (c === 92) i++;
    else if (c === 40) depth++;
    else if (c === 41 && --depth === 0) return i + 1;
  }
  return -1;
}

/** b[i] starts "<<" or "[". Returns the index just past its matching close, or -1. */
function endOfBalanced(b, i, end) {
  let depth = 0;
  while (i < end) {
    const c = b[i];
    if (c === 40) {
      i = endOfLiteral(b, i, end);
      if (i < 0) return -1;
    } else if (c === 60) {
      if (b[i + 1] === 60) {
        depth++;
        i += 2;
      } else {
        i = b.indexOf(62, i + 1);
        if (i < 0 || i >= end) return -1;
        i++;
      }
    } else if (c === 62) {
      if (b[i + 1] !== 62) return -1;
      i += 2;
      if (--depth === 0) return i;
      if (depth < 0) return -1;
    } else if (c === 91) {
      depth++;
      i++;
    } else if (c === 93) {
      i++;
      if (--depth === 0) return i;
      if (depth < 0) return -1;
    } else if (c === 37) {
      while (i < end && b[i] !== 10 && b[i] !== 13) i++;
    } else {
      i++;
    }
  }
  return -1;
}

/** The index just past the one PDF value that starts at b[i], or -1. */
function endOfValue(b, i, end) {
  const c = b[i];
  if (c === 47) {
    let j = i + 1;
    while (j < end && isRegular(b[j])) j++;
    return j;
  }
  if (c === 40) return endOfLiteral(b, i, end);
  if (c === 60 && b[i + 1] !== 60) {
    const j = b.indexOf(62, i + 1);
    return j < 0 || j >= end ? -1 : j + 1;
  }
  if (c === 60 || c === 91) return endOfBalanced(b, i, end);
  let j = i;
  while (j < end && isRegular(b[j])) j++;
  if (j === i) return -1;
  // "12 0 R" is one value: a reference.
  let digits = true;
  for (let k = i; k < j; k++) if (!isDigit(b[k])) digits = false;
  if (digits) {
    const g = skipWhite(b, j, end);
    let h = g;
    while (h < end && isDigit(b[h])) h++;
    if (h > g && g > j) {
      const r = skipWhite(b, h, end);
      if (r > h && b[r] === 82 && !isRegular(b[r + 1])) return r + 1;
    }
  }
  return j;
}

/** "/Rot#61te" and "/Rotate" are the same name. */
function decodeName(raw) {
  return raw.replace(/#([0-9A-Fa-f]{2})/g, (whole, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * The top-level entries of the dictionary at b[from..to) ("<<" to ">>"):
 * name -> the raw text of its value. Null when it cannot be read or a name
 * is used twice (readers disagree on which one wins).
 */
function dictEntries(b, from, to) {
  const entries = new Map();
  const end = to - 2;
  let i = from + 2;
  for (;;) {
    i = skipWhite(b, i, end);
    if (i >= end) return entries;
    if (b[i] !== 47) return null;
    let j = i + 1;
    while (j < end && isRegular(b[j])) j++;
    const name = decodeName(latin1(b, i + 1, j));
    i = skipWhite(b, j, end);
    if (i >= end) return null;
    const stop = endOfValue(b, i, end);
    if (stop < 0 || entries.has(name)) return null;
    entries.set(name, latin1(b, i, stop));
    i = stop;
  }
}

/** One spelling for a value however it was spaced: "<< /A [ 1 2 ] >>" and "<</A[1 2]>>". */
function canonical(text) {
  return text.replace(/\s+/g, " ").replace(/ ?([\[\]<>/()]) ?/g, "$1").trim();
}

function nameValue(raw) {
  return typeof raw === "string" && raw.charAt(0) === "/" ? decodeName(raw.slice(1)) : "";
}

function wholeNumber(raw) {
  return typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : -1;
}

/** "12 0 R" -> 12. Anything else, or a generation other than 0, -> -1. */
function reference(raw) {
  const match = typeof raw === "string" ? /^(\d{1,9})\s+0\s+R$/.exec(raw) : null;
  return match ? Number(match[1]) : -1;
}

/** "[ 4 0 R 9 0 R ]" or "4 0 R" -> [4, 9]. Null when it is anything else. */
function referenceList(raw) {
  if (typeof raw !== "string") return null;
  if (reference(raw) >= 0) return [reference(raw)];
  if (!/^\[\s*(?:\d{1,9}\s+0\s+R\s*)*\]$/.test(raw)) return null;
  return Array.from(raw.matchAll(/(\d{1,9})\s+0\s+R/g), (match) => Number(match[1]));
}

async function inflate(data, limit, tooLarge) {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    }
  });
  const reader = source.pipeThrough(new DecompressionStream("deflate")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      fail(tooLarge);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function sha256Hex(view) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", view));
  let out = "";
  for (let i = 0; i < digest.length; i++) out += digest[i].toString(16).padStart(2, "0");
  return out;
}

/* ---------------------------------------------------------------- objects */

/** The object number in "12 0 obj" given where "obj" starts, or -1. Only generation 0 is supported. */
function objectNumberBefore(b, at) {
  let i = at - 1;
  if (i < 0 || !isWhite(b[i])) return -1;
  while (i >= 0 && isWhite(b[i])) i--;
  if (i < 0 || b[i] !== 48) return -1;
  i--;
  if (i < 0 || !isWhite(b[i])) return -1;
  while (i >= 0 && isWhite(b[i])) i--;
  const last = i;
  let value = 0;
  let scale = 1;
  while (i >= 0 && isDigit(b[i]) && last - i < 9) {
    value += (b[i] - 48) * scale;
    scale *= 10;
    i--;
  }
  if (i === last) return -1;
  if (i >= 0 && !isWhite(b[i])) return -1;
  return value;
}

/**
 * Every dictionary and stream written as "N 0 obj" in the file, in order.
 *   dicts:   number -> { bytes, from, to }
 *   streams: number -> { entries, type, from, to }   (from..to is the stream data)
 */
function scanObjects(b) {
  const n = b.length;
  const dicts = new Map();
  const streams = new Map();
  let pos = 0;
  for (;;) {
    const at = indexOfWord(b, OBJ, pos);
    if (at < 0) break;
    pos = at + 3;
    if (isRegular(b[at + 3])) continue;
    const number = objectNumberBefore(b, at);
    if (number < 0) continue;
    const start = skipWhite(b, at + 3, n);
    if (b[start] !== 60 || b[start + 1] !== 60) continue;
    const stop = endOfBalanced(b, start, Math.min(n, start + MAX_DICTIONARY_BYTES));
    if (stop < 0) fail("an object dictionary does not end");
    if (dicts.has(number) || streams.has(number)) fail("object " + number + " is written twice");
    let data = skipWhite(b, stop, n);
    if (!startsWith(b, data, STREAM)) {
      dicts.set(number, { bytes: b, from: start, to: stop });
      pos = stop;
      continue;
    }
    data += STREAM.length;
    if (b[data] === 13) data++;
    if (b[data] === 10) data++;
    const entries = dictEntries(b, start, stop);
    if (!entries) fail("a stream dictionary could not be read");
    const length = wholeNumber(entries.get("Length"));
    let after = data + length;
    if (length < 0 || after > n) fail("a stream has no usable /Length");
    if (b[after] === 13) after++;
    if (b[after] === 10) after++;
    if (!startsWith(b, after, ENDSTREAM)) fail("a stream does not end where its /Length says");
    streams.set(number, {
      entries,
      type: nameValue(entries.get("Type")),
      from: data,
      to: data + length
    });
    pos = after + ENDSTREAM.length;
  }
  return { dicts, streams };
}

/** Adds the dictionaries that sit inside object streams (how pdf-lib saves a page). */
async function unpackObjectStreams(b, objects) {
  let seen = 0;
  for (const stream of objects.streams.values()) {
    if (stream.type !== "ObjStm") continue;
    if (++seen > MAX_OBJECT_STREAMS) fail("too many object streams");
    if (stream.entries.has("DecodeParms")) fail("an object stream uses a filter option that is not supported");
    const filter = canonical(stream.entries.get("Filter") || "");
    let data = b.subarray(stream.from, stream.to);
    if (filter === "/FlateDecode" || filter === "[/FlateDecode]") {
      try {
        data = await inflate(data, MAX_INFLATED_BYTES, "an object stream is too large");
      } catch (err) {
        if (err instanceof PdfCheckError) throw err;
        fail("an object stream could not be inflated");
      }
    } else if (filter !== "") {
      fail("an object stream uses a filter that is not supported");
    }
    const first = wholeNumber(stream.entries.get("First"));
    const count = wholeNumber(stream.entries.get("N"));
    if (first < 0 || count < 0 || count > MAX_PACKED_OBJECTS || first > data.length) fail("an object stream header is not usable");
    const header = latin1(data, 0, first).trim();
    const numbers = header ? header.split(/\s+/) : [];
    if (numbers.length !== count * 2 || numbers.some((value) => !/^\d{1,9}$/.test(value))) fail("an object stream index is not usable");
    for (let k = 0; k < count; k++) {
      const number = Number(numbers[k * 2]);
      const from = first + Number(numbers[k * 2 + 1]);
      const limit = k + 1 < count ? first + Number(numbers[k * 2 + 3]) : data.length;
      if (from > limit || limit > data.length) fail("an object stream index points outside the stream");
      if (objects.dicts.has(number) || objects.streams.has(number)) fail("object " + number + " is written twice");
      const start = skipWhite(data, from, limit);
      if (data[start] !== 60 || data[start + 1] !== 60) continue;
      const stop = endOfBalanced(data, start, limit);
      if (stop < 0) fail("a packed dictionary does not end");
      objects.dicts.set(number, { bytes: data, from: start, to: stop });
    }
  }
}

/** The object number of the document information dictionary (it changes on every save), or -1. */
function infoNumber(b, objects) {
  for (const stream of objects.streams.values()) {
    if (stream.type === "XRef" && stream.entries.has("Info")) return reference(stream.entries.get("Info"));
  }
  const at = indexOfWord(b, TRAILER, Math.max(0, b.length - 4096));
  if (at < 0) return -1;
  const start = skipWhite(b, at + TRAILER.length, b.length);
  if (b[start] !== 60 || b[start + 1] !== 60) return -1;
  const stop = endOfBalanced(b, start, b.length);
  const entries = stop < 0 ? null : dictEntries(b, start, stop);
  return entries && entries.has("Info") ? reference(entries.get("Info")) : -1;
}

/* ------------------------------------------------------------------- page */

function checkBox(raw, label) {
  const match = /^\[\s*(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s*\]$/.exec(raw || "");
  if (!match) fail("the page has no usable " + label);
  const [x0, y0, x1, y1] = match.slice(1).map(Number);
  const near = (value, target) => Math.abs(value - target) < SIZE_TOLERANCE;
  if (!near(x0, 0) || !near(y0, 0) || !near(x1 - x0, PAGE_WIDTH) || !near(y1 - y0, PAGE_HEIGHT)) {
    fail("the page is not an upright " + PAGE_WIDTH + " x " + PAGE_HEIGHT + " portrait page");
  }
}

/** A dictionary value that is written in place ("<< ... >>") or as a reference to one. */
function dictionaryAt(raw, objects) {
  const number = reference(raw);
  if (number >= 0) {
    const found = objects.dicts.get(number);
    return found ? dictEntries(found.bytes, found.from, found.to) : null;
  }
  if (typeof raw !== "string" || raw.slice(0, 2) !== "<<") return null;
  const bytes = ascii(raw);
  return dictEntries(bytes, 0, bytes.length);
}

/**
 * The page's resources as one flat list: "XObject/X1" -> "7 0 R". These are
 * the names its content streams draw with, so they must keep their meaning.
 */
function flatResources(raw, objects) {
  const flat = new Map();
  if (raw === undefined) return flat;
  const resources = dictionaryAt(raw, objects);
  if (!resources) fail("the page resources could not be read");
  for (const [category, value] of resources) {
    if (category.includes("/")) fail("ambiguous resource category");
    const inner = reference(value) >= 0 || value.slice(0, 2) === "<<" ? dictionaryAt(value, objects) : null;
    if (!inner) {
      flat.set(category, value);
      continue;
    }
    // Keep even an empty category, so deleting it changes the comparison.
    flat.set(category, "<<>>");
    for (const [name, target] of inner) flat.set(category + "/" + name, target);
  }
  return flat;
}

/* ------------------------------------------------------------------ marks */

// Top-origin points on the printed sheet. Each row leaves room for the
// full-height date and the small overhang below the signature line.
const rowAt = (line) => ({ top: line - 17.6, bottom: line + 5.4 });
const CLIENT_ROW = rowAt(170.6);
const LRP_ROW = rowAt(197.6);
const SECTION_II_ROW = { left: 60, right: 580, ...rowAt(260.6) };
const SECTION_III_BOX = { left: 60, right: 580, top: 418, bottom: 466 };
const NP_ROW = rowAt(453.7);
const SHEET = { left: 0, right: PAGE_WIDTH, top: 0, bottom: PAGE_HEIGHT };
// Includes the header, the consent checks, both rows and the LRP relationship.
const CLIENT_AREA = { ...SHEET, bottom: 225 };
// Optional electronic-signature audit timestamp line (text only), far below Section III.
export const TIMESTAMP_FOOTER_AREA = { left: 36, right: 560, top: 728, bottom: 764 };
const ON_THE_SHEET = 0.5;
const MIN_MARK = 0.01;
const SAME_PLACE = 0.01;

const within = (box, area) => box.left >= area.left && box.right <= area.right && box.top >= area.top && box.bottom <= area.bottom;
const reaches = (box, row) => box.bottom >= row.top && box.top <= row.bottom;
const samePlace = (a, b, slack = SAME_PLACE) => Math.abs(a.left - b.left) < slack && Math.abs(a.right - b.right) < slack &&
  Math.abs(a.top - b.top) < slack && Math.abs(a.bottom - b.bottom) < slack;

const SIGNING_ROWS = {
  client: { label: "Section I", row: CLIENT_ROW, area: CLIENT_AREA },
  lrp: { label: "LRP", row: LRP_ROW },
  qp: { label: "Section II", row: SECTION_II_ROW, area: SECTION_II_ROW },
  np: { label: "Section III A", row: NP_ROW, area: SECTION_III_BOX }
};

function requireRow(marks, stage) {
  const { row, label, area } = SIGNING_ROWS[stage];
  const np = stage === "np";
  function hasField(left, right, allowText = false) {
    const column = { ...row, left, right };
    return marks.some((mark) => {
      if (allowText && mark.kind === "text") return within(mark.origin, column);
      return mark.kind === "picture" && mark.right - mark.left > MIN_MARK &&
        mark.bottom - mark.top > MIN_MARK && within(mark, column);
    });
  }

  function hasCheck(cx, cy) {
    const box = { left: cx - 6, right: cx + 14, top: cy - 6, bottom: cy + 14 };
    return marks.some((mark) => mark.kind === "vector" &&
      mark.right >= box.left && mark.left <= box.right &&
      mark.bottom >= box.top && mark.top <= box.bottom);
  }

  if (!(np ? hasField(68, 218) : hasField(66, 228))) fail("the page holds no " + label + " signature");
  // Typed text (never pictures or vectors) may also sit in the timestamp footer.
  const allowed = (mark) => within(mark, area) || (mark.kind === "text" && within(mark, TIMESTAMP_FOOTER_AREA));
  if (area && marks.some((mark) => !allowed(mark))) fail("an added mark lies outside " + label);
  if (!(np ? hasField(218, 342, true) : hasField(258, 420, true))) fail("the page holds no " + label + " printed name or agency");
  if (np && !hasField(380, 430, true)) fail("the page holds no " + label + " license");
  if (!hasField(450, 505)) fail("the page holds no " + label + " date");
  if (stage === "client") {
    if (!hasCheck(57.31, 73.97) || !hasCheck(57.31, 91.96)) fail("the page is missing required Section I agreement checkmarks");
    if (!hasCheck(181.93, 145.61) && !hasCheck(212.25, 145.61)) fail("the page is missing Section I legally responsible person selection");
  }
  if (np) {
    if (!hasCheck(458.22, 424.41) && !hasCheck(491.32, 424.41)) fail("the page is missing Section III A direct contact selection");
    if (!hasCheck(452.46, 434.02) && !hasCheck(485.56, 434.02)) fail("the page is missing Section III A assessment review selection");
  }
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

const TOO_MUCH_DRAWING = "the page's drawing instructions are too large";

/**
 * A content stream's drawing instructions as bytes, at most `room` of them.
 * Only plain and Flate streams are read.
 */
async function contentBytes(b, stream, room) {
  if (stream.entries.has("DecodeParms")) fail("a content stream uses a filter option that is not supported");
  const filter = canonical(stream.entries.get("Filter") || "");
  const data = b.subarray(stream.from, stream.to);
  if (filter === "") {
    if (data.length > room) fail(TOO_MUCH_DRAWING);
    return data;
  }
  if (filter !== "/FlateDecode" && filter !== "[/FlateDecode]") fail("a content stream uses a filter that is not supported");
  try {
    return await inflate(data, room, TOO_MUCH_DRAWING);
  } catch (err) {
    if (err instanceof PdfCheckError) throw err;
    return fail("a content stream could not be inflated");
  }
}

const IDENTITY = [1, 0, 0, 1, 0, 0];

// Compose a local transformation with the current drawing space.
function transform([a, b, c, d, e, f], m) {
  const result = [
    m[0] * a + m[1] * c, m[0] * b + m[1] * d,
    m[2] * a + m[3] * c, m[2] * b + m[3] * d,
    m[4] * a + m[5] * c + e, m[4] * b + m[5] * d + f
  ];
  if (!result.every(Number.isFinite)) fail("invalid drawing transformation");
  return result;
}

// Transform all four corners, including negative scales, rotations and skews.
function bounds(matrix, x, y, width = 0, height = 0) {
  const [a, b, c, d, e, f] = transform(matrix, [width, 0, 0, height, x, y]);
  const xs = [e, a + e, c + e, a + c + e];
  const ys = [f, b + f, d + f, b + d + f];
  return {
    left: Math.min(...xs), right: Math.max(...xs),
    top: PAGE_HEIGHT - Math.max(...ys), bottom: PAGE_HEIGHT - Math.min(...ys)
  };
}

// Strings are single-byte in the form's fonts. Keep only enough information
// to measure text and distinguish it from an empty or space-only operand.
function textString(raw) {
  const body = raw.slice(1, -1);
  if (raw[0] === "<") {
    const hex = body.replace(/[\0\t\n\f\r ]/g, "");
    if (/[^a-fA-F0-9]/.test(hex)) fail("invalid hex string");
    return (hex.length % 2 ? hex + "0" : hex).replace(/../g, (pair) => String.fromCharCode(parseInt(pair, 16)));
  }
  return body.replace(/\\(?:\r\n|[\r\n]|[0-7]{1,3}|.)/g, (escape) => {
    const code = escape.slice(1);
    if (/^[\n\r]/.test(code)) return "";
    if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 255);
    return /[nrtbf]/.test(code) ? " " : code;
  });
}

function* tokens(data, from = 0, end = data.length) {
  let i = from;
  while ((i = skipWhite(data, i, end)) < end) {
    const c = data[i];
    if (c === 37) {
      while (i < end && data[i] !== 10 && data[i] !== 13) i++;
    } else if (c === 47) {
      let j = i + 1;
      while (j < end && isRegular(data[j])) j++;
      yield { name: decodeName(latin1(data, i + 1, j)) };
      i = j;
    } else if (isDelimiter(c)) {
      if (c !== 40 && c !== 91 && (c !== 60 || data[i + 1] === 60)) fail("unsupported drawing operand");
      const stop = endOfValue(data, i, end);
      if (stop < 0) fail("a content stream could not be read");
      if (c === 91) yield { array: tokens(data, i + 1, stop - 1) };
      else yield { text: textString(latin1(data, i, stop)) };
      i = stop;
    } else {
      let j = i;
      while (j < end && isRegular(data[j])) j++;
      const word = latin1(data, i, j);
      yield NUMBER.test(word) ? Number(word) : word;
      i = j;
    }
  }
}

// pdf-lib's standard Helvetica omits /Widths. These are printable ASCII
// advances (32..126) in thousandths of an em, from the blank page's /F1.
// A conservative 1.1-em estimate alone can push a correctly fitted value in
// the rightmost header field past the edge of the page.
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584
];

function fontMetrics(state, name) {
  if (state.fonts.has(name)) return state.fonts.get(name);
  const font = dictionaryAt(state.resources.get("Font/" + name), state.objects);
  const base = nameValue(font?.get("BaseFont"));
  if (!font || nameValue(font.get("Subtype")) !== "Type1" || font.has("FontDescriptor") ||
      !/^(?:Helvetica|Courier)(?:-Bold|-Oblique|-BoldOblique)?$|^Times-(?:Roman|Bold|Italic|BoldItalic)$/.test(base)) {
    fail("unsupported text font");
  }
  let first = 32, widths = [];
  if (font.has("Widths")) {
    const raw = font.get("Widths");
    first = wholeNumber(font.get("FirstChar"));
    if (first < 0 || raw.length > 2048 || !/^\[\s*\d+(?:\s+\d+)*\s*\]$/.test(raw)) fail("invalid text widths");
    widths = raw.slice(1, -1).trim().split(/\s+/).map(Number);
    if (first + widths.length > 256 || widths.some((n) => n > 1100)) fail("unsupported text widths");
  } else if (base === "Helvetica" && nameValue(font.get("Encoding")) === "WinAnsiEncoding") {
    widths = HELVETICA_WIDTHS;
  }
  const metrics = { first, widths };
  state.fonts.set(name, metrics);
  return metrics;
}

// A text object has a line matrix and a cursor relative to that line. Td,
// TD and T* move the line. Showing text advances just the cursor. For the
// standard Type 1 fonts, allow up to 1.1 em per byte when the precise glyph
// advance is unknown. Check the full possible span against the stage, and
// the possible first glyph origins against the required column.
function moveLine(state, dx, dy) {
  if (!state.line) fail("text is outside a text object");
  state.line = transform(state.line, [1, 0, 0, 1, dx, dy]);
  state.minX = state.maxX = 0;
}

function showText(state, operand, mark) {
  const g = state.graphics;
  if (!state.line || !(g.size > 0) || !(g.scale > 0) || !g.font) fail("invalid text placement");
  const matrix = transform(g.matrix, state.line);
  if (matrix[0] * matrix[3] === matrix[1] * matrix[2]) fail("collapsed text");
  for (const part of operand.array || [operand]) {
    if (Number.isFinite(part)) {
      const shift = part * g.size * g.scale / 1000;
      state.minX -= shift;
      state.maxX -= shift;
      continue;
    }
    if (typeof part.text !== "string") fail("invalid text operand");
    let origin;
    let left = Infinity, right = -Infinity;
    for (const char of part.text) {
      const advance = g.font.widths[char.charCodeAt(0) - g.font.first];
      const width = (advance ?? 1100) * g.size * g.scale / 1000;
      if (char !== " " && char !== "\xa0" && char >= " ") {
        origin ??= bounds(matrix, state.minX, g.rise, state.maxX - state.minX);
        left = Math.min(left, state.minX);
        right = Math.max(right, state.maxX + width);
      }
      const spacing = (g.charSpace + (char === " " ? g.wordSpace : 0)) * g.scale;
      state.minX += (advance === undefined ? 0 : width) + spacing;
      state.maxX += width + spacing;
    }
    if (origin) {
      const box = bounds(matrix, left, g.rise - 0.25 * g.size, right - left, 1.25 * g.size);
      mark(g.mode === 3 ? "hidden" : "text", box, { origin });
    }
  }
}

// Only operators used by the template and pdf-lib overlays are accepted.
// In particular, unknown painting, clipping and external graphics state
// changes cannot be skipped safely when deciding where a stage drew.
const STYLE = new Set(["rg", "RG", "g", "G", "k", "K", "J", "j", "M", "d"]);
const PATH_OPERANDS = new Map([["m", 2], ["l", 2], ["v", 4], ["y", 4], ["c", 6], ["re", 4], ["h", 0]]);
const PATH_END = new Set(["s", "S", "f", "F", "f*", "B", "B*", "b", "b*", "n"]);

function followContent(data, state, mark) {
  const args = [];
  function numbers(count) {
    if (args.length !== count || !args.every(Number.isFinite)) fail("invalid numeric drawing operands");
    return args;
  }
  for (const op of tokens(data)) {
    if (typeof op !== "string") {
      if (args.length >= 6) fail("too many drawing operands");
      args.push(op);
      continue;
    }
    const g = state.graphics;
    const [x, y] = args;
    if (PATH_OPERANDS.has(op)) {
      // Bound every endpoint and control point, including line thickness.
      // A Bezier curve stays in the convex hull of its control points.
      numbers(PATH_OPERANDS.get(op));
      state.path = true;
      const half = g.width / 2;
      if (op === "re") {
        const dx = args[2], dy = args[3];
        mark("vector", bounds(g.matrix, x + Math.min(dx, 0) - half, y + Math.min(dy, 0) - half,
          Math.abs(dx) + g.width, Math.abs(dy) + g.width));
      } else {
        for (let i = 0; i < args.length; i += 2) {
          mark("vector", bounds(g.matrix, args[i] - half, args[i + 1] - half, g.width, g.width));
        }
      }
      args.length = 0;
      continue;
    }
    // pdf-lib sets the line cap (J) between moves. Never let width or
    // transform changes invalidate a path that has already been measured.
    if (state.path && !PATH_END.has(op) && op !== "J") fail("a path changes drawing state before painting");
    switch (op) {
      case "q":
        if (state.saved.length >= MAX_SAVED_STATES) fail("a content stream saves the drawing space too many times");
        state.saved.push({ ...g });
        break;
      case "Q":
        if (!state.saved.length) fail("unmatched drawing space restore");
        state.graphics = state.saved.pop();
        break;
      case "cm":
        g.matrix = transform(g.matrix, numbers(6));
        break;
      case "Do": {
        if (args.length !== 1 || !x?.name) fail("invalid picture operand");
        const picture = state.objects.streams.get(reference(state.resources.get("XObject/" + x.name)));
        if (!picture || nameValue(picture.entries.get("Subtype")) !== "Image") fail("a content stream paints something that is not a picture");
        const [a, b, c, d] = g.matrix;
        if (a * d === b * c) fail("collapsed picture");
        mark("picture", bounds(g.matrix, 0, 0, 1, 1), { name: x.name });
        break;
      }
      case "BI":
        fail("a content stream holds an inline image");
        break;
      case "BT":
        if (state.line) fail("nested text objects");
        state.line = IDENTITY;
        state.minX = state.maxX = 0;
        break;
      case "ET":
        if (!state.line) fail("unmatched end of text");
        state.line = null;
        break;
      case "Tf": {
        if (args.length !== 2 || !x?.name || !Number.isFinite(y)) fail("invalid text font");
        g.font = fontMetrics(state, x.name);
        g.size = y;
        break;
      }
      case "Tm":
        if (!state.line) fail("text is outside a text object");
        state.line = numbers(6).slice();
        state.minX = state.maxX = 0;
        break;
      case "Td":
      case "TD":
        numbers(2);
        if (op === "TD") g.leading = -y;
        moveLine(state, x, y);
        break;
      case "T*":
        moveLine(state, 0, -g.leading);
        break;
      case "TL": g.leading = numbers(1)[0]; break;
      case "Tc": g.charSpace = numbers(1)[0]; break;
      case "Tw": g.wordSpace = numbers(1)[0]; break;
      case "Ts": g.rise = numbers(1)[0]; break;
      case "Tz": g.scale = numbers(1)[0] / 100; break;
      case "Tr":
        g.mode = numbers(1)[0];
        if (g.mode !== 0 && g.mode !== 3) fail("unsupported text rendering mode");
        break;
      case "'":
      case '"':
      case "Tj":
      case "TJ": {
        if (op === '"') {
          if (!Number.isFinite(x) || !Number.isFinite(y)) fail("invalid text spacing");
          g.wordSpace = x;
          g.charSpace = y;
        }
        if (op === "'" || op === '"') moveLine(state, 0, -g.leading);
        if (args.length !== (op === '"' ? 3 : 1)) fail("invalid text operands");
        const value = args[args.length - 1];
        if (op === "TJ" ? !value?.array : typeof value?.text !== "string") fail("invalid text operand");
        showText(state, value, mark);
        break;
      }
      case "w": g.width = Math.abs(numbers(1)[0]); break;
      default:
        if (PATH_END.has(op)) state.path = false;
        else if (!STYLE.has(op)) fail("unsupported drawing operator");
    }
    args.length = 0;
  }
  if (args.length) fail("unfinished drawing operator");
}

// Graphics state continues across streams. Remember each mark's originating
// stream so only additions can satisfy the next stage's requirements.
async function findMarks(bytes, objects, contents, resources) {
  if (contents.length > MAX_CONTENT_STREAMS) fail("the page draws too many content streams");
  const state = {
    objects, resources, fonts: new Map(), saved: [], line: null, path: false,
    graphics: { matrix: IDENTITY, width: 1, leading: 0, mode: 0, rise: 0, scale: 1, charSpace: 0, wordSpace: 0 }
  };
  const marks = [];
  const saves = new Set();
  let room = MAX_CONTENT_BYTES;
  for (const stream of contents) {
    const data = await contentBytes(bytes, objects.streams.get(stream), room);
    room -= data.length;
    if (data.length <= 8 && latin1(data, 0, data.length).trim() === "q") saves.add(stream);
    followContent(data, state, (kind, box, extra) => {
      if (marks.length >= MAX_MARKS) fail("the page paints too many marks");
      marks.push({ stream, kind, ...box, ...extra });
    });
  }
  if (state.saved.length || state.line || state.path) fail("unfinished drawing state");
  return { marks, saves };
}

/**
 * Read one upright, correctly sized Plan Signatures page. With stage "client",
 * also verify the bundled template and all required Section I fields.
 */
export async function inspectPlanPage(bytes, options = {}) {
  // A misspelt stage must not pass as "no stage asked for".
  if (options.stage !== undefined && options.stage !== "client") throw new TypeError('stage must be "client"');
  const tail = Math.max(0, bytes.length - TAIL_BYTES);
  if (indexOfWord(bytes, END_OF_FILE, tail) < 0 || indexOfWord(bytes, STARTXREF, tail) < 0) fail("the file is cut short");

  const objects = scanObjects(bytes);
  await unpackObjectStreams(bytes, objects);

  const pages = [];
  const trees = [];
  for (const [number, object] of objects.dicts) {
    const entries = dictEntries(object.bytes, object.from, object.to);
    if (!entries) fail("object " + number + " could not be read");
    const type = nameValue(entries.get("Type"));
    if (type === "Page") pages.push({ number, entries });
    else if (type === "Pages") trees.push({ number, entries });
  }
  if (pages.length !== 1) fail("the file has " + pages.length + " pages, not 1");
  if (trees.length !== 1) fail("the file has " + trees.length + " page lists, not 1");
  const page = pages[0];
  const tree = trees[0];
  const kids = referenceList(tree.entries.get("Kids"));
  if (wholeNumber(tree.entries.get("Count")) !== 1 || !kids || kids.length !== 1 || kids[0] !== page.number) {
    fail("the page list does not hold exactly this one page");
  }
  if (reference(page.entries.get("Parent")) !== tree.number) fail("the page is not in the page list");
  // The one page list is the whole tree. With a parent of its own it could
  // hand down values from somewhere this check does not look.
  if (tree.entries.has("Parent")) fail("the page list is not the top of the page tree");

  // A page without its own size, turn or resources takes them from its page
  // list (PDF 32000-1, 7.7.3.4). pdf-lib reads them that way, so the signing
  // page does too, and this check has to agree with it. The page's own entry
  // comes first.
  const inherited = (name) => (page.entries.has(name) ? page.entries.get(name) : tree.entries.get(name));

  checkBox(inherited("MediaBox"), "MediaBox");
  const cropBox = inherited("CropBox");
  if (cropBox !== undefined) checkBox(cropBox, "CropBox");
  const rotate = inherited("Rotate");
  if (rotate !== undefined && (!/^-?\d{1,6}$/.test(rotate) || Number(rotate) % 360 !== 0)) fail("the page is rotated");
  if (page.entries.has("UserUnit") && Number(page.entries.get("UserUnit")) !== 1) fail("the page is scaled");

  const contents = referenceList(page.entries.get("Contents"));
  if (!contents || contents.length === 0) fail("the page has no usable /Contents");
  for (const number of contents) {
    if (!objects.streams.has(number)) fail("the page draws a stream that is not in the file");
  }
  const resources = flatResources(inherited("Resources"), objects);

  // The stream that draws the printed form itself, once it has been found.
  let formContent = -1;
  let formImage = -1;
  // The client's stage is a stage of the bundled page, so asking for it checks the page too.
  if (options.template || options.stage === "client") {
    for (const pin of TEMPLATE_STREAMS) {
      let found = -1;
      for (const [number, stream] of objects.streams) {
        if (stream.to - stream.from !== pin.bytes) continue;
        if ((await sha256Hex(bytes.subarray(stream.from, stream.to))) === pin.sha256) {
          found = number;
          break;
        }
      }
      if (found < 0) fail("the bundled blank page is not in the file");
      const used = pin.role === "content"
        ? contents.includes(found)
        : Array.from(resources.values()).includes(found + " 0 R");
      if (!used) fail("the page does not draw the bundled blank page");
      if (pin.role === "content") formContent = found;
      else formImage = found;
    }
  }

  // Structural inspection alone remains usable for reporting a bad upload.
  // Both signing checks below require the entire drawing to be readable.
  let marks = null, pictures = null, saves;
  let unread = "";
  try {
    ({ marks, saves } = await findMarks(bytes, objects, contents, resources));
    pictures = marks.filter((mark) => mark.kind === "picture");
  } catch (err) {
    if (!(err instanceof PdfCheckError)) throw err;
    unread = err.message;
  }

  if (options.stage === "client") {
    if (!marks) fail(unread);
    const form = pictures.filter((picture) => picture.stream === formContent);
    if (form.length !== 1 || form[0] !== marks[0] || !samePlace(form[0], SHEET, ON_THE_SHEET) ||
        reference(resources.get("XObject/" + form[0].name)) !== formImage) {
      fail("the printed form is not where it belongs on the sheet");
    }
    if (page.entries.has("Annots") && canonical(page.entries.get("Annots")) !== "[]") fail("unsupported page annotations");
    // The pinned content includes invisible text over the full-page image.
    const added = marks.filter((mark) => mark.stream !== formContent);
    if (added.some((mark) => reaches(mark, SECTION_II_ROW))) fail("the page already holds Section II marks");
    if (added.some((mark) => reaches(mark, SECTION_III_BOX))) fail("the page already holds Section III marks");
    requireRow(added, "client");
    if (added.some((mark) => reaches(mark, LRP_ROW))) requireRow(added, "lrp");
  }

  return {
    bytes,
    dicts: objects.dicts,
    streams: objects.streams,
    info: infoNumber(bytes, objects),
    page: { ...page, contents, resources, pictures, marks, saves, unread }
  };
}

const isContainer = (stream) => stream.type === "ObjStm" || stream.type === "XRef";

function sameEntries(before, after, ...except) {
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (except.includes(name)) continue;
    const a = before.get(name), b = after.get(name);
    // pdf-lib inserts spaces in the bundled template's filter arrays.
    if (name === "Filter" && a && b && canonical(a) === canonical(b)) continue;
    if (a !== b) return false;
  }
  return true;
}

/**
 * Compare two inspectPlanPage results. pdf-lib preserves the previous content
 * streams and resources, wraps them in a graphics save/restore and appends a
 * new overlay. Only marks in the new streams can complete the requested stage.
 */
export function sameClientPage(client, upload, { stage = "qp" } = {}) {
  if (stage !== "qp" && stage !== "np") throw new TypeError('stage must be "qp" or "np"');
  for (const [number, stream] of client.streams) {
    if (isContainer(stream)) continue;
    const other = upload.streams.get(number);
    if (!other || isContainer(other)) fail("stream " + number + " of the client page is missing");
    if (!sameEntries(stream.entries, other.entries)) fail("stream " + number + " of the client page has a different dictionary");
    if (!sameBytes(client.bytes, stream.from, stream.to, upload.bytes, other.from, other.to)) {
      fail("stream " + number + " of the client page has different bytes");
    }
  }

  if (upload.page.number !== client.page.number) fail("the page is a different object");
  let next = 0;
  for (const number of upload.page.contents) {
    if (next < client.page.contents.length && number === client.page.contents[next]) next++;
  }
  if (next !== client.page.contents.length) fail("the page no longer draws the client page in order");
  if (upload.page.contents.length <= client.page.contents.length) fail("nothing was added to the client page");
  for (const [name, target] of client.page.resources) {
    if (upload.page.resources.get(name) !== target) fail("the page resource " + name + " changed");
  }

  for (const [number, object] of client.dicts) {
    if (number === client.page.number) continue;
    const other = upload.dicts.get(number);
    if (!other) fail("object " + number + " of the client page is missing");
    if (number === client.info) {
      // pdf-lib updates /ModDate on save. Other metadata must survive unchanged.
      if (number !== upload.info) fail("the document information changed");
      const before = dictEntries(object.bytes, object.from, object.to);
      const after = dictEntries(other.bytes, other.from, other.to);
      if (!sameEntries(before, after, "ModDate")) fail("the document information changed");
    } else if (!sameBytes(object.bytes, object.from, object.to, other.bytes, other.from, other.to)) {
      fail("object " + number + " of the client page changed");
    }
  }

  if (!sameEntries(client.page.entries, upload.page.entries, "Contents", "Resources")) fail("the page dictionary changed");

  if (!client.page.marks) fail(client.page.unread);
  if (!upload.page.marks) fail(upload.page.unread);
  const clientStreams = new Set(client.page.contents);
  const kept = upload.page.marks.filter((mark) => clientStreams.has(mark.stream));
  const added = upload.page.marks.filter((mark) => !clientStreams.has(mark.stream));
  // No drawing or state changes may be interleaved with the original streams,
  // even when a transform would leave all the bounding boxes identical.
  const offset = upload.page.contents.indexOf(client.page.contents[0]);
  if (upload.page.contents.slice(0, offset).some((stream) => !upload.page.saves.has(stream)) ||
      client.page.contents.some((stream, i) => stream !== upload.page.contents[offset + i]) ||
      upload.page.contents.slice(offset + client.page.contents.length).some((stream) => clientStreams.has(stream)) ||
      kept.length !== client.page.marks.length || kept.some((mark, i) => !samePlace(mark, client.page.marks[i]))) {
    fail("the client page's marks no longer sit where they were");
  }
  requireRow(added, stage);
}
