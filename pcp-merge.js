/* Work on in-memory PDF copies. The full PCP stays on the staff device. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./form-stamp.js"));
  else root.PcpMerge = factory(root.FormStamp);
})(typeof globalThis !== "undefined" ? globalThis : this, function (FormStamp) {
  var footer = FormStamp.TIMESTAMP_FOOTER;

  function fitLine(text, font) {
    var line = String(text || "").replace(/[^\x21-\x7e]+/g, " ").trim();
    // A PDF Tj operator advances one glyph at a time, without kerning.
    var width = 0, cutoff = 0;
    var dots = font.widthOfTextAtSize("...", footer.size);
    for (var i = 0; i < line.length; i++) {
      width += font.widthOfTextAtSize(line[i], footer.size);
      if (width + dots <= footer.maxW) cutoff = i + 1;
      if (width > footer.maxW) return line.slice(0, cutoff).replace(/\s+\S*$/, "") + "...";
    }
    return line;
  }

  async function prepareSignedPage(signedPageBytes, timestampText, PDFLib) {
    var pdf = await PDFLib.PDFDocument.load(signedPageBytes, { updateMetadata: false });
    if (pdf.getPageCount() !== 1) throw new Error("Choose a single signed Plan Signatures page.");
    var page = pdf.getPage(0);
    // Each stamp gets a dedicated stream on a freshly loaded page. Remove only
    // our own earlier export overlay, leaving the signature drawings intact.
    var key = PDFLib.PDFName.of("PcpAudit");
    var version = PDFLib.PDFName.of("v1");
    var streams = page.node.Contents();
    var changed = false;
    if (streams instanceof PDFLib.PDFArray) {
      for (var i = streams.size() - 1; i >= 0; i--) {
        if (streams.lookup(i).dict.get(key) === version) {
          pdf.context.delete(streams.get(i));
          streams.remove(i);
          changed = true;
        }
      }
    }
    if (!timestampText || !/[\x21-\x7e]/.test(timestampText)) return { pdf, changed, timestampStamped: false };
    if (page.getHeight() < footer.bottom || page.getWidth() < footer.right || page.getRotation().angle % 360) {
      throw new Error("Choose an upright Plan Signatures page with room for the timestamp.");
    }
    var font = await pdf.embedFont(PDFLib.StandardFonts.Helvetica);
    page.drawText(fitLine(timestampText, font), {
      font, size: footer.size, color: PDFLib.rgb(0.38, 0.38, 0.38),
      x: footer.x, y: page.getHeight() - footer.baselineTop
    });
    streams = page.node.Contents();
    streams.lookup(streams.size() - 1).dict.set(key, version);
    return { pdf, changed: true, timestampStamped: true };
  }

  async function stampAuditTimestampOnPage({ signedPageBytes, timestampText, PDFLib }) {
    var prepared = await prepareSignedPage(signedPageBytes, timestampText, PDFLib);
    return prepared.changed ? prepared.pdf.save() : signedPageBytes;
  }

  async function mergeSignedPageIntoPcp({
    fullPcpBytes, signedPageBytes, mode = "auto", replacePageIndex = null,
    timestampEnabled = false, timestampText = "", PDFLib
  }) {
    var full = await PDFLib.PDFDocument.load(fullPcpBytes, { updateMetadata: false });
    var count = full.getPageCount();
    if (!count) throw new Error("Choose a full PCP with at least one page.");
    var action = mode === "auto" ? (count >= 2 ? "replace_last" : "append") : mode;
    var index;
    if (action === "append") index = count;
    else if (action === "replace_last") index = count - 1;
    else if (action === "replace_index") {
      if (!Number.isInteger(replacePageIndex) || replacePageIndex < 0 || replacePageIndex >= count) {
        throw new RangeError("Choose a page within the full PCP to replace.");
      }
      index = replacePageIndex;
    } else throw new Error("Unknown PDF merge mode.");

    var signed = await prepareSignedPage(signedPageBytes, timestampEnabled === true ? timestampText : "", PDFLib);
    var pages = await full.copyPages(signed.pdf, [0]);
    if (index < count) full.removePage(index);
    full.insertPage(index, pages[0]);
    return {
      bytes: await full.save(),
      pageCount: full.getPageCount(),
      action,
      replacedPageNumber: index < count ? index + 1 : null,
      timestampStamped: signed.timestampStamped
    };
  }

  return { mergeSignedPageIntoPcp, stampAuditTimestampOnPage };
});
