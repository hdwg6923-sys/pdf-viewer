// PDF.js 4.x Rendering Engine for iPadOS Reading Experience
// Supports Single, Double Spread (with cover option), Continuous Scroll (lazy IO),
// RTL/LTR, Retina DPR cap for iPad memory safety, Thumbnails, Outline, and Search.

import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "../vendor/pdfjs/pdf.worker.min.mjs",
  import.meta.url
).href;

const CMAP_URL = new URL("../vendor/pdfjs/cmaps/", import.meta.url).href;
const STD_FONT_URL = new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).href;

export const PasswordResponses = pdfjsLib.PasswordResponses;

export async function openPdfDocument(bytes, password = "") {
  const data = new Uint8Array(bytes); // PDF.js transfers the buffer to worker, so always copy
  const loadingTask = pdfjsLib.getDocument({
    data,
    password: password || undefined,
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STD_FONT_URL,
    useSystemFonts: true,
  });
  return loadingTask.promise;
}

export async function renderFirstPageThumbnail(bytes, password = "") {
  let doc = null;
  try {
    doc = await openPdfDocument(bytes, password);
    const page = await doc.getPage(1);
    const baseVp = page.getViewport({ scale: 1 });
    const targetWidth = 300;
    const scale = Math.min(targetWidth / baseVp.width, 1.5);
    const vp = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
    const numPages = doc.numPages;
    // Detect owner-only encrypted PDFs via PDF.js permissions without spawning qpdf.wasm!
    let encrypted = Boolean(password);
    if (!encrypted && typeof doc.getPermissions === "function") {
      try {
        const perms = await doc.getPermissions();
        if (Array.isArray(perms)) encrypted = true;
      } catch {
        // ignore
      }
    }
    await doc.destroy();
    return { thumbnail: dataUrl, numPages, encrypted };
  } catch (err) {
    if (doc) {
      try {
        await doc.destroy();
      } catch {
        // ignore
      }
    }
    if (err?.name === "PasswordException") {
      return { thumbnail: null, numPages: 0, encrypted: true, needsPassword: true };
    }
    throw err;
  }
}

export class PdfReaderController {
  constructor(viewportEl, stageEl, callbacks = {}) {
    this.viewportEl = viewportEl;
    this.stageEl = stageEl;
    this.callbacks = callbacks;

    this.pdfDoc = null;
    this.numPages = 0;
    this.currentPage = 1;

    this.settings = {
      layout: "single", // single | spread | continuous
      direction: "ltr", // ltr | rtl
      coverSeparate: true,
      fitMode: "page", // page | width | custom
      zoom: 1.0,
    };

    this.renderToken = 0;
    this.activeRenderTasks = new Map();
    this.activeThumbTasks = new Map();
    this.io = null;
    this.scrollSyncTimer = null;
    this.textCache = new Map();

    this.onScrollBound = this.handleScroll.bind(this);
    this.viewportEl.addEventListener("scroll", this.onScrollBound, { passive: true });
  }

  setDocument(pdfDoc, initialPage = 1, settingsPatch = {}) {
    this.cancelAllRenders();
    this.disconnectObserver();
    this.textCache.clear();

    this.pdfDoc = pdfDoc;
    this.numPages = pdfDoc ? pdfDoc.numPages : 0;
    this.currentPage = Math.max(1, Math.min(initialPage || 1, this.numPages || 1));
    this.settings = { ...this.settings, ...settingsPatch };
    return this.render();
  }

  updateSettings(patch, options = {}) {
    this.settings = { ...this.settings, ...patch };
    return this.render(options);
  }

  getSpreadPages(pageNum) {
    if (!this.numPages) return [];
    const p = Math.max(1, Math.min(pageNum, this.numPages));
    if (this.settings.layout !== "spread") return [p];
    if (this.settings.coverSeparate) {
      if (p === 1) return [1];
      const left = p % 2 === 0 ? p : p - 1;
      const right = left + 1;
      return right <= this.numPages ? [left, right] : [left];
    } else {
      const left = p % 2 === 1 ? p : p - 1;
      const right = left + 1;
      return right <= this.numPages ? [left, right] : [left];
    }
  }

  async goToPage(pageNum, { smooth = false } = {}) {
    if (!this.pdfDoc) return;
    const clamped = Math.max(1, Math.min(Number(pageNum) || 1, this.numPages));
    this.currentPage = clamped;

    if (this.settings.layout === "continuous") {
      const target = this.stageEl.querySelector(`[data-page="${clamped}"]`);
      if (target) {
        target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
      }
      this.callbacks.onPageChange?.(this.currentPage, this.numPages);
      return;
    }

    await this.render();
    this.viewportEl.scrollTo({ top: 0, left: 0 });
    this.callbacks.onPageChange?.(this.currentPage, this.numPages);
  }

  nextPage() {
    if (!this.pdfDoc) return;
    if (this.settings.layout === "spread") {
      const spread = this.getSpreadPages(this.currentPage);
      const next = spread[spread.length - 1] + 1;
      if (next <= this.numPages) this.goToPage(next);
    } else {
      if (this.currentPage < this.numPages) this.goToPage(this.currentPage + 1);
    }
  }

  prevPage() {
    if (!this.pdfDoc) return;
    if (this.settings.layout === "spread") {
      const spread = this.getSpreadPages(this.currentPage);
      const prev = spread[0] - 1;
      if (prev >= 1) this.goToPage(prev);
    } else {
      if (this.currentPage > 1) this.goToPage(this.currentPage - 1);
    }
  }

  cancelAllRenders() {
    for (const task of this.activeRenderTasks.values()) {
      try {
        task.cancel();
      } catch {
        // ignore
      }
    }
    this.activeRenderTasks.clear();
    this.cancelAllThumbRenders();
  }

  cancelAllThumbRenders() {
    for (const task of this.activeThumbTasks.values()) {
      try {
        task.cancel();
      } catch {
        // ignore
      }
    }
    this.activeThumbTasks.clear();
  }

  cancelThumbRender(pageNum) {
    const task = this.activeThumbTasks.get(pageNum);
    if (task) {
      try {
        task.cancel();
      } catch {
        // ignore
      }
      this.activeThumbTasks.delete(pageNum);
    }
  }

  disconnectObserver() {
    if (this.io) {
      this.io.disconnect();
      this.io = null;
    }
  }

  computeScale(pageWidth, pageHeight, isSpreadPair) {
    const isFullscreen = this.viewportEl.closest(".fullscreen-mode") !== null;
    const isChromeHidden = this.viewportEl.closest(".chrome-hidden") !== null;
    const cs = getComputedStyle(this.viewportEl);
    const padX = isFullscreen || isChromeHidden
      ? 0
      : (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = isFullscreen || isChromeHidden
      ? 0
      : (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const availW = Math.max(240, this.viewportEl.clientWidth - padX);
    const availH = Math.max(240, this.viewportEl.clientHeight - padY);
    const spreadGap = isFullscreen ? 0 : 6;
    const targetW = isSpreadPair ? (availW - spreadGap) / 2 : availW;

    let baseScale = 1;
    if (this.settings.fitMode === "width") {
      baseScale = targetW / pageWidth;
    } else if (this.settings.fitMode === "page") {
      baseScale = Math.min(targetW / pageWidth, availH / pageHeight);
    } else {
      baseScale = (targetW / pageWidth) * this.settings.zoom;
    }

    if (this.settings.fitMode !== "custom") {
      baseScale *= this.settings.zoom;
    }
    return Math.max(0.25, Math.min(baseScale, 5.0));
  }

  clearStageCanvases() {
    this.stageEl.querySelectorAll("canvas").forEach((c) => {
      c.width = 0;
      c.height = 0;
    });
    this.stageEl.innerHTML = "";
  }

  async render(options = {}) {
    if (!this.pdfDoc) {
      this.clearStageCanvases();
      return;
    }

    const { preserveScroll = false, onLayoutReady = null } = options;
    const token = ++this.renderToken;
    this.cancelAllRenders();
    this.disconnectObserver();
    this.clearStageCanvases();

    const firstPage = await this.pdfDoc.getPage(this.currentPage);
    if (token !== this.renderToken) return;
    const baseVp = firstPage.getViewport({ scale: 1 });

    if (this.settings.layout === "continuous") {
      await this.renderContinuous(baseVp, token, { preserveScroll, onLayoutReady });
    } else {
      const pages = this.getSpreadPages(this.currentPage);
      const isPair = pages.length === 2;

      // Measure both pages in spread mode so mixed portrait/landscape pages never overflow
      const pageVps = [];
      let maxW = baseVp.width;
      let maxH = baseVp.height;
      for (const pNum of pages) {
        const pObj = pNum === this.currentPage ? firstPage : await this.pdfDoc.getPage(pNum);
        if (token !== this.renderToken) return;
        const pVp = pObj.getViewport({ scale: 1 });
        pageVps.push({ pageNum: pNum, vp: pVp });
        if (pVp.width > maxW) maxW = pVp.width;
        if (pVp.height > maxH) maxH = pVp.height;
      }
      const scale = this.computeScale(maxW, maxH, isPair);

      const row = document.createElement("div");
      row.className = `spread-row ${this.settings.direction === "rtl" ? "rtl" : ""}`;
      this.stageEl.appendChild(row);

      // Append all spread page wrappers up front to avoid layout jump, then render in parallel
      const targets = pageVps.map(({ pageNum, vp: pVp }) => {
        const wrapper = this.createPageWrapper(pageNum, pVp.width * scale, pVp.height * scale);
        row.appendChild(wrapper);
        return { pageNum, wrapper };
      });

      onLayoutReady?.();

      await Promise.all(
        targets.map(({ pageNum, wrapper }) =>
          this.renderPageIntoWrapper(pageNum, wrapper, scale, token)
        )
      );
      if (token !== this.renderToken) return;

      this.callbacks.onZoomChange?.(scale);
    }

    this.callbacks.onPageChange?.(this.currentPage, this.numPages);
  }

  async renderContinuous(sampleVp, token, { preserveScroll = false, onLayoutReady = null } = {}) {
    const scale = this.computeScale(sampleVp.width, sampleVp.height, false);
    this.callbacks.onZoomChange?.(scale);

    const estW = Math.round(sampleVp.width * scale);
    const estH = Math.round(sampleVp.height * scale);

    const frag = document.createDocumentFragment();
    for (let p = 1; p <= this.numPages; p++) {
      const wrapper = this.createPageWrapper(p, estW, estH);
      wrapper.dataset.rendered = "0";
      frag.appendChild(wrapper);
    }
    this.stageEl.appendChild(frag);

    if (onLayoutReady) {
      onLayoutReady();
    } else if (!preserveScroll) {
      // Jump immediately to currentPage
      const target = this.stageEl.querySelector(`[data-page="${this.currentPage}"]`);
      if (target && this.currentPage > 1) {
        target.scrollIntoView({ behavior: "auto", block: "start" });
      }
    }

    this.io = new IntersectionObserver(
      (entries) => {
        if (token !== this.renderToken) return;
        for (const entry of entries) {
          const el = entry.target;
          const pageNum = Number(el.dataset.page);
          if (entry.isIntersecting) {
            if (el.dataset.rendered !== "1") {
              el.dataset.rendered = "1";
              this.renderPageIntoWrapper(pageNum, el, scale, token);
            }
          } else if (el.dataset.rendered === "1") {
            // Virtualize offscreen canvases so 100-500p PDFs never hit iPad Safari's Canvas memory limit
            const task = this.activeRenderTasks.get(pageNum);
            if (task) {
              try {
                task.cancel();
              } catch {
                // ignore
              }
              this.activeRenderTasks.delete(pageNum);
            }
            const canvas = el.querySelector("canvas");
            if (canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
            el.dataset.rendered = "0";
          }
        }
      },
      { root: this.viewportEl, rootMargin: "750px 0px" }
    );

    this.stageEl.querySelectorAll(".pdf-page-wrapper").forEach((el) => this.io.observe(el));
  }

  createPageWrapper(pageNum, width, height) {
    const wrapper = document.createElement("div");
    wrapper.className = "pdf-page-wrapper";
    wrapper.dataset.page = String(pageNum);
    wrapper.style.width = `${Math.round(width)}px`;
    wrapper.style.height = `${Math.round(height)}px`;

    const canvas = document.createElement("canvas");
    canvas.className = "pdf-page-canvas";
    wrapper.appendChild(canvas);

    const badge = document.createElement("span");
    badge.className = "pdf-page-badge";
    badge.textContent = String(pageNum);
    wrapper.appendChild(badge);
    return wrapper;
  }

  async renderPageIntoWrapper(pageNum, wrapper, scale, token) {
    if (!this.pdfDoc || token !== this.renderToken) return;
    try {
      const page = await this.pdfDoc.getPage(pageNum);
      if (
        token !== this.renderToken ||
        (this.settings.layout === "continuous" && wrapper.dataset.rendered !== "1")
      ) {
        return;
      }

      const vp = page.getViewport({ scale });
      // Cap DPR to prevent iPad Safari canvas memory crashes on large pages
      const rawDpr = window.devicePixelRatio || 1;
      const maxPixels = 12_000_000; // ~12MP safe limit on iPadOS
      let dpr = Math.min(rawDpr, 2.25);
      while (vp.width * dpr * vp.height * dpr > maxPixels && dpr > 1) {
        dpr = Math.max(1, dpr - 0.25);
      }

      wrapper.style.width = `${Math.round(vp.width)}px`;
      wrapper.style.height = `${Math.round(vp.height)}px`;

      const canvas = wrapper.querySelector("canvas");
      canvas.width = Math.max(1, Math.floor(vp.width * dpr));
      canvas.height = Math.max(1, Math.floor(vp.height * dpr));
      canvas.style.width = `${Math.round(vp.width)}px`;
      canvas.style.height = `${Math.round(vp.height)}px`;

      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const prevTask = this.activeRenderTasks.get(pageNum);
      if (prevTask) {
        try {
          prevTask.cancel();
        } catch {
          // ignore
        }
        this.activeRenderTasks.delete(pageNum);
      }

      const renderTask = page.render({
        canvasContext: ctx,
        viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      this.activeRenderTasks.set(pageNum, renderTask);
      await renderTask.promise;
      this.activeRenderTasks.delete(pageNum);

      // Re-check in case page scrolled offscreen right as render finished
      if (this.settings.layout === "continuous" && wrapper.dataset.rendered !== "1") {
        canvas.width = 0;
        canvas.height = 0;
      }
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") {
        console.warn("Page render warning:", pageNum, err);
      }
    }
  }

  handleScroll() {
    if (this.settings.layout !== "continuous" || !this.pdfDoc) return;
    clearTimeout(this.scrollSyncTimer);
    this.scrollSyncTimer = setTimeout(() => {
      const vp = this.viewportEl;
      // Snap to last page when scrolled to the bottom
      if (vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 24) {
        if (this.numPages !== this.currentPage) {
          this.currentPage = this.numPages;
          this.callbacks.onPageChange?.(this.currentPage, this.numPages);
        }
        return;
      }

      const vpRect = vp.getBoundingClientRect();
      const midY = vpRect.top + vpRect.height * 0.35;
      let bestPage = this.currentPage;
      let bestDist = Infinity;

      const wrappers = this.stageEl.querySelectorAll(".pdf-page-wrapper");
      for (const el of wrappers) {
        const rect = el.getBoundingClientRect();
        if (rect.top <= midY && rect.bottom >= midY) {
          bestPage = Number(el.dataset.page);
          break;
        }
        const center = (rect.top + rect.bottom) / 2;
        const dist = Math.abs(center - midY);
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = Number(el.dataset.page);
        }
      }

      if (bestPage !== this.currentPage) {
        this.currentPage = bestPage;
        this.callbacks.onPageChange?.(this.currentPage, this.numPages);
      }
    }, 80);
  }

  async getOutline() {
    if (!this.pdfDoc) return [];
    const outline = await this.pdfDoc.getOutline();
    if (!outline || !outline.length) return [];

    const flat = [];
    const walk = async (items, depth) => {
      for (const item of items) {
        let pageNum = null;
        try {
          let dest = item.dest;
          if (typeof dest === "string") {
            dest = await this.pdfDoc.getDestination(dest);
          }
          if (Array.isArray(dest) && dest[0]) {
            const idx = await this.pdfDoc.getPageIndex(dest[0]);
            pageNum = idx + 1;
          }
        } catch {
          // ignore unresolvable dest
        }
        flat.push({ title: item.title || "(無題)", depth, pageNum });
        if (item.items?.length) {
          await walk(item.items, depth + 1);
        }
      }
    };
    await walk(outline, 0);
    return flat;
  }

  async renderThumbnailToCanvas(pageNum, canvas, isStillActive = null) {
    if (!this.pdfDoc) return;
    this.cancelThumbRender(pageNum);
    const page = await this.pdfDoc.getPage(pageNum);
    if (isStillActive && !isStillActive()) return;
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(180 / baseVp.width, 1);
    const vp = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const task = page.render({ canvasContext: ctx, viewport: vp });
    this.activeThumbTasks.set(pageNum, task);
    try {
      await task.promise;
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") throw err;
    } finally {
      if (this.activeThumbTasks.get(pageNum) === task) {
        this.activeThumbTasks.delete(pageNum);
      }
    }
    if (isStillActive && !isStillActive()) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  async searchText(query, maxHits = 80, isCancelled = null) {
    if (!this.pdfDoc) return [];
    const q = query.trim().toLowerCase();
    if (!q) return [];

    const isLatinWordChar = (ch) => /[A-Za-z0-9]/.test(ch);

    const hits = [];
    for (let p = 1; p <= this.numPages; p++) {
      if (isCancelled?.()) return [];
      let text = this.textCache.get(p);
      if (text === undefined) {
        const page = await this.pdfDoc.getPage(p);
        if (isCancelled?.()) return [];
        const content = await page.getTextContent();
        // Join PDF text items without inserting artificial spaces between Japanese/CJK glyphs
        let buf = "";
        for (const it of content.items) {
          const s = it.str || "";
          if (!s) continue;
          if (buf && isLatinWordChar(buf[buf.length - 1]) && isLatinWordChar(s[0])) {
            buf += " " + s;
          } else {
            buf += s;
          }
          if (it.hasEOL && buf && !/\s$/.test(buf) && isLatinWordChar(buf[buf.length - 1])) {
            buf += " ";
          }
        }
        text = buf.replace(/[ \t]+/g, " ");
        this.textCache.set(p, text);
      }

      const lower = text.toLowerCase();
      let idx = lower.indexOf(q);
      while (idx !== -1 && hits.length < maxHits) {
        const start = Math.max(0, idx - 26);
        const end = Math.min(text.length, idx + q.length + 34);
        const prefix = start > 0 ? "…" : "";
        const suffix = end < text.length ? "…" : "";
        hits.push({
          pageNum: p,
          before: prefix + text.slice(start, idx),
          match: text.slice(idx, idx + q.length),
          after: text.slice(idx + q.length, end) + suffix,
        });
        idx = lower.indexOf(q, idx + q.length);
      }
      if (hits.length >= maxHits) break;
    }
    return hits;
  }

  destroy() {
    this.cancelAllRenders();
    this.disconnectObserver();
    this.clearStageCanvases();
    this.viewportEl.removeEventListener("scroll", this.onScrollBound);
  }
}
