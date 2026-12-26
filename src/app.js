// Main Controller — iOS PDF Viewer Inspired PWA (100% Local Processing)

import {
  listDocuments,
  getDocumentMeta,
  getDocumentBytes,
  saveDocument,
  updateDocumentMeta,
  replaceDocumentBytes,
  deleteDocument,
  getStorageStats,
  requestPersistentStorage,
  formatBytes,
  generateId,
} from "./db.js";
import {
  openPdfDocument,
  renderFirstPageThumbnail,
  PdfReaderController,
} from "./reader.js";
import { openSecurityModal } from "./security-modal.js";
import { openBulkEditModal } from "./bulk-edit-modal.js";
import { createSamplePdfBytes } from "./sample-pdf.js";
import { ICONS } from "./icons.js";

/* ==========================================================================
   GLOBAL STATE
   ========================================================================== */
const APP_VERSION = "1.8.3";
const PREFS_KEY = "ipad_pdf_viewer_prefs_v1";
const nameCollator = new Intl.Collator("ja", { numeric: true, sensitivity: "base" });
let pendingImportSeries = null;
let draggedDocId = null;
const pendingPageSaves = new Map(); // docId -> { page, numPages, timer }
const openingDocIds = new Set(); // guards against duplicate tabs on double-tap
let docSearchToken = 0;

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
  } catch {
    return {};
  }
}

function savePrefs(patch) {
  const next = { ...state.prefs, ...patch };
  state.prefs = next;
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota
  }
}

const savedPrefs = loadPrefs();

const state = {
  view: "library", // library | reader
  documents: [],
  filter: "all", // all | recent | favorites | encrypted | series
  activeSeries: null, // string | null when viewing a specific series
  groupBySeries: savedPrefs.groupBySeries !== false,
  selectionMode: false,
  selectedIds: new Set(),
  searchQuery: "",
  sortBy: savedPrefs.sortBy || "lastOpened",
  viewMode: savedPrefs.viewMode || "grid",

  prefs: {
    uiTheme: savedPrefs.uiTheme || "light",
    readingTheme: savedPrefs.readingTheme || "light",
    invertDarkPages: savedPrefs.invertDarkPages === true,
    layout: savedPrefs.layout || "single",
    direction: savedPrefs.direction || "ltr",
    coverSeparate: savedPrefs.coverSeparate !== false,
    fitMode: savedPrefs.fitMode || "page",
    brightness: savedPrefs.brightness ?? 100,
  },

  // Multi-tab open documents (passwords kept strictly in memory only)
  tabs: [], // [{ docId, meta, bytes, pdfDoc, password, page, zoom, outline }]
  activeTabId: null,

  chromeHidden: false,
  fullscreenMode: false,
  inspectorOpen: false,
  inspectorTab: "thumbnails",
  activePopover: null, // null | 'display' | 'search'

  docSearchQuery: "",
  docSearchResults: [],
};

/* ==========================================================================
   DOM REFERENCES
   ========================================================================== */
const $ = (id) => document.getElementById(id);

const els = {
  libraryView: $("library-view"),
  readerView: $("reader-view"),
  librarySidebar: $("library-sidebar"),
  mobileSidebarBackdrop: $("mobile-sidebar-backdrop"),
  sidebarNav: $("sidebar-nav"),
  sidebarSeriesSection: $("sidebar-series-section"),
  sidebarSeriesNav: $("sidebar-series-nav"),
  libraryHeading: $("library-heading"),
  libraryContent: $("library-content"),
  seriesHeaderBar: $("series-header-bar"),
  selectionActionBar: $("selection-action-bar"),
  resumeTabsBar: $("resume-tabs-bar"),
  libSearchInput: $("lib-search-input"),
  libSortSelect: $("lib-sort-select"),
  btnGroupSeries: $("btn-group-series"),
  btnSelectMode: $("btn-select-mode"),
  btnViewGrid: $("btn-view-grid"),
  btnViewList: $("btn-view-list"),
  btnImportPdf: $("btn-import-pdf"),
  btnOpenSidebar: $("btn-open-sidebar"),
  btnToggleUiTheme: $("btn-toggle-ui-theme"),
  btnAddSampleSidebar: $("btn-add-sample-sidebar"),
  btnAboutApp: $("btn-about-app"),
  privacyBadge: $("privacy-badge"),
  storageCount: $("storage-count"),
  storageSize: $("storage-size"),
  fileInput: $("file-input"),
  folderInput: $("folder-input"),

  readerShell: $("reader-shell"),
  brightnessOverlay: $("brightness-overlay"),
  readerViewport: $("reader-viewport"),
  readerStage: $("reader-stage"),
  readerTabbar: $("reader-tabbar"),
  readerDocTitle: $("reader-doc-title"),
  readerLockChip: $("reader-lock-chip"),
  btnBackLibrary: $("btn-back-library"),
  btnToggleInspector: $("btn-toggle-inspector"),
  btnReaderSearch: $("btn-reader-search"),
  btnReaderDisplay: $("btn-reader-display"),
  btnReaderBookmark: $("btn-reader-bookmark"),
  btnReaderSecurity: $("btn-reader-security"),
  btnReaderFullscreen: $("btn-reader-fullscreen"),
  btnReaderExport: $("btn-reader-export"),
  btnNavLeft: $("btn-nav-left"),
  btnNavRight: $("btn-nav-right"),
  scrubberRange: $("scrubber-range"),
  scrubberPagePill: $("scrubber-page-pill"),
  zoomIndicator: $("zoom-indicator"),

  inspectorBackdrop: $("inspector-backdrop"),
  inspectorDrawer: $("inspector-drawer"),
  inspectorTitle: $("inspector-title"),
  inspectorBody: $("inspector-body"),
  btnCloseInspector: $("btn-close-inspector"),

  displayPopover: $("display-popover"),
  searchPopover: $("search-popover"),
  toastContainer: $("toast-container"),
  metaThemeColor: $("meta-theme-color"),
  iosBlurFix: $("ios-blur-fix"),
  updateBanner: $("update-banner"),
  btnApplyUpdate: $("btn-apply-update"),
  btnDismissUpdate: $("btn-dismiss-update"),
};

let readerController = null;
let thumbObserver = null;

/* ==========================================================================
   UTILITIES
   ========================================================================== */
function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(message, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type === "error" ? "error" : ""}`;
  el.textContent = message;
  els.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

function formatDate(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function syncTopEdgeColor() {
  if (!els.iosBlurFix) return;
  let color = state.prefs.uiTheme === "dark" ? "#1C1C1E" : "#F9F9FB";
  if (state.view === "reader" && state.chromeHidden) {
    const themeColors = {
      light: "#E5E5EA",
      sepia: "#E7DCC8",
      dark: "#1C1C1E",
      midnight: "#000000",
    };
    color = themeColors[state.prefs.readingTheme] || "#E5E5EA";
  }
  els.iosBlurFix.style.backgroundColor = color;
  els.metaThemeColor.setAttribute("content", color);
}

function applyUiTheme() {
  document.documentElement.dataset.uiTheme = state.prefs.uiTheme;
  syncTopEdgeColor();
  els.btnToggleUiTheme.innerHTML = `
    <span class="sidebar-item-left">
      ${state.prefs.uiTheme === "dark" ? ICONS.sun : ICONS.moon}
      <span>${state.prefs.uiTheme === "dark" ? "ライト外観に切替" : "ダーク外観に切替"}</span>
    </span>
  `;
}

function applyReadingAppearance() {
  els.readerShell.dataset.readingTheme = state.prefs.readingTheme;
  els.readerShell.dataset.invertDark = state.prefs.invertDarkPages ? "true" : "false";
  const dim = Math.max(0, Math.min(0.65, (100 - state.prefs.brightness) / 100));
  els.brightnessOverlay.style.opacity = String(dim);
  els.scrubberRange.classList.toggle("rtl", state.prefs.direction === "rtl");
  syncTopEdgeColor();
}

function getActiveTab() {
  return state.tabs.find((t) => t.docId === state.activeTabId) || null;
}

async function exportPdfFile(bytes, filename) {
  const safeName = filename.toLowerCase().endsWith(".pdf") ? filename : `${filename}.pdf`;
  const blob = new Blob([bytes], { type: "application/pdf" });

  // Use native iPadOS Share Sheet when available (saves directly to Files app / AirDrop)
  if (navigator.canShare && typeof File !== "undefined") {
    try {
      const file = new File([blob], safeName, { type: "application/pdf" });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: safeName });
        return;
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }

  // Fallback standard browser download
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  showToast(`「${safeName}」を書き出しました`);
}

/* ==========================================================================
   iOS PROMPT & CONFIRM MODALS (Replaces native window.prompt / window.confirm)
   ========================================================================== */
function openPromptModal({
  title,
  message = "",
  defaultValue = "",
  placeholder = "",
  inputType = "text",
  okLabel = "保存",
}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal-sheet compact" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h2>${escapeHtml(title)}</h2>
          <button class="icon-btn subtle" id="pm-close" aria-label="閉じる">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          ${message ? `<div style="font-size:14px;color:var(--text-secondary);">${escapeHtml(message)}</div>` : ""}
          <input id="pm-input" class="ios-input" type="${escapeHtml(inputType)}" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(defaultValue)}" autocomplete="off" />
        </div>
        <div class="modal-footer">
          <button type="button" class="secondary-btn" id="pm-cancel">キャンセル</button>
          <button type="button" class="primary-btn" id="pm-ok">${escapeHtml(okLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const input = backdrop.querySelector("#pm-input");
    setTimeout(() => {
      input.focus();
      input.select?.();
    }, 40);

    const finish = (val) => {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === "Escape") finish(null);
    };
    document.addEventListener("keydown", onKey);

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) finish(null);
    });
    backdrop.querySelector("#pm-close").addEventListener("click", () => finish(null));
    backdrop.querySelector("#pm-cancel").addEventListener("click", () => finish(null));
    backdrop.querySelector("#pm-ok").addEventListener("click", () => finish(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(input.value);
    });
  });
}

function openConfirmModal({ title, message = "", okLabel = "OK", danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal-sheet compact" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h2>${escapeHtml(title)}</h2>
          <button class="icon-btn subtle" id="cm-close" aria-label="閉じる">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          <div style="font-size:14.5px;color:var(--text-secondary);white-space:pre-line;">${escapeHtml(message)}</div>
        </div>
        <div class="modal-footer">
          <button type="button" class="secondary-btn" id="cm-cancel">キャンセル</button>
          <button type="button" class="primary-btn ${danger ? "danger" : ""}" id="cm-ok">${escapeHtml(okLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const finish = (val) => {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === "Escape") finish(false);
    };
    document.addEventListener("keydown", onKey);

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) finish(false);
    });
    backdrop.querySelector("#cm-close").addEventListener("click", () => finish(false));
    backdrop.querySelector("#cm-cancel").addEventListener("click", () => finish(false));
    backdrop.querySelector("#cm-ok").addEventListener("click", () => finish(true));
  });
}

/* ==========================================================================
   PASSWORD PROMPT MODAL (iOS Alert Sheet Style)
   ========================================================================== */
function promptPasswordModal(docName, errorMessage = "") {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal-sheet compact" role="dialog" aria-modal="true">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:8px;">
            <span style="color:var(--warning);display:inline-flex;width:20px;height:20px;">${ICONS.lock}</span>
            <h2>パスワードが必要です</h2>
          </div>
          <button class="icon-btn subtle" id="pw-close" aria-label="閉じる">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          <div style="font-size:14px;color:var(--text-secondary);">
            「<strong>${escapeHtml(docName)}</strong>」を開くためのパスワードを入力してください。
          </div>
          ${errorMessage ? `<div class="status-banner danger"><span>${escapeHtml(errorMessage)}</span></div>` : ""}
          <input id="pw-input" class="ios-input" type="password" placeholder="パスワードを入力" autocomplete="off" />
          <div style="font-size:12px;color:var(--text-tertiary);">
            ※ 入力したパスワードは端末に保存されず、この画面を閉じると破棄されます。
          </div>
        </div>
        <div class="modal-footer">
          <button class="secondary-btn" id="pw-cancel">キャンセル</button>
          <button class="primary-btn" id="pw-ok">ロック解除</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const input = backdrop.querySelector("#pw-input");
    setTimeout(() => input.focus(), 40);

    const finish = (val) => {
      backdrop.remove();
      resolve(val);
    };

    backdrop.querySelector("#pw-close").addEventListener("click", () => finish(null));
    backdrop.querySelector("#pw-cancel").addEventListener("click", () => finish(null));
    backdrop.querySelector("#pw-ok").addEventListener("click", () => finish(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(input.value);
      if (e.key === "Escape") finish(null);
    });
  });
}

/* ==========================================================================
   INFO / LICENSES / IPAD INSTALL GUIDE MODAL
   ========================================================================== */
function openAboutModal() {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h2>このアプリについて・ライセンス</h2>
        <button class="icon-btn subtle" id="about-close">${ICONS.close}</button>
      </div>
      <div class="modal-body">
        <div class="ios-group">
          <div class="ios-group-title">アプリ情報</div>
          <div class="ios-group-card">
            <div class="ios-row">
              <div class="ios-row-label">バージョン</div>
              <div style="font-size:14px;font-weight:600;color:var(--text-secondary);">v${APP_VERSION}</div>
            </div>
            <div class="ios-row">
              <div>
                <div class="ios-row-label">最新版へ更新（キャッシュ再読込）</div>
                <div class="ios-row-desc">保存したPDFやしおりは消えずにアプリだけ更新します</div>
              </div>
              <button type="button" class="secondary-btn" id="btn-force-update" style="height:34px;padding:0 12px;font-size:13px;">更新チェック</button>
            </div>
          </div>
        </div>

        <div class="ios-group">
          <div class="ios-group-title">iPadホーム画面への追加方法（PWA）</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <div class="ios-row-label">1. iPadのSafariでこのアプリを開く</div>
              <div class="ios-row-label">2. 画面右上の共有ボタン（□↑）をタップ</div>
              <div class="ios-row-label">3.「ホーム画面に追加」を選択</div>
              <div class="ios-row-desc">以降はアドレスバーなしのフルスクリーンで起動し、オフラインでも読書・セキュリティ変更が可能です。</div>
            </div>
          </div>
        </div>

        <div class="ios-group">
          <div class="ios-group-title">プライバシーとセキュリティ</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <div class="ios-row-label">100% 端末内ローカル処理</div>
              <div class="ios-row-desc">読み込んだPDF、しおり、パスワード、暗号化・復号の処理はすべてお使いのブラウザ（IndexedDB / WebAssembly）内で完結し、外部サーバーへ送信されることはありません。</div>
            </div>
          </div>
        </div>

        <div class="ios-group">
          <div class="ios-group-title">オープンソースライセンス</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <div class="ios-row-label">PDF.js (pdfjs-dist 4.10.38)</div>
              <div class="ios-row-desc">Copyright Mozilla and individual contributors — Apache License 2.0</div>
            </div>
            <div class="ios-row vertical">
              <div class="ios-row-label">QPDF / qpdf-wasm (0.3.1)</div>
              <div class="ios-row-desc">Copyright Jay Berkenbilt and QPDF contributors — Apache License 2.0</div>
            </div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="primary-btn" id="about-ok">閉じる</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#about-close").addEventListener("click", close);
  backdrop.querySelector("#about-ok").addEventListener("click", close);
  backdrop.querySelector("#btn-force-update").addEventListener("click", async () => {
    await forceRefreshAppCache();
  });
}

async function forceRefreshAppCache() {
  if (!navigator.onLine) {
    showToast("オフラインのため更新を確認できません", "error");
    return;
  }
  showToast("最新バージョンを確認中...");
  try {
    const probe = await fetch("./sw.js", { cache: "no-store" });
    if (!probe.ok) throw new Error("unreachable");
  } catch {
    showToast("サーバーに接続できないため更新を中止しました（オフラインデータは保護されています）", "error");
    return;
  }

  let updated = false;
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        // Check for a new Service Worker WITHOUT wiping existing offline caches first
        await reg.update().catch(() => {});
        if (reg.installing) {
          await new Promise((resolve) => {
            const sw = reg.installing;
            const timer = setTimeout(resolve, 6000);
            sw.addEventListener("statechange", () => {
              if (sw.state === "installed" || sw.state === "redundant") {
                clearTimeout(timer);
                resolve();
              }
            });
          });
        }
        if (reg.waiting) {
          updated = true;
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 3000);
            navigator.serviceWorker.addEventListener(
              "controllerchange",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
            reg.waiting.postMessage("SKIP_WAITING");
          });
        }
      }
    }
  } catch {
    // ignore
  }

  if (updated) {
    window.location.reload();
  } else {
    showToast(`すでに最新バージョンです (v${APP_VERSION})`);
  }
}

/* ==========================================================================
   LIBRARY IMPORT & MANAGEMENT (Single, Multi-Select, Folder & Drag-Drop)
   ========================================================================== */
function createImportProgressModal(total) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <div class="spinner" style="width:18px;height:18px;"></div>
          <h2>PDFをまとめて追加中...</h2>
        </div>
      </div>
      <div class="modal-body">
        <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:600;">
          <span id="imp-count">0 / ${total} 冊</span>
          <span id="imp-pct">0%</span>
        </div>
        <div class="progress-bar-outer">
          <div id="imp-bar" class="progress-bar-inner" style="width:0%;"></div>
        </div>
        <div id="imp-filename" style="font-size:12.5px;color:var(--text-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">準備中...</div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const countEl = backdrop.querySelector("#imp-count");
  const pctEl = backdrop.querySelector("#imp-pct");
  const barEl = backdrop.querySelector("#imp-bar");
  const fileEl = backdrop.querySelector("#imp-filename");

  return {
    update(done, filename) {
      const pct = Math.round((done / Math.max(1, total)) * 100);
      countEl.textContent = `${done} / ${total} 冊`;
      pctEl.textContent = `${pct}%`;
      barEl.style.width = `${pct}%`;
      if (filename) fileEl.textContent = filename;
    },
    close() {
      backdrop.remove();
    },
  };
}

function deriveSeriesFromRelativePath(relPath) {
  if (!relPath) return "";
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  // parts: ["FolderName", "file.pdf"] or ["Root", "SubFolder", "file.pdf"] -> take immediate parent folder
  if (parts.length >= 2) {
    return parts[parts.length - 2].trim();
  }
  return "";
}

async function importPdfEntries(entries, { defaultSeries = "" } = {}) {
  const valid = entries
    .filter((e) => e.file && (e.file.type === "application/pdf" || e.file.name.toLowerCase().endsWith(".pdf")))
    .sort((a, b) => nameCollator.compare(a.file.name, b.file.name));

  if (!valid.length) {
    showToast("PDFファイルが見つかりませんでした", "error");
    return;
  }

  const progress = valid.length >= 2 ? createImportProgressModal(valid.length) : null;
  let addedCount = 0;
  let failedCount = 0;
  let lastDocId = null;
  const importedSeriesSet = new Set();

  try {
    for (let i = 0; i < valid.length; i++) {
      const { file, series } = valid[i];
      if (progress) progress.update(i, file.name);
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const targetSeries = (series || defaultSeries || state.activeSeries || "").trim();
        const extra = targetSeries ? { series: targetSeries } : {};
        const doc = await addPdfBytesToLibrary(file.name, bytes, extra);
        lastDocId = doc.id;
        addedCount++;
        if (targetSeries) importedSeriesSet.add(targetSeries);
      } catch (err) {
        console.error(err);
        failedCount++;
        if (err?.message && err.message.includes("保存容量")) {
          showToast(err.message, "error");
          break;
        }
      }
      if (progress) progress.update(i + 1, file.name);
    }
  } finally {
    if (progress) progress.close();
  }

  await refreshLibrary();

  if (addedCount === 1 && lastDocId && failedCount === 0 && !defaultSeries && importedSeriesSet.size === 0) {
    showToast("ライブラリに追加しました");
    openDocumentInReader(lastDocId);
  } else if (addedCount > 0) {
    const seriesList = [...importedSeriesSet];
    const msg =
      seriesList.length === 1
        ? `${addedCount} 冊をシリーズ「${seriesList[0]}」に追加しました`
        : `${addedCount} 冊のPDFをまとめて追加しました`;
    showToast(failedCount ? `${msg}（${failedCount} 件失敗）` : msg);
    if (seriesList.length === 1 && state.groupBySeries && !state.activeSeries) {
      openSeriesView(seriesList[0]);
    }
  } else {
    showToast("PDFの読み込みに失敗しました", "error");
  }
}

async function importFiles(fileList, { useFolderAsSeries = false, fixedSeries = "" } = {}) {
  const raw = Array.from(fileList || []);
  const entries = raw.map((file) => ({
    file,
    series: fixedSeries || (useFolderAsSeries ? deriveSeriesFromRelativePath(file.webkitRelativePath) : ""),
  }));
  await importPdfEntries(entries, { defaultSeries: fixedSeries });
}

async function readDirectoryEntryRecursive(entry, parentFolderName = "") {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => resolve([{ file, series: parentFolderName }]),
        () => resolve([])
      );
    });
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const allEntries = [];
    await new Promise((resolve) => {
      const readBatch = () => {
        reader.readEntries(
          (batch) => {
            if (!batch.length) return resolve();
            allEntries.push(...batch);
            readBatch();
          },
          () => resolve()
        );
      };
      readBatch();
    });
    const results = [];
    for (const child of allEntries) {
      const childFiles = await readDirectoryEntryRecursive(child, entry.name);
      results.push(...childFiles);
    }
    return results;
  }
  return [];
}

async function importFromDropEvent(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const entries = [];
  let usedEntryApi = false;

  for (const item of items) {
    if (typeof item.webkitGetAsEntry === "function") {
      const entry = item.webkitGetAsEntry();
      if (entry) {
        usedEntryApi = true;
        if (entry.isDirectory) {
          const folderFiles = await readDirectoryEntryRecursive(entry, entry.name);
          entries.push(...folderFiles);
        } else if (entry.isFile) {
          const single = await readDirectoryEntryRecursive(entry, "");
          entries.push(...single);
        }
      }
    }
  }

  if (usedEntryApi && entries.length) {
    await importPdfEntries(entries);
  } else if (dataTransfer?.files?.length) {
    await importFiles(dataTransfer.files);
  }
}

function openImportSheet() {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  const inSeriesHint = state.activeSeries
    ? `シリーズ「${state.activeSeries}」に自動で追加されます`
    : "複数ファイルを一度に選択してまとめて追加できます";

  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:var(--accent);display:inline-flex;width:20px;height:20px;">${ICONS.plus}</span>
          <h2>PDFを追加</h2>
        </div>
        <button class="icon-btn subtle" id="imp-sheet-close">${ICONS.close}</button>
      </div>
      <div class="modal-body" style="padding:12px;">
        <div class="ios-group-card">
          <div class="action-menu-list">
            <button class="action-menu-item" id="imp-opt-files">
              <span style="width:20px;height:20px;color:var(--accent);flex-shrink:0;">${ICONS.doc}</span>
              <div>
                <div style="font-weight:600;">PDFファイルを選択（複数OK）</div>
                <div style="font-size:12px;color:var(--text-tertiary);">${escapeHtml(inSeriesHint)}</div>
              </div>
            </button>
            <button class="action-menu-item" id="imp-opt-folder">
              <span style="width:20px;height:20px;color:var(--accent);flex-shrink:0;">${ICONS.folderPlus}</span>
              <div>
                <div style="font-weight:600;">フォルダごとまとめて追加</div>
                <div style="font-size:12px;color:var(--text-tertiary);">フォルダ内のPDFを一括読込し、フォルダ名をシリーズに設定</div>
              </div>
            </button>
            <button class="action-menu-item" id="imp-opt-series-batch">
              <span style="width:20px;height:20px;color:var(--accent);flex-shrink:0;">${ICONS.layers}</span>
              <div>
                <div style="font-weight:600;">シリーズを指定してまとめて追加</div>
                <div style="font-size:12px;color:var(--text-tertiary);">先にシリーズ名を決めてから複数PDFを一括追加</div>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#imp-sheet-close").addEventListener("click", close);

  backdrop.querySelector("#imp-opt-files").addEventListener("click", () => {
    pendingImportSeries = null;
    close();
    els.fileInput.click();
  });

  backdrop.querySelector("#imp-opt-folder").addEventListener("click", () => {
    pendingImportSeries = null;
    close();
    els.folderInput.click();
  });

  backdrop.querySelector("#imp-opt-series-batch").addEventListener("click", () => {
    close();
    openSeriesBeforeImportModal();
  });
}

function openSeriesBeforeImportModal() {
  const existingSeries = getAllSeriesList();
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:var(--accent);display:inline-flex;width:20px;height:20px;">${ICONS.layers}</span>
          <h2>追加先のシリーズを指定</h2>
        </div>
        <button class="icon-btn subtle" id="sbi-close">${ICONS.close}</button>
      </div>
      <div class="modal-body">
        <div class="ios-group">
          <div class="ios-group-title">シリーズ名</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <input id="sbi-input" class="ios-input" type="text" placeholder="新しいシリーズ名を入力..." value="${escapeHtml(state.activeSeries || "")}" autocomplete="off" />
            </div>
          </div>
        </div>
        ${
          existingSeries.length
            ? `
          <div class="ios-group">
            <div class="ios-group-title">既存シリーズから選ぶ</div>
            <div class="series-chip-list">
              ${existingSeries
                .map(
                  (s) => `
                <button type="button" class="series-chip" data-sbi-chip="${escapeHtml(s.name)}">
                  <span>${escapeHtml(s.name)}</span>
                  <span style="font-size:11.5px;color:var(--text-tertiary);">(${s.count})</span>
                </button>
              `
                )
                .join("")}
            </div>
          </div>`
            : ""
        }
      </div>
      <div class="modal-footer">
        <button type="button" class="secondary-btn" id="sbi-cancel">キャンセル</button>
        <button type="button" class="primary-btn" id="sbi-next">PDFを選択へ進む</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const input = backdrop.querySelector("#sbi-input");
  setTimeout(() => input.focus(), 40);
  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#sbi-close").addEventListener("click", close);
  backdrop.querySelector("#sbi-cancel").addEventListener("click", close);

  backdrop.querySelectorAll("[data-sbi-chip]").forEach((chip) => {
    chip.addEventListener("click", () => {
      input.value = chip.dataset.sbiChip;
      backdrop.querySelectorAll("[data-sbi-chip]").forEach((c) => {
        c.classList.toggle("active", c.dataset.sbiChip === input.value);
      });
    });
  });

  const proceed = () => {
    const name = input.value.trim();
    if (!name) {
      showToast("シリーズ名を入力してください", "error");
      return;
    }
    pendingImportSeries = name;
    close();
    els.fileInput.click();
  };

  backdrop.querySelector("#sbi-next").addEventListener("click", proceed);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") proceed();
    if (e.key === "Escape") close();
  });
}

async function addPdfBytesToLibrary(name, bytes, extraMeta = {}) {
  const id = generateId();
  let thumbnail = null;
  let numPages = 0;
  let encrypted = Boolean(extraMeta.encrypted);

  // Detect encryption & render thumbnail in one PDF.js pass (avoids spawning qpdf.wasm during batch imports)
  try {
    const preview = await renderFirstPageThumbnail(bytes, extraMeta._sessionPassword || "");
    thumbnail = preview.thumbnail;
    numPages = preview.numPages;
    if (preview.encrypted) encrypted = true;
  } catch {
    // Thumbnail optional for locked or unusual PDFs
  }

  const now = Date.now();
  const meta = {
    id,
    name: name.toLowerCase().endsWith(".pdf") ? name : `${name}.pdf`,
    size: bytes.byteLength,
    numPages,
    lastPage: 1,
    bookmarks: [],
    favorite: false,
    series: "",
    encrypted,
    thumbnail,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: 0,
    ...extraMeta,
  };
  delete meta._sessionPassword;

  await saveDocument(meta, bytes);
  return meta;
}

async function addSampleDocument() {
  try {
    const bytes = createSamplePdfBytes();
    const meta = await addPdfBytesToLibrary("PDF Viewer 使い方ガイド（サンプル）.pdf", bytes);
    await refreshLibrary();
    showToast("サンプルPDFを追加しました");
    openDocumentInReader(meta.id);
  } catch (err) {
    console.error(err);
    showToast("サンプルPDFの作成に失敗しました", "error");
  }
}

async function refreshLibrary() {
  state.documents = await listDocuments();
  // Prune any selectedIds that no longer exist
  const idSet = new Set(state.documents.map((d) => d.id));
  for (const id of [...state.selectedIds]) {
    if (!idSet.has(id)) state.selectedIds.delete(id);
  }
  // If viewing a series that has no remaining books, return to All Documents
  if (state.activeSeries) {
    const stillHas = state.documents.some((d) => (d.series || "") === state.activeSeries);
    if (!stillHas) {
      state.activeSeries = null;
      if (state.filter === "series") state.filter = "all";
    }
  }
  renderSidebar();
  renderSeriesHeaderBar();
  renderLibraryContent();
  renderSelectionActionBar();
  renderResumeTabsBar();
  updateLibraryToolbarControls();
  const stats = await getStorageStats();
  els.storageCount.textContent = `${stats.count} 件の書類`;
  els.storageSize.textContent = formatBytes(stats.totalBytes);
}

function getAllSeriesList() {
  const map = new Map();
  for (const d of state.documents) {
    const name = (d.series || "").trim();
    if (!name) continue;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(d);
  }
  return [...map.entries()]
    .map(([name, docs]) => ({
      name,
      docs: [...docs].sort((a, b) => nameCollator.compare(a.name || "", b.name || "")),
      count: docs.length,
      lastOpenedAt: Math.max(...docs.map((d) => d.lastOpenedAt || 0)),
      updatedAt: Math.max(...docs.map((d) => d.updatedAt || 0)),
    }))
    .sort((a, b) => nameCollator.compare(a.name, b.name));
}

function getFilteredDocuments() {
  let docs = [...state.documents];
  if (state.activeSeries) {
    docs = docs.filter((d) => (d.series || "").trim() === state.activeSeries);
  } else if (state.filter === "recent") {
    docs = docs
      .filter((d) => d.lastOpenedAt)
      .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))
      .slice(0, 20);
  } else if (state.filter === "favorites") {
    docs = docs.filter((d) => d.favorite);
  } else if (state.filter === "encrypted") {
    docs = docs.filter((d) => d.encrypted);
  }

  const q = state.searchQuery.trim().toLowerCase();
  if (q) {
    docs = docs.filter(
      (d) =>
        (d.name || "").toLowerCase().includes(q) ||
        (d.series || "").toLowerCase().includes(q)
    );
  }

  if (state.sortBy === "name") {
    docs.sort((a, b) => nameCollator.compare(a.name || "", b.name || ""));
  } else if (state.sortBy === "updated") {
    docs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } else if (state.activeSeries) {
    // In a series, default to natural volume order unless user explicitly picked another sort
    docs.sort((a, b) => {
      const ao = a.lastOpenedAt || 0;
      const bo = b.lastOpenedAt || 0;
      if (ao !== bo) return bo - ao;
      return nameCollator.compare(a.name || "", b.name || "");
    });
  } else {
    docs.sort(
      (a, b) => (b.lastOpenedAt || b.updatedAt || 0) - (a.lastOpenedAt || a.updatedAt || 0)
    );
  }
  return docs;
}

function updateLibraryToolbarControls() {
  const showGroupToggle = !state.activeSeries && state.filter === "all";
  els.btnGroupSeries.classList.toggle("hidden", !showGroupToggle);
  els.btnGroupSeries.classList.toggle("active", state.groupBySeries);
  els.btnGroupSeries.innerHTML = `${ICONS.layers}<span>シリーズまとめ</span>`;

  els.btnSelectMode.classList.toggle("active", state.selectionMode);
  els.btnSelectMode.innerHTML = state.selectionMode
    ? `${ICONS.check}<span>完了</span>`
    : `<span>選択</span>`;
}

function setSelectionMode(enabled) {
  state.selectionMode = enabled;
  if (!enabled) state.selectedIds.clear();
  updateLibraryToolbarControls();
  renderLibraryContent();
  renderSelectionActionBar();
}

function toggleDocSelection(docId) {
  if (state.selectedIds.has(docId)) state.selectedIds.delete(docId);
  else state.selectedIds.add(docId);
  renderLibraryContent();
  renderSelectionActionBar();
}

function openSeriesView(seriesName) {
  state.filter = "series";
  state.activeSeries = seriesName;
  state.selectedIds.clear();
  closeMobileSidebar();
  renderSidebar();
  renderSeriesHeaderBar();
  renderLibraryContent();
  renderSelectionActionBar();
  updateLibraryToolbarControls();
}

function exitSeriesView() {
  state.activeSeries = null;
  state.filter = "all";
  state.selectedIds.clear();
  renderSidebar();
  renderSeriesHeaderBar();
  renderLibraryContent();
  renderSelectionActionBar();
  updateLibraryToolbarControls();
}

function renderSeriesHeaderBar() {
  if (!state.activeSeries) {
    els.seriesHeaderBar.classList.add("hidden");
    return;
  }
  const seriesName = state.activeSeries;
  const docs = state.documents.filter((d) => (d.series || "").trim() === seriesName);
  els.seriesHeaderBar.classList.remove("hidden");
  els.seriesHeaderBar.innerHTML = `
    <div class="series-header-left">
      <button type="button" class="icon-btn" id="btn-series-back">${ICONS.chevronLeft}<span>すべての書類</span></button>
      <span style="color:var(--text-tertiary);">/</span>
      <strong style="font-size:15px;">${escapeHtml(seriesName)}</strong>
      <span style="font-size:12.5px;color:var(--text-tertiary);">（全 ${docs.length} 冊）</span>
    </div>
    <div class="series-header-actions">
      <button type="button" class="pill-toggle-btn" id="btn-series-add-more">${ICONS.plus}<span>ここに追加</span></button>
      <button type="button" class="pill-toggle-btn active" id="btn-series-bulk-edit">${ICONS.edit}<span>一括編集</span></button>
      <button type="button" class="pill-toggle-btn" id="btn-series-move-all">${ICONS.move}<span>別シリーズへ移動</span></button>
      <button type="button" class="pill-toggle-btn" id="btn-series-rename">${ICONS.edit}<span>名前変更</span></button>
      <button type="button" class="pill-toggle-btn" id="btn-series-ungroup">${ICONS.layers}<span>シリーズ解除</span></button>
      <button type="button" class="pill-toggle-btn danger" id="btn-series-delete-all">${ICONS.trash}<span>シリーズごと削除</span></button>
    </div>
  `;

  els.seriesHeaderBar.querySelector("#btn-series-back").addEventListener("click", exitSeriesView);
  els.seriesHeaderBar.querySelector("#btn-series-add-more").addEventListener("click", () => {
    pendingImportSeries = seriesName;
    els.fileInput.click();
  });
  els.seriesHeaderBar.querySelector("#btn-series-bulk-edit").addEventListener("click", () => {
    const ordered = [...docs].sort((a, b) => nameCollator.compare(a.name || "", b.name || ""));
    launchBulkEdit(ordered.map((d) => d.id));
  });
  els.seriesHeaderBar.querySelector("#btn-series-move-all").addEventListener("click", () => {
    openSeriesPickerModal(docs.map((d) => d.id), seriesName);
  });
  els.seriesHeaderBar.querySelector("#btn-series-rename").addEventListener("click", () => renameSeries(seriesName));
  els.seriesHeaderBar.querySelector("#btn-series-ungroup").addEventListener("click", () => ungroupSeries(seriesName));
  els.seriesHeaderBar.querySelector("#btn-series-delete-all").addEventListener("click", () => {
    confirmDeleteDocuments(
      docs.map((d) => d.id),
      `シリーズ「${seriesName}」内の全 ${docs.length} 冊を削除しますか？`
    );
  });
}

function renderSelectionActionBar() {
  if (!state.selectionMode) {
    els.selectionActionBar.classList.add("hidden");
    return;
  }
  const visibleDocs = getFilteredDocuments();
  const count = state.selectedIds.size;
  const allSelected = visibleDocs.length > 0 && visibleDocs.every((d) => state.selectedIds.has(d.id));

  els.selectionActionBar.classList.remove("hidden");
  els.selectionActionBar.innerHTML = `
    <div class="selection-action-group">
      <button type="button" class="secondary-btn" id="btn-sel-all" style="height:36px;padding:0 12px;font-size:13.5px;">
        ${allSelected ? "すべて解除" : "すべて選択"}
      </button>
      <span class="selection-count-label">${count} 件選択中</span>
    </div>
    <div class="selection-action-group">
      <button type="button" class="primary-btn" id="btn-sel-bulk-edit" style="height:36px;padding:0 14px;font-size:13.5px;" ${count === 0 ? "disabled" : ""}>
        <span style="width:16px;height:16px;display:inline-flex;">${ICONS.edit}</span>
        <span>一括編集</span>
      </button>
      <button type="button" class="secondary-btn" id="btn-sel-series" style="height:36px;padding:0 14px;font-size:13.5px;" ${count === 0 ? "disabled" : ""}>
        <span style="width:16px;height:16px;display:inline-flex;">${ICONS.move}</span>
        <span>シリーズへ移動</span>
      </button>
      <button type="button" class="primary-btn danger" id="btn-sel-delete" style="height:36px;padding:0 14px;font-size:13.5px;" ${count === 0 ? "disabled" : ""}>
        <span style="width:16px;height:16px;display:inline-flex;">${ICONS.trash}</span>
        <span>削除 (${count})</span>
      </button>
    </div>
  `;

  els.selectionActionBar.querySelector("#btn-sel-all").addEventListener("click", () => {
    if (allSelected) {
      visibleDocs.forEach((d) => state.selectedIds.delete(d.id));
    } else {
      visibleDocs.forEach((d) => state.selectedIds.add(d.id));
    }
    renderLibraryContent();
    renderSelectionActionBar();
  });

  els.selectionActionBar.querySelector("#btn-sel-bulk-edit").addEventListener("click", () => {
    if (!state.selectedIds.size) return;
    launchBulkEdit([...state.selectedIds]);
  });

  els.selectionActionBar.querySelector("#btn-sel-series").addEventListener("click", () => {
    if (!state.selectedIds.size) return;
    openSeriesPickerModal([...state.selectedIds]);
  });

  els.selectionActionBar.querySelector("#btn-sel-delete").addEventListener("click", () => {
    if (!state.selectedIds.size) return;
    confirmDeleteDocuments([...state.selectedIds]);
  });
}

function renderSidebar() {
  const allCount = state.documents.length;
  const recentCount = Math.min(state.documents.filter((d) => d.lastOpenedAt > 0).length, 20);
  const favCount = state.documents.filter((d) => d.favorite).length;
  const encCount = state.documents.filter((d) => d.encrypted).length;

  const items = [
    { key: "all", label: "すべての書類", icon: ICONS.folder, count: allCount },
    { key: "recent", label: "最近読んだ本", icon: ICONS.clock, count: recentCount },
    { key: "favorites", label: "お気に入り", icon: ICONS.star, count: favCount },
    { key: "encrypted", label: "保護されたPDF", icon: ICONS.lock, count: encCount },
  ];

  els.sidebarNav.innerHTML = items
    .map(
      (it) => `
      <button type="button" class="sidebar-item ${!state.activeSeries && state.filter === it.key ? "active" : ""}" data-filter="${it.key}">
        <span class="sidebar-item-left">
          ${it.icon}
          <span>${it.label}</span>
        </span>
        <span class="sidebar-count">${it.count}</span>
      </button>
    `
    )
    .join("");

  if (state.activeSeries) {
    els.libraryHeading.textContent = state.activeSeries;
  } else {
    const activeItem = items.find((i) => i.key === state.filter) || items[0];
    els.libraryHeading.textContent = activeItem.label;
  }

  els.sidebarNav.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeSeries = null;
      state.filter = btn.dataset.filter;
      state.selectedIds.clear();
      closeMobileSidebar();
      renderSidebar();
      renderSeriesHeaderBar();
      renderLibraryContent();
      renderSelectionActionBar();
      updateLibraryToolbarControls();
    });
    if (btn.dataset.filter === "all") {
      attachSeriesDropTarget(btn, "");
    }
  });

  // Render Series list in sidebar
  const seriesList = getAllSeriesList();
  if (!seriesList.length) {
    els.sidebarSeriesNav.innerHTML = `<div style="padding:4px 10px;font-size:12.5px;color:var(--text-tertiary);">まだシリーズがありません</div>`;
  } else {
    els.sidebarSeriesNav.innerHTML = seriesList
      .map(
        (s) => `
        <button type="button" class="sidebar-item ${state.activeSeries === s.name ? "active" : ""}" data-sidebar-series="${escapeHtml(s.name)}">
          <span class="sidebar-item-left" style="overflow:hidden;">
            ${ICONS.layers}
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(s.name)}</span>
          </span>
          <span class="sidebar-count">${s.count}</span>
        </button>
      `
      )
      .join("");

    els.sidebarSeriesNav.querySelectorAll("[data-sidebar-series]").forEach((btn) => {
      const targetSeries = btn.dataset.sidebarSeries;
      btn.addEventListener("click", () => openSeriesView(targetSeries));
      attachSeriesDropTarget(btn, targetSeries);
    });
  }
}

function renderResumeTabsBar() {
  if (!state.tabs.length) {
    els.resumeTabsBar.classList.add("hidden");
    return;
  }
  els.resumeTabsBar.classList.remove("hidden");
  els.resumeTabsBar.innerHTML = `
    <span style="font-size:12px;font-weight:600;color:var(--text-tertiary);white-space:nowrap;">開いているタブ:</span>
    ${state.tabs
      .map(
        (t) => `
      <button type="button" class="resume-tab-chip" data-resume-tab="${t.docId}">
        <span style="display:inline-flex;width:14px;height:14px;">${ICONS.doc}</span>
        <span>${escapeHtml(t.meta.name)}</span>
      </button>
    `
      )
      .join("")}
  `;

  els.resumeTabsBar.querySelectorAll("[data-resume-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      showReaderView();
      switchToTab(btn.dataset.resumeTab);
    });
  });
}

function buildLibraryEntries(docs) {
  // When in "すべての書類" with groupBySeries ON and no search query, collapse series into stack entries
  const shouldGroup =
    state.groupBySeries &&
    !state.activeSeries &&
    state.filter === "all" &&
    !state.searchQuery.trim();

  if (!shouldGroup) {
    return docs.map((d) => ({ type: "doc", doc: d }));
  }

  const seriesBuckets = new Map();
  const standalone = [];

  for (const d of docs) {
    const s = (d.series || "").trim();
    if (s) {
      if (!seriesBuckets.has(s)) seriesBuckets.set(s, []);
      seriesBuckets.get(s).push(d);
    } else {
      standalone.push({ type: "doc", doc: d });
    }
  }

  const seriesEntries = [...seriesBuckets.entries()].map(([name, list]) => {
    const ordered = [...list].sort((a, b) => nameCollator.compare(a.name || "", b.name || ""));
    return {
      type: "series",
      name,
      docs: ordered,
      sortName: name,
      lastOpenedAt: Math.max(...list.map((d) => d.lastOpenedAt || 0)),
      updatedAt: Math.max(...list.map((d) => d.updatedAt || 0)),
      totalSize: list.reduce((acc, d) => acc + (d.size || 0), 0),
    };
  });

  const combined = [...seriesEntries, ...standalone];
  if (state.sortBy === "name") {
    combined.sort((a, b) => {
      const na = a.type === "series" ? a.name : a.doc.name || "";
      const nb = b.type === "series" ? b.name : b.doc.name || "";
      return nameCollator.compare(na, nb);
    });
  } else if (state.sortBy === "updated") {
    combined.sort((a, b) => {
      const ta = a.type === "series" ? a.updatedAt : a.doc.updatedAt || 0;
      const tb = b.type === "series" ? b.updatedAt : b.doc.updatedAt || 0;
      return tb - ta;
    });
  } else {
    combined.sort((a, b) => {
      const ta = a.type === "series" ? a.lastOpenedAt || a.updatedAt || 0 : a.doc.lastOpenedAt || a.doc.updatedAt || 0;
      const tb = b.type === "series" ? b.lastOpenedAt || b.updatedAt || 0 : b.doc.lastOpenedAt || b.doc.updatedAt || 0;
      return tb - ta;
    });
  }
  return combined;
}

function renderLibraryContent() {
  const docs = getFilteredDocuments();

  if (!docs.length) {
    const isEmptyLibrary = state.documents.length === 0;
    els.libraryContent.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${ICONS.doc}</div>
        <h2>${isEmptyLibrary ? "ライブラリにPDFがありません" : "該当する書類がありません"}</h2>
        <p>${
          isEmptyLibrary
            ? "iPadやPCからPDFファイルを追加して読書を始められます。ドラッグ＆ドロップにも対応しています。"
            : "検索条件やフィルターを変更してみてください。"
        }</p>
        ${
          isEmptyLibrary
            ? `
          <div class="empty-actions">
            <button type="button" class="primary-btn" id="empty-import-btn">${ICONS.plus}<span>PDFを追加</span></button>
            <button type="button" class="secondary-btn" id="empty-sample-btn">${ICONS.doc}<span>サンプルPDFで試す</span></button>
          </div>`
            : ""
        }
      </div>
    `;
    const empImp = els.libraryContent.querySelector("#empty-import-btn");
    const empSample = els.libraryContent.querySelector("#empty-sample-btn");
    if (empImp) empImp.addEventListener("click", openImportSheet);
    if (empSample) empSample.addEventListener("click", addSampleDocument);
    return;
  }

  const entries = buildLibraryEntries(docs);

  if (state.viewMode === "list") {
    els.libraryContent.innerHTML = `
      <div class="doc-list">
        ${entries
          .map((entry) => {
            if (entry.type === "series") {
              const allSel = entry.docs.every((d) => state.selectedIds.has(d.id));
              const cover = entry.docs[0]?.thumbnail;
              return `
                <div class="doc-row ${state.selectionMode && allSel ? "selected" : ""}" data-series-open="${escapeHtml(entry.name)}">
                  ${
                    state.selectionMode
                      ? `<span class="select-check">${allSel ? ICONS.check : ""}</span>`
                      : ""
                  }
                  <div class="doc-row-thumb">
                    ${cover ? `<img src="${cover}" alt="" />` : `<span style="width:20px;height:20px;color:var(--accent);">${ICONS.layers}</span>`}
                  </div>
                  <div class="doc-row-main">
                    <div class="doc-row-title">
                      <span style="width:15px;height:15px;color:var(--accent);display:inline-flex;">${ICONS.layers}</span>
                      <span>${escapeHtml(entry.name)}</span>
                    </div>
                    <div class="doc-row-sub">シリーズ ・ 全 ${entry.docs.length} 冊 ・ ${formatBytes(entry.totalSize)}</div>
                  </div>
                  ${
                    !state.selectionMode
                      ? `<button type="button" class="doc-more-btn" data-series-menu="${escapeHtml(entry.name)}" aria-label="シリーズメニュー">${ICONS.more}</button>`
                      : ""
                  }
                </div>
              `;
            }

            const d = entry.doc;
            const selected = state.selectedIds.has(d.id);
            const prog = d.numPages ? `${d.lastPage || 1} / ${d.numPages} ページ` : "ページ数未取得";
            const seriesTag = !state.activeSeries && d.series ? `[${d.series}] ・ ` : "";
            return `
              <div class="doc-row ${state.selectionMode && selected ? "selected" : ""}" data-doc-id="${d.id}">
                ${
                  state.selectionMode
                    ? `<span class="select-check">${selected ? ICONS.check : ""}</span>`
                    : ""
                }
                <div class="doc-row-thumb">
                  ${d.thumbnail ? `<img src="${d.thumbnail}" alt="" />` : `<span style="width:20px;height:20px;color:var(--text-tertiary);">${d.encrypted ? ICONS.lock : ICONS.doc}</span>`}
                </div>
                <div class="doc-row-main">
                  <div class="doc-row-title">
                    ${d.encrypted ? `<span style="width:14px;height:14px;color:var(--warning);display:inline-flex;">${ICONS.lock}</span>` : ""}
                    <span>${escapeHtml(d.name)}</span>
                    ${d.favorite ? `<span style="width:14px;height:14px;color:var(--warning);display:inline-flex;">${ICONS.starFilled}</span>` : ""}
                  </div>
                  <div class="doc-row-sub">${escapeHtml(seriesTag)}${prog} ・ ${formatBytes(d.size)} ・ ${formatDate(d.updatedAt)}</div>
                </div>
                ${
                  !state.selectionMode
                    ? `<button type="button" class="doc-more-btn" data-doc-menu="${d.id}" aria-label="操作メニュー">${ICONS.more}</button>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  } else {
    els.libraryContent.innerHTML = `
      <div class="doc-grid">
        ${entries
          .map((entry) => {
            if (entry.type === "series") {
              const allSel = entry.docs.every((d) => state.selectedIds.has(d.id));
              const firstVol = entry.docs[0];
              const coverThumb = firstVol?.thumbnail || entry.docs.find((d) => d.thumbnail)?.thumbnail || null;
              return `
                <article class="doc-card ${state.selectionMode && allSel ? "selected" : ""}" data-series-open="${escapeHtml(entry.name)}">
                  <div class="series-stack-wrap">
                    <div class="series-cover-single">
                      ${
                        coverThumb
                          ? `<img src="${coverThumb}" alt="${escapeHtml(entry.name)}" />`
                          : `<div class="doc-thumb-placeholder">
                               ${ICONS.layers}
                               <span>シリーズ</span>
                             </div>`
                      }
                    </div>
                    <span class="series-count-badge">全 ${entry.docs.length} 冊</span>
                    ${
                      state.selectionMode
                        ? `<span class="select-check">${allSel ? ICONS.check : ""}</span>`
                        : ""
                    }
                  </div>
                  <div class="doc-meta">
                    <div class="doc-info">
                      <div class="doc-name">${escapeHtml(entry.name)}</div>
                      <div class="doc-sub">シリーズ ・ ${formatBytes(entry.totalSize)}</div>
                    </div>
                    ${
                      !state.selectionMode
                        ? `<button type="button" class="doc-more-btn" data-series-menu="${escapeHtml(entry.name)}" aria-label="シリーズメニュー">${ICONS.more}</button>`
                        : ""
                    }
                  </div>
                </article>
              `;
            }

            const d = entry.doc;
            const selected = state.selectedIds.has(d.id);
            const pct = d.numPages ? Math.round(((d.lastPage || 1) / d.numPages) * 100) : 0;
            const pageLabel = d.numPages ? `${d.lastPage || 1} / ${d.numPages} P` : formatBytes(d.size);
            return `
              <article class="doc-card ${state.selectionMode && selected ? "selected" : ""}" data-doc-id="${d.id}">
                <div class="doc-thumb-wrap">
                  ${
                    d.thumbnail
                      ? `<img src="${d.thumbnail}" alt="${escapeHtml(d.name)}" />`
                      : `<div class="doc-thumb-placeholder">
                           ${d.encrypted ? ICONS.lock : ICONS.doc}
                           <span>${d.encrypted ? "パスワード保護" : "PDF"}</span>
                         </div>`
                  }
                  <div class="doc-badges">
                    ${d.encrypted ? `<span class="badge-pill badge-lock">保護あり</span>` : `<span></span>`}
                    ${!state.selectionMode && d.favorite ? `<span class="badge-pill badge-fav">★</span>` : `<span></span>`}
                  </div>
                  ${
                    state.selectionMode
                      ? `<span class="select-check">${selected ? ICONS.check : ""}</span>`
                      : ""
                  }
                  ${
                    d.numPages > 1
                      ? `<div class="doc-progress-track"><div class="doc-progress-fill" style="width:${pct}%"></div></div>`
                      : ""
                  }
                </div>
                <div class="doc-meta">
                  <div class="doc-info">
                    <div class="doc-name">${escapeHtml(d.name)}</div>
                    <div class="doc-sub">${!state.activeSeries && d.series ? `${escapeHtml(d.series)} ・ ` : ""}${pageLabel}</div>
                  </div>
                  ${
                    !state.selectionMode
                      ? `<button type="button" class="doc-more-btn" data-doc-menu="${d.id}" aria-label="操作メニュー">${ICONS.more}</button>`
                      : ""
                  }
                </div>
              </article>
            `;
          })
          .join("")}
      </div>
    `;
  }

  // Bind document card / row clicks & drag-to-series
  els.libraryContent.querySelectorAll("[data-doc-id]").forEach((card) => {
    const docId = card.dataset.docId;
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-doc-menu]")) return;
      if (state.selectionMode) {
        toggleDocSelection(docId);
      } else {
        openDocumentInReader(docId);
      }
    });

    if (!state.selectionMode) {
      card.setAttribute("draggable", "true");
      card.addEventListener("dragstart", (e) => {
        draggedDocId = docId;
        e.dataTransfer.effectAllowed = "move";
        try {
          e.dataTransfer.setData("text/x-pdfviewer-doc", docId);
        } catch {
          // ignore
        }
      });
      card.addEventListener("dragend", () => {
        draggedDocId = null;
        document.querySelectorAll(".drop-target-active").forEach((el) => {
          el.classList.remove("drop-target-active");
        });
      });
    }
  });

  // Bind series card / row clicks & accept dragged PDF drops
  els.libraryContent.querySelectorAll("[data-series-open]").forEach((card) => {
    const seriesName = card.dataset.seriesOpen;
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-series-menu]")) return;
      if (state.selectionMode) {
        const groupDocs = state.documents.filter((d) => (d.series || "").trim() === seriesName);
        const allSelected = groupDocs.every((d) => state.selectedIds.has(d.id));
        groupDocs.forEach((d) => {
          if (allSelected) state.selectedIds.delete(d.id);
          else state.selectedIds.add(d.id);
        });
        renderLibraryContent();
        renderSelectionActionBar();
      } else {
        openSeriesView(seriesName);
      }
    });
    attachSeriesDropTarget(card, seriesName);
  });

  els.libraryContent.querySelectorAll("[data-doc-menu]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openDocActionSheet(btn.dataset.docMenu);
    });
  });

  els.libraryContent.querySelectorAll("[data-series-menu]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openSeriesActionSheet(btn.dataset.seriesMenu);
    });
  });
}

/* ==========================================================================
   SERIES & DELETE MODALS
   ========================================================================== */
async function moveDocumentsToSeries(docIds, seriesValue) {
  const clean = (seriesValue || "").trim();
  for (const id of docIds) {
    await updateDocumentMeta(id, { series: clean });
    const openTab = state.tabs.find((t) => t.docId === id);
    if (openTab) openTab.meta.series = clean;
  }
  if (state.selectionMode) setSelectionMode(false);
  await refreshLibrary();
  showToast(
    clean
      ? `${docIds.length} 冊をシリーズ「${clean}」へ移動しました`
      : `${docIds.length} 冊をシリーズから外しました`
  );
}

function attachSeriesDropTarget(el, targetSeries) {
  el.addEventListener("dragover", (e) => {
    if (!draggedDocId) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    el.classList.add("drop-target-active");
  });
  el.addEventListener("dragleave", () => {
    el.classList.remove("drop-target-active");
  });
  el.addEventListener("drop", async (e) => {
    if (!draggedDocId) return;
    e.preventDefault();
    e.stopPropagation();
    el.classList.remove("drop-target-active");
    const docId = draggedDocId;
    draggedDocId = null;
    await moveDocumentsToSeries([docId], targetSeries);
  });
}

function openSeriesPickerModal(docIds, initialSeries = "") {
  const existingSeries = getAllSeriesList();
  let selectedName = initialSeries;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:var(--accent);display:inline-flex;width:20px;height:20px;">${ICONS.layers}</span>
          <h2>シリーズを設定（${docIds.length} 件）</h2>
        </div>
        <button class="icon-btn subtle" id="sp-close">${ICONS.close}</button>
      </div>
      <div class="modal-body">
        <div class="ios-group">
          <div class="ios-group-title">シリーズ名を入力</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <input id="sp-input" class="ios-input" type="text" placeholder="例：ワンピース、英語テキストなど" value="${escapeHtml(selectedName)}" autocomplete="off" />
              <span class="ios-row-desc">同じシリーズ名を設定すると、ライブラリで1つのシリーズにまとまります。</span>
            </div>
          </div>
        </div>

        ${
          existingSeries.length
            ? `
          <div class="ios-group">
            <div class="ios-group-title">既存のシリーズから選ぶ</div>
            <div class="series-chip-list" id="sp-chips">
              ${existingSeries
                .map(
                  (s) => `
                <button type="button" class="series-chip ${selectedName === s.name ? "active" : ""}" data-chip="${escapeHtml(s.name)}">
                  <span>${escapeHtml(s.name)}</span>
                  <span style="font-size:11.5px;color:var(--text-tertiary);">(${s.count})</span>
                </button>
              `
                )
                .join("")}
            </div>
          </div>`
            : ""
        }
      </div>
      <div class="modal-footer" style="justify-content:space-between;">
        <button type="button" class="secondary-btn" id="sp-clear" style="color:var(--danger);">シリーズから外す</button>
        <div style="display:flex;gap:8px;">
          <button type="button" class="secondary-btn" id="sp-cancel">キャンセル</button>
          <button type="button" class="primary-btn" id="sp-save">保存</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const input = backdrop.querySelector("#sp-input");
  setTimeout(() => input.focus(), 40);

  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#sp-close").addEventListener("click", close);
  backdrop.querySelector("#sp-cancel").addEventListener("click", close);

  backdrop.querySelectorAll("[data-chip]").forEach((chip) => {
    chip.addEventListener("click", () => {
      input.value = chip.dataset.chip;
      backdrop.querySelectorAll("[data-chip]").forEach((c) => {
        c.classList.toggle("active", c.dataset.chip === input.value);
      });
    });
  });

  const applySeries = async (seriesValue) => {
    close();
    await moveDocumentsToSeries(docIds, seriesValue);
  };

  backdrop.querySelector("#sp-clear").addEventListener("click", () => applySeries(""));
  backdrop.querySelector("#sp-save").addEventListener("click", () => applySeries(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") applySeries(input.value);
    if (e.key === "Escape") close();
  });
}

async function renameSeries(oldName) {
  const next = await openPromptModal({
    title: "シリーズ名を変更",
    message: "新しいシリーズ名を入力してください。",
    defaultValue: oldName,
    placeholder: "シリーズ名",
    okLabel: "変更",
  });
  if (!next || !next.trim() || next.trim() === oldName) return;
  const newName = next.trim();
  const docs = state.documents.filter((d) => (d.series || "").trim() === oldName);
  for (const d of docs) {
    await updateDocumentMeta(d.id, { series: newName });
    const openTab = state.tabs.find((t) => t.docId === d.id);
    if (openTab) openTab.meta.series = newName;
  }
  if (state.activeSeries === oldName) state.activeSeries = newName;
  await refreshLibrary();
  showToast(`シリーズ名を「${newName}」に変更しました`);
}

async function ungroupSeries(seriesName) {
  const docs = state.documents.filter((d) => (d.series || "").trim() === seriesName);
  if (!docs.length) return;
  const confirmed = await openConfirmModal({
    title: "シリーズを解除",
    message: `シリーズ「${seriesName}」を解除しますか？\n中のPDF ${docs.length} 冊は削除されずライブラリに残ります。`,
    okLabel: "解除する",
  });
  if (!confirmed) return;
  for (const d of docs) {
    await updateDocumentMeta(d.id, { series: "" });
    const openTab = state.tabs.find((t) => t.docId === d.id);
    if (openTab) openTab.meta.series = "";
  }
  if (state.activeSeries === seriesName) {
    state.activeSeries = null;
    state.filter = "all";
  }
  await refreshLibrary();
  showToast(`シリーズ「${seriesName}」を解除しました`);
}

function confirmDeleteDocuments(docIds, customTitle = null) {
  const targets = docIds
    .map((id) => state.documents.find((d) => d.id === id))
    .filter(Boolean);
  if (!targets.length) return;

  const title =
    customTitle ||
    (targets.length === 1
      ? `「${targets[0].name}」を削除しますか？`
      : `選択した ${targets.length} 件のPDFを削除しますか？`);

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:var(--danger);display:inline-flex;width:20px;height:20px;">${ICONS.trash}</span>
          <h2>PDFの削除</h2>
        </div>
        <button class="icon-btn subtle" id="del-close">${ICONS.close}</button>
      </div>
      <div class="modal-body">
        <div style="font-size:15px;font-weight:600;">${escapeHtml(title)}</div>
        <div class="status-banner danger" style="font-size:13px;">
          <span>ライブラリから完全に削除され、元に戻せません（iPadの「ファイル」アプリ内の元ファイルは消えません）。</span>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="secondary-btn" id="del-cancel">キャンセル</button>
        <button type="button" class="primary-btn danger" id="del-confirm">削除する</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#del-close").addEventListener("click", close);
  backdrop.querySelector("#del-cancel").addEventListener("click", close);

  backdrop.querySelector("#del-confirm").addEventListener("click", async () => {
    close();
    for (const doc of targets) {
      await closeTab(doc.id, false);
      await deleteDocument(doc.id);
      state.selectedIds.delete(doc.id);
    }
    if (state.selectionMode && state.selectedIds.size === 0) {
      state.selectionMode = false;
    }
    await refreshLibrary();
    showToast(
      targets.length === 1
        ? `「${targets[0].name}」を削除しました`
        : `${targets.length} 件のPDFを削除しました`
    );
  });
}

function openSeriesActionSheet(seriesName) {
  const docs = state.documents.filter((d) => (d.series || "").trim() === seriesName);
  if (!docs.length) return;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h2 style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(seriesName)}（全 ${docs.length} 冊）</h2>
        <button class="icon-btn subtle" id="sact-close">${ICONS.close}</button>
      </div>
      <div class="modal-body" style="padding:12px;">
        <div class="ios-group-card">
          <div class="action-menu-list">
            <button class="action-menu-item" data-sact="open"><span style="width:19px;height:19px;color:var(--accent);">${ICONS.layers}</span><span>シリーズを開く</span></button>
            <button class="action-menu-item" data-sact="move"><span style="width:19px;height:19px;color:var(--accent);">${ICONS.move}</span><span>別のシリーズへ移動・統合</span></button>
            <button class="action-menu-item" data-sact="rename"><span style="width:19px;height:19px;color:var(--text-secondary);">${ICONS.edit}</span><span>シリーズ名を変更</span></button>
            <button class="action-menu-item" data-sact="ungroup"><span style="width:19px;height:19px;color:var(--text-secondary);">${ICONS.folder}</span><span>シリーズを解除（PDFは残す）</span></button>
            <button class="action-menu-item danger" data-sact="delete"><span style="width:19px;height:19px;">${ICONS.trash}</span><span>シリーズ内の全 ${docs.length} 冊を削除</span></button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#sact-close").addEventListener("click", close);

  backdrop.querySelectorAll("[data-sact]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const act = btn.dataset.sact;
      close();
      if (act === "open") openSeriesView(seriesName);
      else if (act === "move") openSeriesPickerModal(docs.map((d) => d.id), seriesName);
      else if (act === "rename") renameSeries(seriesName);
      else if (act === "ungroup") ungroupSeries(seriesName);
      else if (act === "delete") {
        confirmDeleteDocuments(
          docs.map((d) => d.id),
          `シリーズ「${seriesName}」内の全 ${docs.length} 冊を削除しますか？`
        );
      }
    });
  });
}

function openDocActionSheet(docId) {
  const doc = state.documents.find((d) => d.id === docId);
  if (!doc) return;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-sheet compact" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h2 style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(doc.name)}</h2>
        <button class="icon-btn subtle" id="act-close">${ICONS.close}</button>
      </div>
      <div class="modal-body" style="padding:12px;">
        <div class="ios-group-card">
          <div class="action-menu-list">
            <button class="action-menu-item" data-act="open"><span style="width:19px;height:19px;color:var(--accent);">${ICONS.doc}</span><span>リーダーで開く</span></button>
            <button class="action-menu-item" data-act="series"><span style="width:19px;height:19px;color:var(--accent);">${ICONS.move}</span><span>${doc.series ? `別シリーズへ移動（現在: ${escapeHtml(doc.series)}）` : "シリーズへ移動"}</span></button>
            <button class="action-menu-item" data-act="security"><span style="width:19px;height:19px;color:var(--accent);">${ICONS.shieldLock}</span><span>セキュリティ設定を変更</span></button>
            <button class="action-menu-item" data-act="favorite"><span style="width:19px;height:19px;color:var(--warning);">${doc.favorite ? ICONS.starFilled : ICONS.star}</span><span>${doc.favorite ? "お気に入りを解除" : "お気に入りに追加"}</span></button>
            <button class="action-menu-item" data-act="rename"><span style="width:19px;height:19px;color:var(--text-secondary);">${ICONS.edit}</span><span>名前を変更</span></button>
            <button class="action-menu-item" data-act="export"><span style="width:19px;height:19px;color:var(--text-secondary);">${ICONS.share}</span><span>ファイルとして書き出し</span></button>
            <button class="action-menu-item danger" data-act="delete"><span style="width:19px;height:19px;">${ICONS.trash}</span><span>ライブラリから削除</span></button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#act-close").addEventListener("click", close);

  backdrop.querySelectorAll("[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.act;
      close();

      if (act === "open") {
        openDocumentInReader(docId);
      } else if (act === "series") {
        openSeriesPickerModal([docId], doc.series || "");
      } else if (act === "security") {
        const bytes = await getDocumentBytes(docId);
        if (!bytes) return showToast("ファイルが見つかりません", "error");
        const existingTab = state.tabs.find((t) => t.docId === docId);
        openSecurityFlow(doc, bytes, existingTab?.password || "");
      } else if (act === "favorite") {
        await updateDocumentMeta(docId, { favorite: !doc.favorite });
        await refreshLibrary();
        showToast(doc.favorite ? "お気に入りを解除しました" : "お気に入りに追加しました");
      } else if (act === "rename") {
        const nextName = await openPromptModal({
          title: "ファイル名を変更",
          message: "新しいファイル名を入力してください。",
          defaultValue: doc.name,
          placeholder: "ファイル名.pdf",
          okLabel: "変更",
        });
        if (nextName && nextName.trim()) {
          const finalName = nextName.trim().toLowerCase().endsWith(".pdf")
            ? nextName.trim()
            : `${nextName.trim()}.pdf`;
          await updateDocumentMeta(docId, { name: finalName });
          const openTab = state.tabs.find((t) => t.docId === docId);
          if (openTab) openTab.meta.name = finalName;
          await refreshLibrary();
          renderTabBar();
          showToast("名前を変更しました");
        }
      } else if (act === "export") {
        const bytes = await getDocumentBytes(docId);
        if (bytes) exportPdfFile(bytes, doc.name);
      } else if (act === "delete") {
        confirmDeleteDocuments([docId]);
      }
    });
  });
}

/* ==========================================================================
   READER VIEW & MULTI-TAB MANAGEMENT
   ========================================================================== */
async function flushPendingPageSave(docId = null) {
  const keys = docId ? (pendingPageSaves.has(docId) ? [docId] : []) : [...pendingPageSaves.keys()];
  const tasks = [];
  for (const id of keys) {
    const entry = pendingPageSaves.get(id);
    if (!entry) continue;
    clearTimeout(entry.timer);
    pendingPageSaves.delete(id);
    tasks.push(
      updateDocumentMeta(
        id,
        { lastPage: entry.page, numPages: entry.numPages },
        { touchUpdatedAt: false }
      ).catch(() => {})
    );
  }
  if (tasks.length) await Promise.all(tasks);
}

function schedulePageSave(docId, page, numPages) {
  const prev = pendingPageSaves.get(docId);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    pendingPageSaves.delete(docId);
    updateDocumentMeta(docId, { lastPage: page, numPages }, { touchUpdatedAt: false }).catch(
      () => {}
    );
  }, 300);
  pendingPageSaves.set(docId, { page, numPages, timer });
}

async function showLibraryView() {
  if (state.fullscreenMode) exitFullscreen({ rerender: false });
  await flushPendingPageSave();
  state.view = "library";
  closePopovers();
  closeInspector();
  els.readerView.classList.add("hidden");
  els.libraryView.classList.remove("hidden");
  syncTopEdgeColor();
  refreshLibrary();
}

function launchBulkEdit(docIds) {
  const orderedDocs = docIds
    .map((id) => state.documents.find((d) => d.id === id))
    .filter(Boolean)
    .sort((a, b) => nameCollator.compare(a.name || "", b.name || ""));
  if (!orderedDocs.length) return;

  openBulkEditModal({
    docs: orderedDocs,
    existingSeries: getAllSeriesList(),
    onApplyMetadata: async (updates) => {
      for (const { id, patch } of updates) {
        const updated = await updateDocumentMeta(id, patch);
        const openTab = state.tabs.find((t) => t.docId === id);
        if (openTab && updated) openTab.meta = updated;
      }
      renderTabBar();
    },
    getBytesForDoc: (id) => getDocumentBytes(id),
    onApplySecurityOne: async (doc, newBytes, encrypted, newOpenPassword) => {
      let thumbnail = doc.thumbnail;
      try {
        const preview = await renderFirstPageThumbnail(newBytes, newOpenPassword);
        if (preview.thumbnail) thumbnail = preview.thumbnail;
      } catch {
        // keep previous thumbnail if any
      }
      const updatedMeta = await replaceDocumentBytes(doc.id, newBytes, {
        encrypted,
        thumbnail,
      });
      const openTab = state.tabs.find((t) => t.docId === doc.id);
      if (openTab) {
        try {
          await openTab.pdfDoc?.destroy();
        } catch {
          // ignore
        }
        openTab.password = newOpenPassword;
        openTab.meta = updatedMeta;
        openTab.pdfDoc = await openPdfDocument(newBytes, newOpenPassword);
        openTab.outline = null;
      }
    },
    onComplete: async (message, type = "info") => {
      if (state.selectionMode) setSelectionMode(false);
      await refreshLibrary();
      if (message) showToast(message, type);
    },
  });
}

async function enterFullscreen() {
  if (state.fullscreenMode) return;
  closePopovers();
  closeInspector();

  state.fullscreenMode = true;
  state.chromeHidden = true;
  els.readerShell.classList.add("fullscreen-mode", "chrome-hidden");
  els.btnReaderFullscreen.classList.add("fs-exit-active");
  els.btnReaderFullscreen.innerHTML = `${ICONS.compress}<span>全画面終了</span>`;
  syncTopEdgeColor();

  if (getActiveTab()) {
    requestAnimationFrame(() => readerController.render());
  }
}

async function exitFullscreen({ rerender = true } = {}) {
  if (!state.fullscreenMode) return;

  state.fullscreenMode = false;
  state.chromeHidden = false;
  els.readerShell.classList.remove("fullscreen-mode", "chrome-hidden");
  els.btnReaderFullscreen.classList.remove("fs-exit-active");
  els.btnReaderFullscreen.innerHTML = ICONS.expand;
  syncTopEdgeColor();

  if (rerender && getActiveTab()) {
    requestAnimationFrame(() => readerController.render());
  }
}

function toggleFullscreen() {
  if (state.fullscreenMode) exitFullscreen();
  else enterFullscreen();
}

function showReaderView() {
  state.view = "reader";
  els.libraryView.classList.add("hidden");
  els.readerView.classList.remove("hidden");
  syncTopEdgeColor();
}

async function openDocumentInReader(docId, initialPassword = "") {
  if (openingDocIds.has(docId)) return;
  const existing = state.tabs.find((t) => t.docId === docId);
  if (existing) {
    showReaderView();
    await switchToTab(docId);
    return;
  }

  openingDocIds.add(docId);
  try {
    const meta = await getDocumentMeta(docId);
    const bytes = await getDocumentBytes(docId);
    if (!meta || !bytes) {
      showToast("PDFデータの読み込みに失敗しました", "error");
      return;
    }

    let password = initialPassword || "";
    let pdfDoc = null;
    let errorHint = "";

    while (!pdfDoc) {
      try {
        pdfDoc = await openPdfDocument(bytes, password);
      } catch (err) {
        if (err?.name === "PasswordException") {
          const entered = await promptPasswordModal(meta.name, errorHint);
          if (entered === null) return; // cancelled
          password = entered;
          errorHint = "パスワードが正しくありません。もう一度お試しください。";
        } else {
          console.error(err);
          showToast("このPDFを開けませんでした（破損している可能性があります）", "error");
          return;
        }
      }
    }

    // Update metadata (page count, lastOpenedAt, thumbnail if missing) without bumping updatedAt
    const patch = { numPages: pdfDoc.numPages, lastOpenedAt: Date.now() };
    if (password) patch.encrypted = true;
    if (!meta.thumbnail) {
      try {
        const thumb = await renderFirstPageThumbnail(bytes, password);
        if (thumb.thumbnail) patch.thumbnail = thumb.thumbnail;
      } catch {
        // ignore
      }
    }
    const updatedMeta =
      (await updateDocumentMeta(docId, patch, { touchUpdatedAt: false })) || { ...meta, ...patch };

    const tab = {
      docId,
      meta: updatedMeta,
      pdfDoc,
      password,
      page: Math.max(1, Math.min(updatedMeta.lastPage || 1, pdfDoc.numPages)),
      zoom: 1.0,
      outline: null,
    };
    state.tabs.push(tab);
    showReaderView();
    await switchToTab(docId);
  } finally {
    openingDocIds.delete(docId);
  }
}

async function switchToTab(docId) {
  if (state.activeTabId && state.activeTabId !== docId) {
    await flushPendingPageSave(state.activeTabId);
  }
  const tab = state.tabs.find((t) => t.docId === docId);
  if (!tab) return;

  state.activeTabId = docId;
  docSearchToken++;
  state.docSearchQuery = "";
  state.docSearchResults = [];
  closePopovers();
  closeInspector();

  els.readerDocTitle.textContent = tab.meta.name;
  els.readerLockChip.classList.toggle("hidden", !tab.meta.encrypted);
  els.readerLockChip.innerHTML = `${ICONS.lock.replace('viewBox="0 0 24 24"', 'viewBox="0 0 24 24" width="12" height="12"')}<span>保護中</span>`;

  renderTabBar();
  applyReadingAppearance();

  await readerController.setDocument(tab.pdfDoc, tab.page, {
    layout: state.prefs.layout,
    direction: state.prefs.direction,
    coverSeparate: state.prefs.coverSeparate,
    fitMode: state.prefs.fitMode,
    zoom: tab.zoom,
  });

  updateReaderControlsUI();
}

async function closeTab(docId, navigateIfEmpty = true) {
  await flushPendingPageSave(docId);
  const idx = state.tabs.findIndex((t) => t.docId === docId);
  if (idx === -1) return;
  const [removed] = state.tabs.splice(idx, 1);
  try {
    await removed.pdfDoc?.destroy();
  } catch {
    // ignore
  }

  if (state.activeTabId === docId) {
    if (state.tabs.length) {
      const nextTab = state.tabs[Math.max(0, idx - 1)];
      await switchToTab(nextTab.docId);
    } else {
      state.activeTabId = null;
      await readerController.setDocument(null, 1);
      if (navigateIfEmpty) showLibraryView();
    }
  } else {
    renderTabBar();
  }
}

function renderTabBar() {
  const showTabs = state.tabs.length >= 2;
  els.readerTabbar.classList.toggle("hidden", !showTabs);
  els.readerShell.classList.toggle("has-tabs", showTabs);
  if (!showTabs) return;

  els.readerTabbar.innerHTML = state.tabs
    .map(
      (t) => `
      <div class="reader-tab ${t.docId === state.activeTabId ? "active" : ""}" data-tab-id="${t.docId}" role="tab">
        <span class="reader-tab-label">${escapeHtml(t.meta.name)}</span>
        <button type="button" class="reader-tab-close" data-tab-close="${t.docId}" aria-label="タブを閉じる">${ICONS.close}</button>
      </div>
    `
    )
    .join("");

  els.readerTabbar.querySelectorAll("[data-tab-id]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-tab-close]")) return;
      switchToTab(el.dataset.tabId);
    });
  });

  els.readerTabbar.querySelectorAll("[data-tab-close]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTab(btn.dataset.tabClose, true);
    });
  });
}

function updateReaderControlsUI() {
  const tab = getActiveTab();
  if (!tab) return;

  const numPages = tab.pdfDoc.numPages;
  const page = readerController.currentPage;
  tab.page = page;

  els.scrubberRange.min = "1";
  els.scrubberRange.max = String(numPages);
  els.scrubberRange.value = String(page);
  els.scrubberPagePill.textContent = `${page} / ${numPages}`;

  const bookmarks = tab.meta.bookmarks || [];
  const isBookmarked = bookmarks.some((b) => b.page === page);
  els.btnReaderBookmark.innerHTML = isBookmarked ? ICONS.bookmarkFilled : ICONS.bookmark;
  els.btnReaderBookmark.classList.toggle("active", isBookmarked);

  const isContinuous = state.prefs.layout === "continuous";
  els.btnNavLeft.classList.toggle("hidden", isContinuous);
  els.btnNavRight.classList.toggle("hidden", isContinuous);
}

/* ==========================================================================
   SECURITY FLOW (Works from both Reader and Library)
   ========================================================================== */
function openSecurityFlow(docMeta, bytes, sessionPassword = "") {
  openSecurityModal({
    docMeta,
    bytes,
    sessionPassword,
    onApply: async ({ bytes: newBytes, encrypted, newOpenPassword, mode }) => {
      if (mode === "export") {
        const suffix = encrypted ? "_protected.pdf" : "_unlocked.pdf";
        const outName = docMeta.name.replace(/\.pdf$/i, "") + suffix;
        await exportPdfFile(newBytes, outName);
        showToast("セキュリティ変更済みPDFを書き出しました");
        return;
      }

      if (mode === "copy") {
        const suffix = encrypted ? " (保護済み).pdf" : " (解除済み).pdf";
        const copyName = docMeta.name.replace(/\.pdf$/i, "") + suffix;
        const created = await addPdfBytesToLibrary(copyName, newBytes, {
          _sessionPassword: newOpenPassword,
          encrypted,
          series: docMeta.series || "",
        });
        await refreshLibrary();
        showToast(`別名コピー「${created.name}」を保存しました`);
        if (state.view === "reader") {
          await openDocumentInReader(created.id, newOpenPassword);
        }
        return;
      }

      // Overwrite existing document in IndexedDB
      let thumbnail = docMeta.thumbnail;
      try {
        const preview = await renderFirstPageThumbnail(newBytes, newOpenPassword);
        if (preview.thumbnail) thumbnail = preview.thumbnail;
      } catch {
        // keep previous thumbnail if any
      }

      const updatedMeta = await replaceDocumentBytes(docMeta.id, newBytes, {
        encrypted,
        thumbnail,
      });

      // If this document is currently open in a tab, reload it seamlessly at the same page!
      const openTab = state.tabs.find((t) => t.docId === docMeta.id);
      if (openTab) {
        const keepPage = openTab.page;
        try {
          await openTab.pdfDoc?.destroy();
        } catch {
          // ignore
        }
        openTab.password = newOpenPassword;
        openTab.meta = updatedMeta;
        openTab.pdfDoc = await openPdfDocument(newBytes, newOpenPassword);
        openTab.outline = null;

        if (state.activeTabId === docMeta.id) {
          await switchToTab(docMeta.id);
          await readerController.goToPage(keepPage);
        }
      }

      await refreshLibrary();
      showToast(
        encrypted
          ? "PDFのセキュリティ設定を更新しました"
          : "PDFのセキュリティ保護を解除しました"
      );
    },
  });
}

/* ==========================================================================
   INSPECTOR DRAWER (Thumbnails / Outline / Bookmarks)
   ========================================================================== */
function openInspector() {
  closePopovers();
  state.inspectorOpen = true;
  els.inspectorBackdrop.classList.remove("hidden");
  els.inspectorDrawer.classList.add("open");
  els.btnToggleInspector.classList.add("active");
  renderInspectorBody();
}

function closeInspector() {
  state.inspectorOpen = false;
  els.inspectorBackdrop.classList.add("hidden");
  els.inspectorDrawer.classList.remove("open");
  els.btnToggleInspector.classList.remove("active");
  readerController?.cancelAllThumbRenders();
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }
}

async function renderInspectorBody() {
  const tab = getActiveTab();
  if (!tab) return;

  readerController?.cancelAllThumbRenders();
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }

  document.querySelectorAll("[data-inspector-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.inspectorTab === state.inspectorTab);
  });

  if (state.inspectorTab === "thumbnails") {
    els.inspectorTitle.textContent = `サムネイル (${tab.pdfDoc.numPages}P)`;
    const grid = document.createElement("div");
    grid.className = "thumb-grid";

    for (let p = 1; p <= tab.pdfDoc.numPages; p++) {
      const item = document.createElement("div");
      item.className = `thumb-item ${p === readerController.currentPage ? "active" : ""}`;
      item.dataset.thumbPage = String(p);
      item.innerHTML = `
        <div class="thumb-box"><canvas></canvas></div>
        <span class="thumb-num">${p}</span>
      `;
      item.addEventListener("click", () => {
        readerController.goToPage(p);
        closeInspector();
      });
      grid.appendChild(item);
    }

    els.inspectorBody.innerHTML = "";
    els.inspectorBody.appendChild(grid);

    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target;
          const pageNum = Number(el.dataset.thumbPage);
          const canvas = el.querySelector("canvas");
          if (entry.isIntersecting) {
            if (el.dataset.rendered === "1") continue;
            el.dataset.rendered = "1";
            readerController
              .renderThumbnailToCanvas(
                pageNum,
                canvas,
                () => state.inspectorOpen && el.dataset.rendered === "1"
              )
              .catch(() => {});
          } else if (el.dataset.rendered === "1") {
            readerController.cancelThumbRender(pageNum);
            if (canvas) {
              canvas.width = 0;
              canvas.height = 0;
            }
            el.dataset.rendered = "0";
          }
        }
      },
      { root: els.inspectorBody, rootMargin: "250px 0px" }
    );

    grid.querySelectorAll(".thumb-item").forEach((el) => thumbObserver.observe(el));

    const activeEl = grid.querySelector(".thumb-item.active");
    if (activeEl) activeEl.scrollIntoView({ block: "center" });
    return;
  }

  if (state.inspectorTab === "outline") {
    els.inspectorTitle.textContent = "目次（アウトライン）";
    els.inspectorBody.innerHTML = `<div style="display:flex;justify-content:center;padding:24px;"><div class="spinner"></div></div>`;
    if (tab.outline === null) {
      tab.outline = await readerController.getOutline();
    }
    if (!tab.outline.length) {
      els.inspectorBody.innerHTML = `<div style="text-align:center;color:var(--text-tertiary);padding:32px 12px;font-size:14px;">このPDFには目次情報がありません</div>`;
      return;
    }

    els.inspectorBody.innerHTML = `
      <div class="outline-list">
        ${tab.outline
          .map(
            (item, idx) => `
          <button type="button" class="outline-row" data-outline-idx="${idx}" style="padding-left:${10 + Math.min(item.depth, 4) * 16}px;">
            <span class="outline-title">${escapeHtml(item.title)}</span>
            <span class="outline-page">${item.pageNum ?? ""}</span>
          </button>
        `
          )
          .join("")}
      </div>
    `;
    els.inspectorBody.querySelectorAll("[data-outline-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = tab.outline[Number(btn.dataset.outlineIdx)];
        if (item?.pageNum) {
          readerController.goToPage(item.pageNum);
          closeInspector();
        }
      });
    });
    return;
  }

  if (state.inspectorTab === "bookmarks") {
    els.inspectorTitle.textContent = "しおり";
    const bookmarks = [...(tab.meta.bookmarks || [])].sort((a, b) => a.page - b.page);
    if (!bookmarks.length) {
      els.inspectorBody.innerHTML = `<div style="text-align:center;color:var(--text-tertiary);padding:32px 12px;font-size:14px;">しおりはまだありません。<br/>右上のしおりアイコンから追加できます。</div>`;
      return;
    }
    els.inspectorBody.innerHTML = `
      <div class="bookmark-list">
        ${bookmarks
          .map(
            (bm) => `
          <div class="bookmark-row" data-bm-page="${bm.page}" style="cursor:pointer;">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
              <span style="width:16px;height:16px;color:var(--accent);display:inline-flex;">${ICONS.bookmarkFilled}</span>
              <span class="outline-title">${escapeHtml(bm.label || `ページ ${bm.page}`)}</span>
            </div>
            <span class="outline-page">${bm.page} P</span>
            <button type="button" class="icon-btn subtle" data-bm-del="${bm.page}" style="min-width:28px;height:28px;" aria-label="削除">${ICONS.close}</button>
          </div>
        `
          )
          .join("")}
      </div>
    `;
    els.inspectorBody.querySelectorAll("[data-bm-page]").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("[data-bm-del]")) return;
        readerController.goToPage(Number(row.dataset.bmPage));
        closeInspector();
      });
    });
    els.inspectorBody.querySelectorAll("[data-bm-del]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await toggleBookmarkPage(Number(btn.dataset.bmDel));
        renderInspectorBody();
      });
    });
  }
}

async function toggleBookmarkPage(pageNum) {
  const tab = getActiveTab();
  if (!tab) return;
  const current = [...(tab.meta.bookmarks || [])];
  const exists = current.some((b) => b.page === pageNum);
  const next = exists
    ? current.filter((b) => b.page !== pageNum)
    : [...current, { page: pageNum, label: `ページ ${pageNum}`, createdAt: Date.now() }];

  tab.meta = (await updateDocumentMeta(tab.docId, { bookmarks: next })) || {
    ...tab.meta,
    bookmarks: next,
  };
  updateReaderControlsUI();
  showToast(exists ? `ページ ${pageNum} のしおりを解除しました` : `ページ ${pageNum} にしおりを追加しました`);
}

/* ==========================================================================
   POPOVERS (Display Settings & Document Search)
   ========================================================================== */
function closePopovers() {
  state.activePopover = null;
  els.displayPopover.classList.add("hidden");
  els.searchPopover.classList.add("hidden");
  els.btnReaderDisplay.classList.remove("active");
  els.btnReaderSearch.classList.remove("active");
}

function togglePopover(name) {
  if (state.activePopover === name) {
    closePopovers();
    return;
  }
  closeInspector();
  closePopovers();
  state.activePopover = name;

  if (name === "display") {
    renderDisplayPopover();
    els.displayPopover.classList.remove("hidden");
    els.btnReaderDisplay.classList.add("active");
  } else if (name === "search") {
    renderSearchPopover();
    els.searchPopover.classList.remove("hidden");
    els.btnReaderSearch.classList.add("active");
    const input = els.searchPopover.querySelector("#doc-search-input");
    if (input) setTimeout(() => input.focus(), 30);
  }
}

function renderDisplayPopover() {
  const p = state.prefs;
  const tab = getActiveTab();

  els.displayPopover.innerHTML = `
    <div class="popover-section">
      <span class="popover-label">ページレイアウト</span>
      <div class="segmented">
        <button type="button" data-layout="single" class="${p.layout === "single" ? "active" : ""}">単ページ</button>
        <button type="button" data-layout="spread" class="${p.layout === "spread" ? "active" : ""}">見開き</button>
        <button type="button" data-layout="continuous" class="${p.layout === "continuous" ? "active" : ""}">連続</button>
      </div>
    </div>

    <div class="popover-section">
      <span class="popover-label">綴じ方向（めくり方向）</span>
      <div class="segmented">
        <button type="button" data-dir="ltr" class="${p.direction === "ltr" ? "active" : ""}">左綴じ（横書き）</button>
        <button type="button" data-dir="rtl" class="${p.direction === "rtl" ? "active" : ""}">右綴じ（和書・漫画）</button>
      </div>
    </div>

    ${
      p.layout === "spread"
        ? `
      <div class="toggle-row">
        <span>表紙（1ページ目）を単独表示</span>
        <label class="ios-switch">
          <input id="pop-cover-sep" type="checkbox" ${p.coverSeparate ? "checked" : ""} />
          <span class="ios-switch-slider"></span>
        </label>
      </div>`
        : ""
    }

    <div class="popover-section">
      <span class="popover-label">読書テーマ</span>
      <div class="theme-swatches">
        ${[
          { key: "light", label: "ライト", bg: "#FFFFFF" },
          { key: "sepia", label: "セピア", bg: "#EFE3CE" },
          { key: "dark", label: "ダーク", bg: "#2C2C2E" },
          { key: "midnight", label: "ブラック", bg: "#000000" },
        ]
          .map(
            (sw) => `
          <button type="button" class="theme-swatch ${p.readingTheme === sw.key ? "active" : ""}" data-rtheme="${sw.key}">
            <span class="swatch-circle" style="background:${sw.bg};"></span>
            <span>${sw.label}</span>
          </button>
        `
          )
          .join("")}
      </div>
      ${
        p.readingTheme === "dark" || p.readingTheme === "midnight"
          ? `
        <div class="toggle-row" style="margin-top:4px;">
          <span>ページの色を反転（文章向け）</span>
          <label class="ios-switch">
            <input id="pop-invert-dark" type="checkbox" ${p.invertDarkPages ? "checked" : ""} />
            <span class="ios-switch-slider"></span>
          </label>
        </div>`
          : ""
      }
    </div>

    <div class="popover-section">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span class="popover-label">明るさ</span>
        <span style="font-size:12px;color:var(--text-secondary);">${p.brightness}%</span>
      </div>
      <input id="pop-brightness" type="range" min="40" max="100" value="${p.brightness}" style="width:100%;accent-color:var(--accent);" />
    </div>

    <div class="popover-section">
      <span class="popover-label">拡大・フィット</span>
      <div class="zoom-row">
        <button type="button" id="pop-zoom-out">−</button>
        <button type="button" id="pop-fit-page" style="${p.fitMode === "page" && (tab?.zoom || 1) === 1 ? "color:var(--accent);" : ""}">全体</button>
        <button type="button" id="pop-fit-width" style="${p.fitMode === "width" && (tab?.zoom || 1) === 1 ? "color:var(--accent);" : ""}">幅合わせ</button>
        <button type="button" id="pop-zoom-in">＋</button>
      </div>
    </div>
  `;

  els.displayPopover.querySelectorAll("[data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      savePrefs({ layout: btn.dataset.layout });
      readerController.updateSettings({ layout: btn.dataset.layout });
      updateReaderControlsUI();
      renderDisplayPopover();
    });
  });

  els.displayPopover.querySelectorAll("[data-dir]").forEach((btn) => {
    btn.addEventListener("click", () => {
      savePrefs({ direction: btn.dataset.dir });
      applyReadingAppearance();
      readerController.updateSettings({ direction: btn.dataset.dir });
      renderDisplayPopover();
    });
  });

  const coverCb = els.displayPopover.querySelector("#pop-cover-sep");
  if (coverCb) {
    coverCb.addEventListener("change", (e) => {
      savePrefs({ coverSeparate: e.target.checked });
      readerController.updateSettings({ coverSeparate: e.target.checked });
    });
  }

  els.displayPopover.querySelectorAll("[data-rtheme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      savePrefs({ readingTheme: btn.dataset.rtheme });
      applyReadingAppearance();
      renderDisplayPopover();
    });
  });

  const invCb = els.displayPopover.querySelector("#pop-invert-dark");
  if (invCb) {
    invCb.addEventListener("change", (e) => {
      savePrefs({ invertDarkPages: e.target.checked });
      applyReadingAppearance();
    });
  }

  els.displayPopover.querySelector("#pop-brightness").addEventListener("input", (e) => {
    const val = Number(e.target.value);
    savePrefs({ brightness: val });
    applyReadingAppearance();
    e.target.previousElementSibling.lastElementChild.textContent = `${val}%`;
  });

  els.displayPopover.querySelector("#pop-zoom-out").addEventListener("click", () => adjustZoom(-0.15));
  els.displayPopover.querySelector("#pop-zoom-in").addEventListener("click", () => adjustZoom(0.15));
  els.displayPopover.querySelector("#pop-fit-page").addEventListener("click", () => {
    if (tab) tab.zoom = 1.0;
    savePrefs({ fitMode: "page" });
    readerController.updateSettings({ fitMode: "page", zoom: 1.0 });
    renderDisplayPopover();
  });
  els.displayPopover.querySelector("#pop-fit-width").addEventListener("click", () => {
    if (tab) tab.zoom = 1.0;
    savePrefs({ fitMode: "width" });
    readerController.updateSettings({ fitMode: "width", zoom: 1.0 });
    renderDisplayPopover();
  });
}

function adjustZoom(delta) {
  const tab = getActiveTab();
  if (!tab) return;
  tab.zoom = Math.max(0.5, Math.min(3.0, Number((tab.zoom + delta).toFixed(2))));
  readerController.updateSettings({ zoom: tab.zoom });
  if (state.activePopover === "display") renderDisplayPopover();
}

function renderSearchPopover() {
  els.searchPopover.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;">
      <input id="doc-search-input" class="ios-input" type="search" placeholder="本文内の語句を検索..." value="${escapeHtml(state.docSearchQuery)}" />
      <button type="button" class="primary-btn" id="doc-search-go" style="height:38px;padding:0 14px;flex-shrink:0;">検索</button>
    </div>
    <div id="doc-search-status" style="font-size:12px;color:var(--text-tertiary);"></div>
    <div id="doc-search-results" class="search-results-list"></div>
  `;

  const input = els.searchPopover.querySelector("#doc-search-input");
  const goBtn = els.searchPopover.querySelector("#doc-search-go");
  const statusEl = els.searchPopover.querySelector("#doc-search-status");
  const listEl = els.searchPopover.querySelector("#doc-search-results");

  const paintResults = () => {
    if (!state.docSearchQuery.trim()) {
      statusEl.textContent = "キーワードを入力して検索できます";
      listEl.innerHTML = "";
      return;
    }
    if (!state.docSearchResults.length) {
      statusEl.textContent = "一致する箇所が見つかりませんでした";
      listEl.innerHTML = "";
      return;
    }
    statusEl.textContent = `${state.docSearchResults.length} 件ヒット`;
    listEl.innerHTML = state.docSearchResults
      .map(
        (hit, i) => `
        <button type="button" class="search-hit" data-hit-idx="${i}">
          <span class="search-hit-page">ページ ${hit.pageNum}</span>
          <span class="search-hit-snippet">${escapeHtml(hit.before)}<mark>${escapeHtml(hit.match)}</mark>${escapeHtml(hit.after)}</span>
        </button>
      `
      )
      .join("");
    listEl.querySelectorAll("[data-hit-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const hit = state.docSearchResults[Number(btn.dataset.hitIdx)];
        if (hit) {
          readerController.goToPage(hit.pageNum, { smooth: true });
          closePopovers();
        }
      });
    });
  };

  const runSearch = async () => {
    const token = ++docSearchToken;
    state.docSearchQuery = input.value;
    if (!state.docSearchQuery.trim()) {
      state.docSearchResults = [];
      paintResults();
      return;
    }
    statusEl.textContent = "検索中...";
    listEl.innerHTML = "";
    const results = await readerController.searchText(
      state.docSearchQuery,
      80,
      () => token !== docSearchToken
    );
    if (token !== docSearchToken) return;
    state.docSearchResults = results;
    paintResults();
  };

  goBtn.addEventListener("click", runSearch);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") runSearch();
  });

  paintResults();
}

/* ==========================================================================
   TOUCH GESTURES, TAP ZONES & KEYBOARD SHORTCUTS
   ========================================================================== */
function setupReaderInteractions() {
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let lastTouchMoveAt = 0;
  let lastTapTime = 0;
  let singleTapTimer = null;

  // 2-finger pinch-to-zoom state (tracks exact PDF local point under fingers so lifting never jumps)
  let pinching = false;
  let wasPinchingInGesture = false;
  let pinchStartDist = 0;
  let pinchStartZoom = 1.0;
  let pinchPreviewRatio = 1.0;
  let pinchStartMidX = 0;
  let pinchStartMidY = 0;
  let pinchAnchorX = 0;
  let pinchAnchorY = 0;
  let pinchFracX = 0.5;
  let pinchFracY = 0.5;

  const resetPinchState = () => {
    pinching = false;
    pinchPreviewRatio = 1.0;
    els.readerStage.style.transform = "";
    els.readerStage.style.transformOrigin = "";
  };

  const getTouchDist = (t1, t2) =>
    Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

  els.readerViewport.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length >= 2) {
        const tab = getActiveTab();
        if (!tab) return;
        const stageRect = els.readerStage.getBoundingClientRect();
        if (stageRect.width <= 0 || stageRect.height <= 0) return;

        pinching = true;
        wasPinchingInGesture = true;
        pinchStartDist = Math.max(1, getTouchDist(e.touches[0], e.touches[1]));
        pinchStartZoom = tab.zoom || 1.0;
        pinchPreviewRatio = 1.0;

        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const localX = Math.max(0, Math.min(stageRect.width, midX - stageRect.left));
        const localY = Math.max(0, Math.min(stageRect.height, midY - stageRect.top));

        pinchStartMidX = midX;
        pinchStartMidY = midY;
        pinchAnchorX = midX;
        pinchAnchorY = midY;
        pinchFracX = localX / stageRect.width;
        pinchFracY = localY / stageRect.height;

        lastTouchMoveAt = Date.now();
        els.readerStage.style.transformOrigin = `${localX.toFixed(1)}px ${localY.toFixed(1)}px`;
        return;
      }
      if (e.touches.length !== 1) return;
      wasPinchingInGesture = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchStartTime = Date.now();
    },
    { passive: true }
  );

  els.readerViewport.addEventListener(
    "touchmove",
    (e) => {
      if (pinching && e.touches.length === 2) {
        e.preventDefault();
        const dist = getTouchDist(e.touches[0], e.touches[1]);
        const targetZoom = Math.max(
          0.5,
          Math.min(3.0, pinchStartZoom * (dist / pinchStartDist))
        );
        pinchPreviewRatio = targetZoom / pinchStartZoom;
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        pinchAnchorX = midX;
        pinchAnchorY = midY;
        const panX = midX - pinchStartMidX;
        const panY = midY - pinchStartMidY;
        els.readerStage.style.transform = `translate(${panX.toFixed(1)}px, ${panY.toFixed(1)}px) scale(${pinchPreviewRatio.toFixed(3)})`;
        lastTouchMoveAt = Date.now();
        return;
      }
      if (e.touches.length !== 1 || wasPinchingInGesture) return;
      if (
        Math.abs(e.touches[0].clientX - touchStartX) > 12 ||
        Math.abs(e.touches[0].clientY - touchStartY) > 12
      ) {
        lastTouchMoveAt = Date.now();
      }
    },
    { passive: false }
  );

  els.readerViewport.addEventListener(
    "touchcancel",
    () => {
      resetPinchState();
      wasPinchingInGesture = false;
      lastTouchMoveAt = Date.now();
    },
    { passive: true }
  );

  els.readerViewport.addEventListener(
    "touchend",
    (e) => {
      if (pinching && e.touches.length < 2) {
        const finalRatio = pinchPreviewRatio;
        const anchorX = pinchAnchorX;
        const anchorY = pinchAnchorY;
        const fracX = pinchFracX;
        const fracY = pinchFracY;
        resetPinchState();
        const tab = getActiveTab();
        if (tab && Math.abs(finalRatio - 1.0) > 0.03) {
          const vp = els.readerViewport;
          tab.zoom = Math.max(
            0.5,
            Math.min(3.0, Number((pinchStartZoom * finalRatio).toFixed(2)))
          );
          readerController.updateSettings(
            { zoom: tab.zoom },
            {
              preserveScroll: true,
              onLayoutReady: () => {
                // Place the exact PDF point (fracX, fracY) right back at screen pixel (anchorX, anchorY)
                const newRect = els.readerStage.getBoundingClientRect();
                const targetClientX = newRect.left + fracX * newRect.width;
                const targetClientY = newRect.top + fracY * newRect.height;
                vp.scrollLeft += targetClientX - anchorX;
                vp.scrollTop += targetClientY - anchorY;
              },
            }
          );
        }
        lastTouchMoveAt = Date.now();
        if (e.touches.length === 0) wasPinchingInGesture = false;
        return;
      }

      // If this finger lift finishes a multi-touch pinch gesture, never treat it as a swipe
      if (wasPinchingInGesture) {
        if (e.touches.length === 0) wasPinchingInGesture = false;
        lastTouchMoveAt = Date.now();
        return;
      }

      if (e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      const dt = Date.now() - touchStartTime;

      // Horizontal swipe to turn pages in single / spread modes (only when not zoomed-in panning)
      const tab = getActiveTab();
      const canSwipeTurn = !tab || (tab.zoom || 1) <= 1.05;
      if (
        canSwipeTurn &&
        state.prefs.layout !== "continuous" &&
        dt < 450 &&
        Math.abs(dx) > 55 &&
        Math.abs(dx) > Math.abs(dy) * 1.4
      ) {
        lastTouchMoveAt = Date.now();
        const swipeLeft = dx < 0;
        if (state.prefs.direction === "rtl") {
          if (swipeLeft) readerController.prevPage();
          else readerController.nextPage();
        } else {
          if (swipeLeft) readerController.nextPage();
          else readerController.prevPage();
        }
      }
    },
    { passive: true }
  );

  // Tap zones: center toggles toolbars (double-tap zooms); left/right edges turn pages in single/spread modes
  els.readerViewport.addEventListener("click", (e) => {
    // Ignore synthetic click immediately following a touch drag/swipe/pinch, without blocking later mouse clicks
    if (Date.now() - lastTouchMoveAt < 320) return;
    if (state.activePopover) {
      closePopovers();
      return;
    }

    const rect = els.readerViewport.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const activeTab = getActiveTab();
    const canTapTurn = !activeTab || (activeTab.zoom || 1) <= 1.05;

    if (canTapTurn && state.prefs.layout !== "continuous" && relX < 0.22) {
      if (state.prefs.direction === "rtl") readerController.nextPage();
      else readerController.prevPage();
      return;
    }

    if (canTapTurn && state.prefs.layout !== "continuous" && relX > 0.78) {
      if (state.prefs.direction === "rtl") readerController.prevPage();
      else readerController.nextPage();
      return;
    }

    // Center tap: double-tap toggles zoom (1.0x <-> 1.7x), single-tap toggles chrome
    const now = Date.now();
    if (now - lastTapTime < 280) {
      clearTimeout(singleTapTimer);
      lastTapTime = 0;
      const tab = getActiveTab();
      if (tab) {
        tab.zoom = (tab.zoom || 1) > 1.15 ? 1.0 : 1.7;
        readerController.updateSettings({ zoom: tab.zoom });
      }
      return;
    }
    lastTapTime = now;
    clearTimeout(singleTapTimer);
    singleTapTimer = setTimeout(() => {
      state.chromeHidden = !state.chromeHidden;
      els.readerShell.classList.toggle("chrome-hidden", state.chromeHidden);
      syncTopEdgeColor();
      if (!state.fullscreenMode && getActiveTab()) {
        requestAnimationFrame(() => readerController.render({ preserveScroll: true }));
      }
    }, 240);
  });

  // Floating side arrows
  els.btnNavLeft.addEventListener("click", () => {
    if (state.prefs.direction === "rtl") readerController.nextPage();
    else readerController.prevPage();
  });
  els.btnNavRight.addEventListener("click", () => {
    if (state.prefs.direction === "rtl") readerController.prevPage();
    else readerController.nextPage();
  });

  // Keyboard shortcuts (iPad Smart Keyboard & Windows PC)
  document.addEventListener("keydown", (e) => {
    if (state.view !== "reader") return;
    if (document.querySelector(".modal-backdrop")) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (e.key === " ") {
      e.preventDefault();
      if (e.shiftKey) readerController.prevPage();
      else readerController.nextPage();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (state.prefs.direction === "rtl") readerController.nextPage();
      else readerController.prevPage();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (state.prefs.direction === "rtl") readerController.prevPage();
      else readerController.nextPage();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      state.chromeHidden = false;
      els.readerShell.classList.remove("chrome-hidden");
      syncTopEdgeColor();
      togglePopover("search");
    } else if (e.key === "+" || e.key === "=") {
      adjustZoom(0.15);
    } else if (e.key === "-") {
      adjustZoom(-0.15);
    } else if (e.key.toLowerCase() === "b") {
      toggleBookmarkPage(readerController.currentPage);
    } else if (e.key.toLowerCase() === "f" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.key === "Escape") {
      if (state.fullscreenMode) {
        exitFullscreen();
      } else {
        closePopovers();
        closeInspector();
      }
    }
  });

  // Re-render smoothly on orientation change / window resize
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    if (state.view !== "reader" || !getActiveTab()) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => readerController.render(), 180);
  });
}

function closeMobileSidebar() {
  els.librarySidebar.classList.remove("open");
  els.mobileSidebarBackdrop.classList.add("hidden");
}

/* ==========================================================================
   INITIALIZATION
   ========================================================================== */
function hydrateStaticIcons() {
  const verEl = $("app-version-label");
  if (verEl) verEl.textContent = `Reader & Security · v${APP_VERSION}`;
  $("lib-search-icon").innerHTML = ICONS.search;
  els.btnOpenSidebar.innerHTML = ICONS.menu;
  els.btnViewGrid.innerHTML = ICONS.grid;
  els.btnViewList.innerHTML = ICONS.list;
  els.btnImportPdf.innerHTML = `${ICONS.plus}<span>PDFを追加</span>`;
  els.btnAddSampleSidebar.innerHTML = `<span class="sidebar-item-left">${ICONS.doc}<span>サンプルPDFを追加</span></span>`;
  els.btnAboutApp.innerHTML = `<span class="sidebar-item-left">${ICONS.info}<span>このアプリについて</span></span>`;
  els.privacyBadge.innerHTML = `${ICONS.shield}<span>PDFとパスワードは<strong>端末内のみ</strong>で処理され、外部へ一切送信されません。</span>`;

  els.btnBackLibrary.innerHTML = `${ICONS.chevronLeft}<span>ライブラリ</span>`;
  els.btnToggleInspector.innerHTML = ICONS.sidebar;
  els.btnReaderSearch.innerHTML = ICONS.search;
  els.btnReaderDisplay.innerHTML = ICONS.display;
  els.btnReaderBookmark.innerHTML = ICONS.bookmark;
  els.btnReaderSecurity.innerHTML = ICONS.shieldLock;
  els.btnReaderFullscreen.innerHTML = ICONS.expand;
  els.btnReaderExport.innerHTML = ICONS.share;
  els.btnNavLeft.innerHTML = ICONS.chevronLeft;
  els.btnNavRight.innerHTML = ICONS.chevronRight;
  els.btnCloseInspector.innerHTML = ICONS.close;
}

function bindEvents() {
  // Library controls
  els.btnImportPdf.addEventListener("click", openImportSheet);
  els.fileInput.addEventListener("change", (e) => {
    const fixedSeries = pendingImportSeries || "";
    pendingImportSeries = null;
    importFiles(e.target.files, { fixedSeries });
    e.target.value = "";
  });
  els.folderInput.addEventListener("change", (e) => {
    importFiles(e.target.files, { useFolderAsSeries: true });
    e.target.value = "";
  });

  els.libSearchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderLibraryContent();
  });

  els.libSortSelect.value = state.sortBy;
  els.libSortSelect.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    savePrefs({ sortBy: state.sortBy });
    renderLibraryContent();
  });

  els.btnGroupSeries.addEventListener("click", () => {
    state.groupBySeries = !state.groupBySeries;
    savePrefs({ groupBySeries: state.groupBySeries });
    updateLibraryToolbarControls();
    renderLibraryContent();
  });

  els.btnSelectMode.addEventListener("click", () => {
    setSelectionMode(!state.selectionMode);
  });

  const setViewMode = (mode) => {
    state.viewMode = mode;
    savePrefs({ viewMode: mode });
    els.btnViewGrid.classList.toggle("active", mode === "grid");
    els.btnViewList.classList.toggle("active", mode === "list");
    renderLibraryContent();
  };
  els.btnViewGrid.addEventListener("click", () => setViewMode("grid"));
  els.btnViewList.addEventListener("click", () => setViewMode("list"));
  els.btnViewGrid.classList.toggle("active", state.viewMode === "grid");
  els.btnViewList.classList.toggle("active", state.viewMode === "list");

  els.btnOpenSidebar.addEventListener("click", () => {
    els.librarySidebar.classList.add("open");
    els.mobileSidebarBackdrop.classList.remove("hidden");
  });
  els.mobileSidebarBackdrop.addEventListener("click", closeMobileSidebar);

  els.btnToggleUiTheme.addEventListener("click", () => {
    const next = state.prefs.uiTheme === "dark" ? "light" : "dark";
    savePrefs({ uiTheme: next });
    applyUiTheme();
  });

  els.btnAddSampleSidebar.addEventListener("click", () => {
    closeMobileSidebar();
    addSampleDocument();
  });

  els.btnAboutApp.addEventListener("click", () => {
    closeMobileSidebar();
    openAboutModal();
  });

  // Prevent browser from navigating away if a PDF is accidentally dropped outside #library-content
  window.addEventListener("dragover", (e) => {
    if (!draggedDocId) e.preventDefault();
  });
  window.addEventListener("drop", (e) => {
    if (!draggedDocId && !e.target.closest("#library-content")) {
      e.preventDefault();
      if (state.view === "library") {
        importFromDropEvent(e.dataTransfer);
      }
    }
  });

  // Drag & drop PDFs or Folders anywhere on Library view (depth counter avoids child flicker)
  let dragDepth = 0;
  els.libraryContent.addEventListener("dragenter", (e) => {
    if (draggedDocId) return;
    e.preventDefault();
    dragDepth++;
    els.libraryContent.classList.add("drag-over");
  });
  els.libraryContent.addEventListener("dragover", (e) => {
    if (draggedDocId) return;
    e.preventDefault();
  });
  els.libraryContent.addEventListener("dragleave", (e) => {
    if (draggedDocId) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      els.libraryContent.classList.remove("drag-over");
    }
  });
  els.libraryContent.addEventListener("drop", (e) => {
    if (draggedDocId) return;
    e.preventDefault();
    dragDepth = 0;
    els.libraryContent.classList.remove("drag-over");
    importFromDropEvent(e.dataTransfer);
  });

  // Reader toolbar buttons
  els.btnBackLibrary.addEventListener("click", showLibraryView);
  els.btnToggleInspector.addEventListener("click", () => {
    if (state.inspectorOpen) closeInspector();
    else openInspector();
  });
  els.btnCloseInspector.addEventListener("click", closeInspector);
  els.inspectorBackdrop.addEventListener("click", closeInspector);

  document.querySelectorAll("[data-inspector-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.inspectorTab = btn.dataset.inspectorTab;
      renderInspectorBody();
    });
  });

  els.btnReaderSearch.addEventListener("click", () => togglePopover("search"));
  els.btnReaderDisplay.addEventListener("click", () => togglePopover("display"));
  els.btnReaderBookmark.addEventListener("click", () => {
    toggleBookmarkPage(readerController.currentPage);
  });

  const openCurrentSecurity = async () => {
    const tab = getActiveTab();
    if (!tab) return;
    closePopovers();
    closeInspector();
    const bytes = await getDocumentBytes(tab.docId);
    if (!bytes) return showToast("PDFデータの読み込みに失敗しました", "error");
    openSecurityFlow(tab.meta, bytes, tab.password);
  };
  els.btnReaderSecurity.addEventListener("click", openCurrentSecurity);
  els.readerLockChip.addEventListener("click", openCurrentSecurity);

  els.btnReaderFullscreen.addEventListener("click", () => toggleFullscreen());

  els.btnReaderExport.addEventListener("click", async () => {
    const tab = getActiveTab();
    if (!tab) return;
    const bytes = await getDocumentBytes(tab.docId);
    if (bytes) exportPdfFile(bytes, tab.meta.name);
  });

  // Bottom Scrubber
  els.scrubberRange.addEventListener("input", (e) => {
    const tab = getActiveTab();
    if (!tab) return;
    els.scrubberPagePill.textContent = `${e.target.value} / ${tab.pdfDoc.numPages}`;
  });
  els.scrubberRange.addEventListener("change", (e) => {
    readerController.goToPage(Number(e.target.value));
  });
  els.scrubberPagePill.addEventListener("click", async () => {
    const tab = getActiveTab();
    if (!tab) return;
    const raw = await openPromptModal({
      title: "ページへ移動",
      message: `移動先のページ番号を入力してください (1 〜 ${tab.pdfDoc.numPages})`,
      defaultValue: String(readerController.currentPage),
      inputType: "number",
      okLabel: "移動",
    });
    if (raw) {
      const n = parseInt(raw, 10);
      if (!Number.isNaN(n)) readerController.goToPage(n);
    }
  });
}

async function init() {
  hydrateStaticIcons();
  applyUiTheme();
  applyReadingAppearance();

  readerController = new PdfReaderController(els.readerViewport, els.readerStage, {
    onPageChange: (page, numPages) => {
      const tab = getActiveTab();
      if (!tab) return;
      tab.page = page;
      updateReaderControlsUI();
      schedulePageSave(tab.docId, page, numPages);
    },
    onZoomChange: () => {
      const tab = getActiveTab();
      const pct = Math.round(((tab && tab.zoom) || 1) * 100);
      els.zoomIndicator.textContent = `${pct}%`;
    },
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushPendingPageSave();
    }
  });

  bindEvents();
  setupReaderInteractions();
  requestPersistentStorage();
  await refreshLibrary();

  // Register Service Worker for full offline PWA support on iPadOS
  // Shows a non-intrusive update banner instead of forcibly reloading mid-task
  if ("serviceWorker" in navigator) {
    let waitingWorker = null;
    let userRequestedUpdate = false;

    const showUpdateBanner = (worker) => {
      if (!worker) return;
      waitingWorker = worker;
      els.updateBanner.classList.remove("hidden");
    };

    els.btnApplyUpdate.addEventListener("click", () => {
      if (!waitingWorker) return;
      userRequestedUpdate = true;
      els.updateBanner.classList.add("hidden");
      waitingWorker.postMessage("SKIP_WAITING");
    });

    els.btnDismissUpdate.addEventListener("click", () => {
      els.updateBanner.classList.add("hidden");
    });

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (userRequestedUpdate) {
        window.location.reload();
      }
    });

    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          showUpdateBanner(reg.waiting);
        }
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              showUpdateBanner(installing);
            }
          });
        });

        // Silently check for updates when returning to the iPad PWA
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") {
            reg.update().catch(() => {});
          }
        });
      })
      .catch((err) => {
        console.warn("SW registration skipped:", err);
      });
  }
}

init();
