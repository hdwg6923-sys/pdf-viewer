// iOS-style Bulk Edit Modal — Batch Metadata, Batch Rename & Batch PDF Security (qpdf-wasm)

import { encryptPdf, decryptPdf } from "./qpdf-client.js";
import { ICONS } from "./icons.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function ensurePdfExt(name) {
  const trimmed = name.trim();
  if (!trimmed) return "";
  return trimmed.toLowerCase().endsWith(".pdf") ? trimmed : `${trimmed}.pdf`;
}

function computeRenamedName(originalName, index, total, renameCfg, seriesFallback) {
  const base = originalName.replace(/\.pdf$/i, "");
  if (renameCfg.mode === "prefix") {
    const p = renameCfg.prefix || "";
    const s = renameCfg.suffix || "";
    return ensurePdfExt(`${p}${base}${s}`);
  }
  if (renameCfg.mode === "replace") {
    const find = renameCfg.find || "";
    if (!find) return originalName;
    const replaced = base.split(find).join(renameCfg.replaceWith || "");
    return ensurePdfExt(replaced || base);
  }
  if (renameCfg.mode === "sequence") {
    const parsedStart = parseInt(renameCfg.startNum, 10);
    const startNum = Number.isNaN(parsedStart) ? 1 : Math.max(0, parsedStart);
    const parsedPad = parseInt(renameCfg.padWidth, 10);
    const padWidth = Number.isNaN(parsedPad) ? 2 : Math.max(1, Math.min(4, parsedPad));
    const numStr = String(startNum + index).padStart(padWidth, "0");
    const label = (renameCfg.seqPrefix || seriesFallback || "Book").trim();
    const unit = renameCfg.seqSuffix ?? "";
    return ensurePdfExt(`${label} ${numStr}${unit}`);
  }
  return originalName;
}

export function openBulkEditModal({
  docs,
  existingSeries = [],
  onApplyMetadata, // async (updates: [{ id, patch }]) => void
  getBytesForDoc, // async (docId) => Uint8Array
  onApplySecurityOne, // async (doc, newBytes, encrypted, newOpenPassword) => void
  onComplete, // async () => void
}) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  backdrop.innerHTML = `
    <div class="modal-sheet" role="dialog" aria-modal="true" aria-labelledby="bulk-modal-title">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span style="color:var(--accent);display:inline-flex;width:20px;height:20px;">${ICONS.edit}</span>
          <h2 id="bulk-modal-title">一括編集（${docs.length} 冊）</h2>
        </div>
        <button class="icon-btn subtle" id="bulk-close-btn" aria-label="閉じる">${ICONS.close}</button>
      </div>
      <div class="modal-body" id="bulk-body"></div>
      <div class="modal-footer" id="bulk-footer"></div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const bodyEl = backdrop.querySelector("#bulk-body");
  const footerEl = backdrop.querySelector("#bulk-footer");

  let activeTab = "meta"; // meta | security
  let busy = false;
  let errorMsg = "";

  const metaState = {
    seriesAction: "keep", // keep | set | clear
    seriesName: "",
    favoriteAction: "keep", // keep | on | off
    resetPage: false,
    renameMode: "none", // none | prefix | replace | sequence
    prefix: "",
    suffix: "",
    find: "",
    replaceWith: "",
    seqPrefix: docs[0]?.series || "",
    seqSuffix: "巻",
    startNum: "1",
    padWidth: "2",
  };

  const secState = {
    mode: "encrypt", // encrypt | decrypt
    currentPassword: "",
    userPassword: "",
    userPasswordConfirm: "",
    sameOwnerPassword: true,
    ownerPassword: "",
    ownerPasswordConfirm: "",
    showPasswords: false,
    keyLength: "256",
    print: "full",
    extract: true,
    accessibility: true,
    modify: "all",
  };

  const close = () => {
    if (busy) return;
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", onKeyDown);

  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#bulk-close-btn").addEventListener("click", close);

  function renderRenamePreview() {
    if (metaState.renameMode === "none") return "";
    const samples = docs.slice(0, 3).map((d, idx) => {
      const next = computeRenamedName(
        d.name,
        idx,
        docs.length,
        {
          mode: metaState.renameMode,
          prefix: metaState.prefix,
          suffix: metaState.suffix,
          find: metaState.find,
          replaceWith: metaState.replaceWith,
          seqPrefix: metaState.seqPrefix,
          seqSuffix: metaState.seqSuffix,
          startNum: metaState.startNum,
          padWidth: metaState.padWidth,
        },
        metaState.seriesAction === "set" ? metaState.seriesName : d.series
      );
      return `<div style="font-size:12px;color:var(--text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(d.name)} → <strong style="color:var(--text-primary);">${escapeHtml(next)}</strong></div>`;
    });
    if (docs.length > 3) {
      samples.push(`<div style="font-size:11.5px;color:var(--text-tertiary);">…ほか ${docs.length - 3} 冊</div>`);
    }
    return `
      <div id="bm-rename-preview" class="ios-row vertical" style="background:var(--bg-app);">
        <span class="ios-row-desc" style="font-weight:600;">リネームのプレビュー</span>
        ${samples.join("")}
      </div>
    `;
  }

  function render() {
    if (busy) return;
    const encryptedCount = docs.filter((d) => d.encrypted).length;
    const pwType = secState.showPasswords ? "text" : "password";

    bodyEl.innerHTML = `
      <div class="segmented" style="width:100%;">
        <button type="button" data-bulk-tab="meta" class="${activeTab === "meta" ? "active" : ""}">情報・リネーム一括編集</button>
        <button type="button" data-bulk-tab="security" class="${activeTab === "security" ? "active" : ""}">セキュリティ一括変更</button>
      </div>

      ${errorMsg ? `<div class="status-banner danger"><span>${escapeHtml(errorMsg)}</span></div>` : ""}

      ${
        activeTab === "meta"
          ? `
        <div class="ios-group">
          <div class="ios-group-title">シリーズ・お気に入り・読書状態</div>
          <div class="ios-group-card">
            <div class="ios-row">
              <div class="ios-row-label">シリーズ設定</div>
              <select id="bm-series-act" class="ios-select">
                <option value="keep" ${metaState.seriesAction === "keep" ? "selected" : ""}>変更しない</option>
                <option value="set" ${metaState.seriesAction === "set" ? "selected" : ""}>指定シリーズへ設定・移動</option>
                <option value="clear" ${metaState.seriesAction === "clear" ? "selected" : ""}>シリーズから外す</option>
              </select>
            </div>
            ${
              metaState.seriesAction === "set"
                ? `
              <div class="ios-row vertical">
                <input id="bm-series-name" class="ios-input" type="text" placeholder="シリーズ名を入力..." value="${escapeHtml(metaState.seriesName)}" autocomplete="off" />
                ${
                  existingSeries.length
                    ? `<div class="series-chip-list" style="margin-top:4px;">
                        ${existingSeries
                          .map(
                            (s) => `<button type="button" class="series-chip ${metaState.seriesName === s.name ? "active" : ""}" data-bm-chip="${escapeHtml(s.name)}">${escapeHtml(s.name)}</button>`
                          )
                          .join("")}
                       </div>`
                    : ""
                }
              </div>`
                : ""
            }
            <div class="ios-row">
              <div class="ios-row-label">お気に入り</div>
              <select id="bm-fav-act" class="ios-select">
                <option value="keep" ${metaState.favoriteAction === "keep" ? "selected" : ""}>変更しない</option>
                <option value="on" ${metaState.favoriteAction === "on" ? "selected" : ""}>すべてお気に入り登録</option>
                <option value="off" ${metaState.favoriteAction === "off" ? "selected" : ""}>すべてお気に入り解除</option>
              </select>
            </div>
            <div class="ios-row">
              <div>
                <div class="ios-row-label">読書位置を1ページ目に戻す</div>
                <div class="ios-row-desc">選択した全冊を未読状態にリセットします</div>
              </div>
              <label class="ios-switch">
                <input id="bm-reset-page" type="checkbox" ${metaState.resetPage ? "checked" : ""} />
                <span class="ios-switch-slider"></span>
              </label>
            </div>
          </div>
        </div>

        <div class="ios-group">
          <div class="ios-group-title">ファイル名の一括リネーム</div>
          <div class="ios-group-card">
            <div class="ios-row">
              <div class="ios-row-label">リネーム方法</div>
              <select id="bm-rename-mode" class="ios-select">
                <option value="none" ${metaState.renameMode === "none" ? "selected" : ""}>変更しない</option>
                <option value="sequence" ${metaState.renameMode === "sequence" ? "selected" : ""}>連番に整形（例: タイトル 01巻）</option>
                <option value="prefix" ${metaState.renameMode === "prefix" ? "selected" : ""}>先頭・末尾に文字を追加</option>
                <option value="replace" ${metaState.renameMode === "replace" ? "selected" : ""}>特定の文字を一括置換</option>
              </select>
            </div>
            ${
              metaState.renameMode === "sequence"
                ? `
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bm-seq-prefix">共通タイトル</label>
                <input id="bm-seq-prefix" class="ios-input" type="text" placeholder="例：ワンピース" value="${escapeHtml(metaState.seqPrefix)}" />
              </div>
              <div class="ios-row" style="gap:10px;">
                <div style="flex:1;">
                  <div class="ios-row-desc" style="margin-bottom:4px;">開始番号</div>
                  <input id="bm-seq-start" class="ios-input" type="number" min="0" value="${escapeHtml(metaState.startNum)}" />
                </div>
                <div style="flex:1;">
                  <div class="ios-row-desc" style="margin-bottom:4px;">桁数（ゼロ埋め）</div>
                  <select id="bm-seq-pad" class="ios-select" style="width:100%;height:38px;">
                    <option value="1" ${metaState.padWidth === "1" ? "selected" : ""}>1桁 (1, 2...)</option>
                    <option value="2" ${metaState.padWidth === "2" ? "selected" : ""}>2桁 (01, 02...)</option>
                    <option value="3" ${metaState.padWidth === "3" ? "selected" : ""}>3桁 (001, 002...)</option>
                  </select>
                </div>
                <div style="flex:1;">
                  <div class="ios-row-desc" style="margin-bottom:4px;">後ろの文字</div>
                  <input id="bm-seq-suffix" class="ios-input" type="text" placeholder="巻" value="${escapeHtml(metaState.seqSuffix)}" />
                </div>
              </div>`
                : ""
            }
            ${
              metaState.renameMode === "prefix"
                ? `
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bm-prefix">先頭に追加する文字</label>
                <input id="bm-prefix" class="ios-input" type="text" placeholder="例：[読了] " value="${escapeHtml(metaState.prefix)}" />
              </div>
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bm-suffix">末尾（.pdfの前）に追加する文字</label>
                <input id="bm-suffix" class="ios-input" type="text" placeholder="例：_保存版" value="${escapeHtml(metaState.suffix)}" />
              </div>`
                : ""
            }
            ${
              metaState.renameMode === "replace"
                ? `
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bm-find">置換前の文字</label>
                <input id="bm-find" class="ios-input" type="text" placeholder="例：_copy" value="${escapeHtml(metaState.find)}" />
              </div>
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bm-replace">置換後の文字（空欄で削除）</label>
                <input id="bm-replace" class="ios-input" type="text" placeholder="例：（空欄なら消去）" value="${escapeHtml(metaState.replaceWith)}" />
              </div>`
                : ""
            }
            ${renderRenamePreview()}
          </div>
        </div>`
          : `
        <div class="ios-group">
          <div class="ios-group-title">一括セキュリティ処理（対象: ${docs.length} 冊 / うち保護中 ${encryptedCount} 冊）</div>
          <div class="ios-group-card">
            <div class="ios-row">
              <div class="ios-row-label">実行する操作</div>
              <select id="bs-mode" class="ios-select">
                <option value="encrypt" ${secState.mode === "encrypt" ? "selected" : ""}>パスワード・権限を一括設定 / 変更</option>
                <option value="decrypt" ${secState.mode === "decrypt" ? "selected" : ""}>セキュリティを一括解除（復号）</option>
              </select>
            </div>
            <div class="ios-row">
              <div class="ios-row-label">入力中のパスワードを表示する</div>
              <label class="ios-switch">
                <input id="bs-show-pw" type="checkbox" ${secState.showPasswords ? "checked" : ""} />
                <span class="ios-switch-slider"></span>
              </label>
            </div>
            ${
              encryptedCount > 0 || secState.mode === "decrypt"
                ? `
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bs-cur-pw">現在の共通パスワード${secState.mode === "decrypt" ? "（必須）" : "（保護中のPDFがある場合）"}</label>
                <input id="bs-cur-pw" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="off"
                  placeholder="保護中のPDFを解除・変更するための現在のパスワード" value="${escapeHtml(secState.currentPassword)}" />
              </div>`
                : ""
            }
          </div>
        </div>

        ${
          secState.mode === "encrypt"
            ? `
          <div class="ios-group">
            <div class="ios-group-title">新しいパスワード・権限設定</div>
            <div class="ios-group-card">
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bs-user-pw">閲覧パスワード（PDFを開く際に必要）</label>
                <input id="bs-user-pw" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                  placeholder="空欄にするとパスワードなしで閲覧可能（権限のみ制限）" value="${escapeHtml(secState.userPassword)}" />
              </div>
              <div class="ios-row vertical">
                <label class="ios-row-label" for="bs-user-pw-confirm">閲覧パスワード（確認用・再入力）</label>
                <input id="bs-user-pw-confirm" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                  placeholder="誤入力防止のためもう一度入力" value="${escapeHtml(secState.userPasswordConfirm)}" />
              </div>
              <div class="ios-row">
                <div>
                  <div class="ios-row-label">権限パスワードを閲覧パスワードと同じにする</div>
                  <div class="ios-row-desc">別々に設定したい場合はオフにしてください</div>
                </div>
                <label class="ios-switch">
                  <input id="bs-same-owner" type="checkbox" ${secState.sameOwnerPassword ? "checked" : ""} />
                  <span class="ios-switch-slider"></span>
                </label>
              </div>
              ${
                !secState.sameOwnerPassword
                  ? `
                <div class="ios-row vertical">
                  <label class="ios-row-label" for="bs-owner-pw">権限パスワード（設定変更・解除用）</label>
                  <input id="bs-owner-pw" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                    placeholder="権限管理用パスワードを入力" value="${escapeHtml(secState.ownerPassword)}" />
                </div>
                <div class="ios-row vertical">
                  <label class="ios-row-label" for="bs-owner-pw-confirm">権限パスワード（確認用・再入力）</label>
                  <input id="bs-owner-pw-confirm" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                    placeholder="誤入力防止のためもう一度入力" value="${escapeHtml(secState.ownerPasswordConfirm)}" />
                </div>`
                  : ""
              }
              <div class="ios-row">
                <div class="ios-row-label">暗号化方式</div>
                <select id="bs-keylen" class="ios-select">
                  <option value="256" ${secState.keyLength === "256" ? "selected" : ""}>AES-256（推奨）</option>
                  <option value="128" ${secState.keyLength === "128" ? "selected" : ""}>AES-128（互換重視）</option>
                </select>
              </div>
              <div id="bs-aes128-warn" class="ios-row ${secState.keyLength === "128" && /[^\x20-\x7E]/.test(secState.userPassword + (secState.sameOwnerPassword ? "" : secState.ownerPassword)) ? "" : "hidden"}" style="background:var(--warning-soft);font-size:12.5px;">
                <span>AES-128 は日本語など非ASCII文字のパスワードで他アプリと互換性が出ない場合があります。AES-256 の利用をおすすめします。</span>
              </div>
              <div class="ios-row">
                <div class="ios-row-label">印刷の許可</div>
                <select id="bs-print" class="ios-select">
                  <option value="full" ${secState.print === "full" ? "selected" : ""}>許可（高解像度）</option>
                  <option value="low" ${secState.print === "low" ? "selected" : ""}>低解像度のみ</option>
                  <option value="none" ${secState.print === "none" ? "selected" : ""}>印刷禁止</option>
                </select>
              </div>
              <div class="ios-row">
                <div class="ios-row-label">テキスト・画像のコピー許可</div>
                <label class="ios-switch">
                  <input id="bs-extract" type="checkbox" ${secState.extract ? "checked" : ""} />
                  <span class="ios-switch-slider"></span>
                </label>
              </div>
              <div class="ios-row">
                <div class="ios-row-label">文書の編集・変更</div>
                <select id="bs-modify" class="ios-select">
                  <option value="all" ${secState.modify === "all" ? "selected" : ""}>すべて許可</option>
                  <option value="annotate" ${secState.modify === "annotate" ? "selected" : ""}>注釈・フォームのみ</option>
                  <option value="form" ${secState.modify === "form" ? "selected" : ""}>フォーム入力のみ</option>
                  <option value="assembly" ${secState.modify === "assembly" ? "selected" : ""}>ページ構成のみ</option>
                  <option value="none" ${secState.modify === "none" ? "selected" : ""}>編集禁止</option>
                </select>
              </div>
              <div class="ios-row">
                <div class="ios-row-label">読み上げ（アクセシビリティ）許可</div>
                <label class="ios-switch">
                  <input id="bs-access" type="checkbox" ${secState.accessibility ? "checked" : ""} />
                  <span class="ios-switch-slider"></span>
                </label>
              </div>
            </div>
          </div>`
            : `
          <div class="status-banner warning">
            <span>選択した保護中のPDFすべてについて、暗号化とパスワード保護を解除してライブラリに上書き保存します（端末内のみで処理されます）。</span>
          </div>`
        }`
      }
    `;

    footerEl.innerHTML = `
      <button type="button" class="secondary-btn" id="bulk-cancel-btn">キャンセル</button>
      <button type="button" class="primary-btn ${activeTab === "security" && secState.mode === "decrypt" ? "danger" : ""}" id="bulk-apply-btn">
        ${activeTab === "meta" ? `${docs.length} 冊に一括適用` : secState.mode === "decrypt" ? `${docs.length} 冊の保護を一括解除` : `${docs.length} 冊にセキュリティを一括適用`}
      </button>
    `;

    // Bind events
    bodyEl.querySelectorAll("[data-bulk-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.bulkTab;
        errorMsg = "";
        render();
      });
    });

    if (activeTab === "meta") {
      bodyEl.querySelector("#bm-series-act").addEventListener("change", (e) => {
        metaState.seriesAction = e.target.value;
        render();
      });
      const sInput = bodyEl.querySelector("#bm-series-name");
      if (sInput) {
        sInput.addEventListener("input", (e) => {
          metaState.seriesName = e.target.value;
        });
      }
      bodyEl.querySelectorAll("[data-bm-chip]").forEach((chip) => {
        chip.addEventListener("click", () => {
          metaState.seriesName = chip.dataset.bmChip;
          render();
        });
      });
      bodyEl.querySelector("#bm-fav-act").addEventListener("change", (e) => {
        metaState.favoriteAction = e.target.value;
      });
      bodyEl.querySelector("#bm-reset-page").addEventListener("change", (e) => {
        metaState.resetPage = e.target.checked;
      });
      bodyEl.querySelector("#bm-rename-mode").addEventListener("change", (e) => {
        metaState.renameMode = e.target.value;
        render();
      });

      const bindPreviewInput = (sel, key, rerenderPreviewOnly = true) => {
        const el = bodyEl.querySelector(sel);
        if (!el) return;
        el.addEventListener("input", (e) => {
          metaState[key] = e.target.value;
          if (rerenderPreviewOnly) {
            const previewEl = bodyEl.querySelector("#bm-rename-preview");
            if (previewEl) {
              previewEl.outerHTML = renderRenamePreview();
            }
          }
        });
      };
      bindPreviewInput("#bm-seq-prefix", "seqPrefix");
      bindPreviewInput("#bm-seq-start", "startNum");
      bindPreviewInput("#bm-seq-suffix", "seqSuffix");
      bindPreviewInput("#bm-prefix", "prefix");
      bindPreviewInput("#bm-suffix", "suffix");
      bindPreviewInput("#bm-find", "find");
      bindPreviewInput("#bm-replace", "replaceWith");

      const padSel = bodyEl.querySelector("#bm-seq-pad");
      if (padSel) {
        padSel.addEventListener("change", (e) => {
          metaState.padWidth = e.target.value;
          render();
        });
      }
    } else {
      bodyEl.querySelector("#bs-mode").addEventListener("change", (e) => {
        secState.mode = e.target.value;
        errorMsg = "";
        render();
      });
      const curPw = bodyEl.querySelector("#bs-cur-pw");
      if (curPw) {
        curPw.addEventListener("input", (e) => {
          secState.currentPassword = e.target.value;
        });
      }
      const updateBulkAesWarn = () => {
        const warnEl = bodyEl.querySelector("#bs-aes128-warn");
        if (!warnEl) return;
        const hasNonAscii = /[^\x20-\x7E]/.test(
          (secState.userPassword || "") + (secState.sameOwnerPassword ? "" : secState.ownerPassword || "")
        );
        warnEl.classList.toggle("hidden", !(secState.keyLength === "128" && hasNonAscii));
      };
      const showPw = bodyEl.querySelector("#bs-show-pw");
      if (showPw) {
        showPw.addEventListener("change", (e) => {
          secState.showPasswords = e.target.checked;
          const nextType = secState.showPasswords ? "text" : "password";
          bodyEl.querySelectorAll("[data-pw-field]").forEach((inp) => {
            inp.type = nextType;
          });
        });
      }
      const uPw = bodyEl.querySelector("#bs-user-pw");
      if (uPw) {
        uPw.addEventListener("input", (e) => {
          secState.userPassword = e.target.value;
          updateBulkAesWarn();
        });
      }
      const uPwC = bodyEl.querySelector("#bs-user-pw-confirm");
      if (uPwC) {
        uPwC.addEventListener("input", (e) => {
          secState.userPasswordConfirm = e.target.value;
        });
      }
      const sameOwner = bodyEl.querySelector("#bs-same-owner");
      if (sameOwner) {
        sameOwner.addEventListener("change", (e) => {
          secState.sameOwnerPassword = e.target.checked;
          render();
        });
      }
      const oPw = bodyEl.querySelector("#bs-owner-pw");
      if (oPw) {
        oPw.addEventListener("input", (e) => {
          secState.ownerPassword = e.target.value;
          updateBulkAesWarn();
        });
      }
      const oPwC = bodyEl.querySelector("#bs-owner-pw-confirm");
      if (oPwC) {
        oPwC.addEventListener("input", (e) => {
          secState.ownerPasswordConfirm = e.target.value;
        });
      }
      const keyLen = bodyEl.querySelector("#bs-keylen");
      if (keyLen) {
        keyLen.addEventListener("change", (e) => {
          secState.keyLength = e.target.value;
          updateBulkAesWarn();
        });
      }
      const printSel = bodyEl.querySelector("#bs-print");
      if (printSel) printSel.addEventListener("change", (e) => (secState.print = e.target.value));
      const extCb = bodyEl.querySelector("#bs-extract");
      if (extCb) extCb.addEventListener("change", (e) => (secState.extract = e.target.checked));
      const modSel = bodyEl.querySelector("#bs-modify");
      if (modSel) modSel.addEventListener("change", (e) => (secState.modify = e.target.value));
      const accCb = bodyEl.querySelector("#bs-access");
      if (accCb) accCb.addEventListener("change", (e) => (secState.accessibility = e.target.checked));
    }

    footerEl.querySelector("#bulk-cancel-btn").addEventListener("click", close);
    footerEl.querySelector("#bulk-apply-btn").addEventListener("click", handleApply);
  }

  function renderProgressView(done, total, currentName) {
    const pct = Math.round((done / Math.max(1, total)) * 100);
    bodyEl.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px;padding:18px 4px;">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="spinner" style="width:20px;height:20px;"></div>
          <strong>一括処理を実行中...</strong>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:600;">
          <span>${done} / ${total} 冊</span>
          <span>${pct}%</span>
        </div>
        <div class="progress-bar-outer">
          <div class="progress-bar-inner" style="width:${pct}%;"></div>
        </div>
        <div style="font-size:12.5px;color:var(--text-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          ${escapeHtml(currentName || "")}
        </div>
      </div>
    `;
    footerEl.innerHTML = `<span style="font-size:12.5px;color:var(--text-tertiary);">処理が完了するまで画面を閉じないでください</span>`;
  }

  async function handleApply() {
    errorMsg = "";

    if (activeTab === "meta") {
      if (metaState.seriesAction === "set" && !metaState.seriesName.trim()) {
        errorMsg = "移動先のシリーズ名を入力してください。";
        render();
        return;
      }

      const updates = docs.map((d, idx) => {
        const patch = {};
        if (metaState.seriesAction === "set") patch.series = metaState.seriesName.trim();
        else if (metaState.seriesAction === "clear") patch.series = "";

        if (metaState.favoriteAction === "on") patch.favorite = true;
        else if (metaState.favoriteAction === "off") patch.favorite = false;

        if (metaState.resetPage) patch.lastPage = 1;

        if (metaState.renameMode !== "none") {
          const nextName = computeRenamedName(
            d.name,
            idx,
            docs.length,
            {
              mode: metaState.renameMode,
              prefix: metaState.prefix,
              suffix: metaState.suffix,
              find: metaState.find,
              replaceWith: metaState.replaceWith,
              seqPrefix: metaState.seqPrefix,
              seqSuffix: metaState.seqSuffix,
              startNum: metaState.startNum,
              padWidth: metaState.padWidth,
            },
            metaState.seriesAction === "set" ? metaState.seriesName : d.series
          );
          if (nextName && nextName !== d.name) patch.name = nextName;
        }
        return { id: d.id, patch };
      });

      const changed = updates.filter((u) => Object.keys(u.patch).length > 0);
      if (!changed.length) {
        errorMsg = "変更する項目を1つ以上設定してください。";
        render();
        return;
      }

      busy = true;
      renderProgressView(0, changed.length, "メタデータを更新中...");
      try {
        await onApplyMetadata(changed);
        busy = false;
        close();
        await onComplete?.(`${changed.length} 冊を一括編集しました`);
      } catch (err) {
        busy = false;
        errorMsg = err?.message || "一括編集に失敗しました。";
        render();
      }
      return;
    }

    // Batch PDF Security via qpdf-wasm
    if (secState.mode === "encrypt") {
      const effectiveOwner = secState.sameOwnerPassword
        ? secState.userPassword
        : secState.ownerPassword;
      if (!secState.userPassword && !effectiveOwner) {
        errorMsg = "閲覧パスワードまたは権限パスワードを入力してください。";
        render();
        return;
      }
      if (secState.userPassword !== secState.userPasswordConfirm) {
        errorMsg = "閲覧パスワードと確認用パスワードが一致しません。";
        render();
        return;
      }
      if (!secState.sameOwnerPassword && secState.ownerPassword !== secState.ownerPasswordConfirm) {
        errorMsg = "権限パスワードと確認用パスワードが一致しません。";
        render();
        return;
      }
    } else if (!secState.currentPassword) {
      errorMsg = "セキュリティを一括解除するには現在のパスワードを入力してください。";
      render();
      return;
    }

    busy = true;
    let okCount = 0;
    let skipCount = 0;
    let failCount = 0;
    const errors = [];

    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      renderProgressView(i, docs.length, doc.name);
      try {
        const bytes = await getBytesForDoc(doc.id);
        if (!bytes) {
          failCount++;
          continue;
        }
        if (secState.mode === "decrypt") {
          if (!doc.encrypted) {
            skipCount++;
            continue;
          }
          const res = await decryptPdf(bytes, secState.currentPassword);
          await onApplySecurityOne(doc, res.bytes, false, "");
          okCount++;
        } else {
          const effectiveOwner = secState.sameOwnerPassword
            ? secState.userPassword
            : secState.ownerPassword || secState.userPassword;
          const res = await encryptPdf(bytes, {
            currentPassword: doc.encrypted ? secState.currentPassword : "",
            userPassword: secState.userPassword,
            ownerPassword: effectiveOwner,
            keyLength: Number(secState.keyLength),
            permissions: {
              print: secState.print,
              extract: secState.extract,
              modify: secState.modify,
              accessibility: secState.accessibility,
            },
          });
          await onApplySecurityOne(
            doc,
            res.bytes,
            true,
            secState.userPassword || effectiveOwner
          );
          okCount++;
        }
      } catch (err) {
        failCount++;
        errors.push(`${doc.name}: ${err?.message || "失敗"}`);
      }
      renderProgressView(i + 1, docs.length, doc.name);
    }

    busy = false;

    let summary = `${okCount} 冊のセキュリティを一括更新しました`;
    if (skipCount > 0) summary += `（保護なし ${skipCount} 冊スキップ）`;
    if (failCount > 0) summary += `（${failCount} 冊失敗）`;

    if (errors.length) {
      // Show detailed error list in-modal so iPad users can inspect which files failed and why
      bodyEl.innerHTML = `
        <div class="status-banner ${okCount > 0 ? "warning" : "danger"}">
          <span>${escapeHtml(summary)}</span>
        </div>
        <div class="ios-group">
          <div class="ios-group-title">失敗したファイルの詳細（${errors.length} 件）</div>
          <div class="ios-group-card">
            ${errors
              .map(
                (msg) => `
              <div class="ios-row vertical" style="gap:2px;">
                <span style="font-size:13px;color:var(--danger);word-break:break-word;">${escapeHtml(msg)}</span>
              </div>
            `
              )
              .join("")}
          </div>
        </div>
      `;
      footerEl.innerHTML = `<button type="button" class="primary-btn" id="bulk-err-done">閉じる</button>`;
      footerEl.querySelector("#bulk-err-done").addEventListener("click", close);
      await onComplete?.(summary, okCount === 0 ? "error" : "info");
      return;
    }

    close();
    await onComplete?.(summary, "info");
  }

  render();
}
