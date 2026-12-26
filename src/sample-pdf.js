// Generates a clean, valid 4-page sample PDF completely offline in pure JS
// so users can immediately test reading modes, bookmarks, search, and AES-256 security changes.

function buildPdf(pages) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  // 1: Catalog, 2: Pages, 3: Font Helvetica, 4: Font Helvetica-Bold
  const catalogId = addObj("");
  const pagesId = addObj("");
  const fontRegId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const fontBoldId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

  const pageIds = [];
  for (const stream of pages) {
    const streamBytes = new TextEncoder().encode(stream);
    const contentId = addObj(
      `<< /Length ${streamBytes.length} >>\nstream\n${stream}\nendstream`
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontRegId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  // Add Outline (Table of Contents) for testing TOC navigation
  const outlineItems = [];
  const titles = [
    "1. Welcome to PDF Viewer",
    "2. Reading Modes & Gestures",
    "3. Local PDF Security (AES-256)",
    "4. Offline PWA on iPadOS",
  ];
  const outlineRootId = objects.length + 1;
  addObj(""); // placeholder for outline root
  for (let i = 0; i < pageIds.length; i++) {
    outlineItems.push(addObj(""));
  }
  objects[outlineRootId - 1] = `<< /Type /Outlines /First ${outlineItems[0]} 0 R /Last ${outlineItems[outlineItems.length - 1]} 0 R /Count ${outlineItems.length} >>`;
  for (let i = 0; i < outlineItems.length; i++) {
    const prev = i > 0 ? `/Prev ${outlineItems[i - 1]} 0 R` : "";
    const next = i < outlineItems.length - 1 ? `/Next ${outlineItems[i + 1]} 0 R` : "";
    objects[outlineItems[i] - 1] = `<< /Title (${titles[i]}) /Parent ${outlineRootId} 0 R ${prev} ${next} /Dest [${pageIds[i]} 0 R /Fit] >>`;
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlineRootId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let out = "%PDF-1.7\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [0];
  const encoder = new TextEncoder();

  // Compute exact byte offsets
  let byteLen = encoder.encode(out).length;
  const chunks = [encoder.encode(out)];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    const buf = encoder.encode(objStr);
    chunks.push(buf);
    byteLen += buf.length;
  }

  const xrefOffset = byteLen;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(encoder.encode(xref));

  const total = chunks.reduce((s, c) => s + c.length, 0);
  const result = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    result.set(c, pos);
    pos += c.length;
  }
  return result;
}

function escapePdfText(s) {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function pageContent(badge, title, subtitle, paragraphs, pageNum) {
  const lines = [];
  // Subtle header accent bar
  lines.push("0.00 0.48 1.00 rg 56 760 483 4 re f");
  // Badge
  lines.push(`BT /F2 11 Tf 0.00 0.48 1.00 rg 56 734 Td (${escapePdfText(badge)}) Tj ET`);
  // Title
  lines.push(`BT /F2 26 Tf 0.11 0.11 0.12 rg 56 696 Td (${escapePdfText(title)}) Tj ET`);
  // Subtitle
  lines.push(`BT /F1 13 Tf 0.40 0.40 0.44 rg 56 668 Td (${escapePdfText(subtitle)}) Tj ET`);
  // Divider
  lines.push("0.88 0.88 0.90 rg 56 648 483 1 re f");

  let y = 612;
  for (const p of paragraphs) {
    lines.push(`BT /F1 12.5 Tf 0.16 0.16 0.18 rg 56 ${y} Td (${escapePdfText(p)}) Tj ET`);
    y -= 24;
  }

  // Footer
  lines.push("0.88 0.88 0.90 rg 56 68 483 1 re f");
  lines.push(`BT /F1 10 Tf 0.55 0.55 0.58 rg 56 48 Td (PDF Viewer Sample Guide — 100% Local Processing) Tj ET`);
  lines.push(`BT /F2 10 Tf 0.55 0.55 0.58 rg 500 48 Td (Page ${pageNum} / 4) Tj ET`);

  return lines.join("\n");
}

export function createSamplePdfBytes() {
  return buildPdf([
    pageContent(
      "CHAPTER 1 — QUICK START",
      "Welcome to PDF Viewer",
      "iPadOS-inspired Reader & Local PDF Security Manager",
      [
        "This sample PDF lets you try every feature right away.",
        "",
        "- Tap the center of the page to hide or show the frosted toolbars.",
        "- Tap the left or right edge (or swipe) to turn pages smoothly.",
        "- Open the top-left Sidebar to view Thumbnails, Table of Contents, and Bookmarks.",
        "- Open Display Settings (Aa) to switch between Single, Spread, and Continuous modes.",
        "- Toggle RTL (Right-to-Left) for Japanese books and manga reading.",
        "- Switch between Light, Sepia, Dark, and Midnight themes for comfortable reading.",
      ],
      1
    ),
    pageContent(
      "CHAPTER 2 — READING EXPERIENCE",
      "Reading Modes & Navigation",
      "Designed for long-form books, technical docs, and manga on iPad",
      [
        "1. Single Page Mode: Clean one-page focus with tap and swipe navigation.",
        "2. Double Spread Mode: Book-like two-page layout with Cover Page option.",
        "3. Continuous Scroll: Smooth vertical scroll for papers and reports.",
        "",
        "Try opening the Search button in the top toolbar and search for 'AES-256'",
        "or 'Bookmark' to jump straight to matching pages.",
        "",
        "Your current page and bookmarks are automatically saved on your device.",
      ],
      2
    ),
    pageContent(
      "CHAPTER 3 — SECURITY",
      "Local PDF Security (AES-256)",
      "Powered by qpdf WebAssembly — Zero server uploads",
      [
        "Tap the Shield / Lock icon in the top toolbar to inspect or update security:",
        "",
        "- Add or change the Open Password (User Password).",
        "- Add or change the Permissions Password (Owner Password).",
        "- Configure Printing (Full / Low Resolution / Disabled).",
        "- Configure Text & Image Copying and Document Editing permissions.",
        "- Decrypt and remove password protection using the current password.",
        "",
        "Every encryption and decryption runs 100% locally inside your browser.",
      ],
      3
    ),
    pageContent(
      "CHAPTER 4 — IPADOS PWA",
      "Offline PWA on iPad",
      "Add to Home Screen in Safari for a native full-screen experience",
      [
        "How to install on iPad:",
        "1. Open the hosted URL in iPad Safari.",
        "2. Tap the Share button and choose 'Add to Home Screen'.",
        "3. Launch from the Home Screen icon — works completely offline!",
        "",
        "All PDFs added to your library stay inside your iPad's IndexedDB storage",
        "and are never uploaded to any external server.",
      ],
      4
    ),
  ]);
}
