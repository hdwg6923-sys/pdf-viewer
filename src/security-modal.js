// iOS-style PDF Security Settings Sheet (100% Local via qpdf-wasm Web Worker)

import { inspectPdfSecurity, encryptPdf, decryptPdf } from "./qpdf-client.js";
import { ICONS } from "./icons.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function labelPrint(val) {
  if (val === "full") return "許可（高解像度）";
  if (val === "low") return "低解像度のみ";
  return "禁止";
}

function labelModify(val) {
  switch (val) {
    case "all":
      return "すべて許可";
    case "annotate":
      return "注釈・フォームのみ";
    case "form":
      return "フォーム入力のみ";
    case "assembly":
      return "ページ構成のみ";
    default:
      return "禁止";
  }
}

export async function openSecurityModal({
  docMeta,
  bytes,
  sessionPassword = "",
  onApply, // ({ bytes, encrypted, newOpenPassword, mode: 'overwrite'|'copy'|'export' }) => Promise<void>
}) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  backdrop.innerHTML = `
    <div class="modal-sheet" role="dialog" aria-modal="true" aria-labelledby="sec-modal-title">
      <div class="modal-header">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span style="color:var(--accent);display:inline-flex;width:20px;height:20px;">${ICONS.shieldLock}</span>
          <h2 id="sec-modal-title">PDFセキュリティ設定</h2>
        </div>
        <button class="icon-btn subtle" id="sec-close-btn" aria-label="閉じる">${ICONS.close}</button>
      </div>
      <div class="modal-body" id="sec-body">
        <div style="display:flex;align-items:center;justify-content:center;gap:12px;padding:32px 0;">
          <div class="spinner"></div>
          <span style="color:var(--text-secondary);">現在のセキュリティ状態を解析中...</span>
        </div>
      </div>
      <div class="modal-footer" id="sec-footer">
        <button class="secondary-btn" id="sec-cancel-btn">キャンセル</button>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);

  let busy = false;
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
  backdrop.querySelector("#sec-close-btn").addEventListener("click", close);
  backdrop.querySelector("#sec-cancel-btn").addEventListener("click", close);

  const bodyEl = backdrop.querySelector("#sec-body");
  const footerEl = backdrop.querySelector("#sec-footer");

  let info;
  try {
    info = await inspectPdfSecurity(bytes, sessionPassword);
  } catch (err) {
    bodyEl.innerHTML = `
      <div class="status-banner danger">
        <span>セキュリティ情報の読み取りに失敗しました: ${escapeHtml(err.message)}</span>
      </div>
    `;
    return;
  }

  let activeTab = "protect"; // protect | decrypt
  let errorMsg = "";

  // If the session password only matched the user password (not owner), don't pre-fill it
  const isUserOnlyPassword = Boolean(info.encrypted && info.passwordMode === "user");

  const formState = {
    currentPassword: isUserOnlyPassword ? "" : sessionPassword || "",
    userPassword: "",
    userPasswordConfirm: "",
    sameOwnerPassword: true,
    ownerPassword: "",
    ownerPasswordConfirm: "",
    showPasswords: false,
    keyLength: "256",
    print: info.permissions?.print || "full",
    extract: info.permissions ? info.permissions.extract !== false : true,
    accessibility: info.permissions ? info.permissions.accessibility !== false : true,
    modify: info.permissions?.modify || "all",
    saveTarget: info.encrypted ? "overwrite" : "copy", // default to copy on fresh encrypt to avoid accidental lockout
  };

  function renderForm() {
    const isEncrypted = Boolean(info.encrypted);
    const needCurrentPw = isEncrypted;
    const pwType = formState.showPasswords ? "text" : "password";

    bodyEl.innerHTML = `
      <div class="ios-group">
        <div class="ios-group-title">現在の状態 — ${escapeHtml(docMeta.name)}</div>
        <div class="ios-group-card">
          <div class="security-status-grid">
            <div class="security-stat">
              <span class="security-stat-k">暗号化</span>
              <span class="security-stat-v" style="color:${isEncrypted ? "var(--warning)" : "var(--success)"}">
                ${isEncrypted ? escapeHtml(info.algorithm || "保護あり") : "保護なし"}
              </span>
            </div>
            <div class="security-stat">
              <span class="security-stat-k">閲覧パスワード</span>
              <span class="security-stat-v">
                ${!isEncrypted ? "なし" : info.requiresOpenPassword || info.passwordRequired ? "あり（開く際に必須）" : "なし（権限のみ制限）"}
              </span>
            </div>
            ${
              isEncrypted && !info.passwordRequired
                ? `
            <div class="security-stat">
              <span class="security-stat-k">印刷</span>
              <span class="security-stat-v">${labelPrint(info.permissions?.print)}</span>
            </div>
            <div class="security-stat">
              <span class="security-stat-k">コピー / 編集</span>
              <span class="security-stat-v">${info.permissions?.extract ? "コピー可" : "コピー禁止"} ・ ${labelModify(info.permissions?.modify)}</span>
            </div>`
                : ""
            }
          </div>
        </div>
      </div>

      ${
        isEncrypted
          ? `
        <div class="segmented" style="width:100%;">
          <button type="button" data-sec-tab="protect" class="${activeTab === "protect" ? "active" : ""}">パスワード・権限を変更</button>
          <button type="button" data-sec-tab="decrypt" class="${activeTab === "decrypt" ? "active" : ""}">セキュリティを解除</button>
        </div>`
          : ""
      }

      ${
        errorMsg
          ? `<div class="status-banner danger"><span>${escapeHtml(errorMsg)}</span></div>`
          : ""
      }

      <div class="ios-group">
        <div class="ios-group-card">
          <div class="ios-row">
            <div class="ios-row-label">入力中のパスワードを表示する</div>
            <label class="ios-switch">
              <input id="sec-show-pw" type="checkbox" ${formState.showPasswords ? "checked" : ""} />
              <span class="ios-switch-slider"></span>
            </label>
          </div>
        </div>
      </div>

      ${
        needCurrentPw
          ? `
        <div class="ios-group">
          <div class="ios-group-title">現在のパスワード確認（必須）</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <label class="ios-row-label" for="sec-current-pw">現在の権限パスワード（閲覧用と同じ場合はそのパスワード）</label>
              <input id="sec-current-pw" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="off"
                placeholder="現在の権限パスワードを入力" value="${escapeHtml(formState.currentPassword)}" />
              <span class="ios-row-desc">${
                isUserOnlyPassword
                  ? '<strong style="color:var(--warning);">このPDFは閲覧用と権限用でパスワードが異なります。設定変更・解除には「権限パスワード」を入力してください。</strong>'
                  : "閲覧パスワードと権限パスワードが別々のPDFでは、設定変更・解除に権限パスワードが必要です。"
              }</span>
            </div>
          </div>
        </div>`
          : ""
      }

      ${
        activeTab === "protect"
          ? `
        <div class="ios-group">
          <div class="ios-group-title">新しいパスワード設定</div>
          <div class="ios-group-card">
            <div class="ios-row vertical">
              <label class="ios-row-label" for="sec-user-pw">閲覧パスワード（PDFを開く際に必要）</label>
              <input id="sec-user-pw" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                placeholder="空欄にするとパスワードなしで閲覧可能（権限のみ制限）" value="${escapeHtml(formState.userPassword)}" />
            </div>
            <div class="ios-row vertical">
              <label class="ios-row-label" for="sec-user-pw-confirm">閲覧パスワード（確認用・再入力）</label>
              <input id="sec-user-pw-confirm" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                placeholder="誤入力防止のためもう一度入力" value="${escapeHtml(formState.userPasswordConfirm)}" />
            </div>
            <div class="ios-row">
              <div>
                <div class="ios-row-label">権限パスワードを閲覧パスワードと同じにする</div>
                <div class="ios-row-desc">別々に設定したい場合はオフにしてください</div>
              </div>
              <label class="ios-switch">
                <input id="sec-same-owner" type="checkbox" ${formState.sameOwnerPassword ? "checked" : ""} />
                <span class="ios-switch-slider"></span>
              </label>
            </div>
            ${
              !formState.sameOwnerPassword
                ? `
            <div class="ios-row vertical">
              <label class="ios-row-label" for="sec-owner-pw">権限パスワード（設定変更・解除用）</label>
              <input id="sec-owner-pw" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                placeholder="権限管理用のパスワードを入力" value="${escapeHtml(formState.ownerPassword)}" />
            </div>
            <div class="ios-row vertical">
              <label class="ios-row-label" for="sec-owner-pw-confirm">権限パスワード（確認用・再入力）</label>
              <input id="sec-owner-pw-confirm" class="ios-input" data-pw-field="1" type="${pwType}" autocomplete="new-password"
                placeholder="誤入力防止のためもう一度入力" value="${escapeHtml(formState.ownerPasswordConfirm)}" />
            </div>`
                : ""
            }
            <div class="ios-row">
              <div>
                <div class="ios-row-label">暗号化方式</div>
                <div class="ios-row-desc">標準は高強度の AES-256 です</div>
              </div>
              <select id="sec-keylen" class="ios-select">
                <option value="256" ${formState.keyLength === "256" ? "selected" : ""}>AES-256（推奨）</option>
                <option value="128" ${formState.keyLength === "128" ? "selected" : ""}>AES-128（互換重視）</option>
              </select>
            </div>
            <div id="sec-aes128-warn" class="ios-row ${formState.keyLength === "128" && /[^\x20-\x7E]/.test(formState.userPassword + formState.ownerPassword) ? "" : "hidden"}" style="background:var(--warning-soft);font-size:12.5px;">
              <span>AES-128 は日本語など非ASCII文字のパスワードで他アプリと互換性が出ない場合があります。AES-256 の利用をおすすめします。</span>
            </div>
          </div>
        </div>

        <div class="ios-group">
          <div class="ios-group-title">操作権限の設定</div>
          <div class="ios-group-card">
            <div class="ios-row">
              <div class="ios-row-label">印刷の許可</div>
              <select id="sec-print" class="ios-select">
                <option value="full" ${formState.print === "full" ? "selected" : ""}>許可（高解像度）</option>
                <option value="low" ${formState.print === "low" ? "selected" : ""}>低解像度のみ</option>
                <option value="none" ${formState.print === "none" ? "selected" : ""}>印刷禁止</option>
              </select>
            </div>
            <div class="ios-row">
              <div>
                <div class="ios-row-label">テキスト・画像のコピー</div>
                <div class="ios-row-desc">本文テキストの選択コピーや画像抽出</div>
              </div>
              <label class="ios-switch">
                <input id="sec-extract" type="checkbox" ${formState.extract ? "checked" : ""} />
                <span class="ios-switch-slider"></span>
              </label>
            </div>
            <div class="ios-row">
              <div class="ios-row-label">文書の編集・変更</div>
              <select id="sec-modify" class="ios-select">
                <option value="all" ${formState.modify === "all" ? "selected" : ""}>すべて許可</option>
                <option value="annotate" ${formState.modify === "annotate" ? "selected" : ""}>注釈・フォームのみ</option>
                <option value="form" ${formState.modify === "form" ? "selected" : ""}>フォーム入力のみ</option>
                <option value="assembly" ${formState.modify === "assembly" ? "selected" : ""}>ページ挿入・削除のみ</option>
                <option value="none" ${formState.modify === "none" ? "selected" : ""}>編集禁止</option>
              </select>
            </div>
            <div class="ios-row">
              <div>
                <div class="ios-row-label">読み上げ（アクセシビリティ）</div>
                <div class="ios-row-desc">スクリーンリーダーによるテキスト読み上げ</div>
              </div>
              <label class="ios-switch">
                <input id="sec-access" type="checkbox" ${formState.accessibility ? "checked" : ""} />
                <span class="ios-switch-slider"></span>
              </label>
            </div>
          </div>
        </div>`
          : `
        <div class="status-banner warning">
          <span>暗号化とパスワード保護をすべて解除し、パスワードなしで開ける通常のPDFに変換します。</span>
        </div>`
      }

      <div class="ios-group">
        <div class="ios-group-title">保存方法</div>
        <div class="ios-group-card">
          <div class="ios-row">
            <div class="ios-row-label">変更後の出力先</div>
            <select id="sec-target" class="ios-select">
              <option value="overwrite" ${formState.saveTarget === "overwrite" ? "selected" : ""}>このファイルを上書き保存</option>
              <option value="copy" ${formState.saveTarget === "copy" ? "selected" : ""}>別名コピーをライブラリに保存</option>
              <option value="export" ${formState.saveTarget === "export" ? "selected" : ""}>ファイルとして書き出しのみ</option>
            </select>
          </div>
        </div>
      </div>

      <div class="status-banner info" style="font-size:12px;">
        <span>すべての暗号化・復号処理は端末内（qpdf WebAssembly）で実行され、PDFやパスワードが外部サーバーへ送信されることはありません。</span>
      </div>
    `;

    footerEl.innerHTML = `
      <button class="secondary-btn" id="sec-cancel-btn" ${busy ? "disabled" : ""}>キャンセル</button>
      <button class="primary-btn ${activeTab === "decrypt" ? "danger" : ""}" id="sec-submit-btn" ${busy ? "disabled" : ""}>
        ${busy ? '<div class="spinner" style="width:16px;height:16px;border-width:2px;border-top-color:#fff;"></div> 処理中...' : activeTab === "decrypt" ? "セキュリティを解除して保存" : "セキュリティ設定を適用"}
      </button>
    `;

    // Bind events
    bodyEl.querySelectorAll("[data-sec-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.secTab;
        errorMsg = "";
        renderForm();
      });
    });

    const curPwInput = bodyEl.querySelector("#sec-current-pw");
    if (curPwInput) {
      curPwInput.addEventListener("input", (e) => {
        formState.currentPassword = e.target.value;
      });
    }

    const updateAes128Warn = () => {
      const warnEl = bodyEl.querySelector("#sec-aes128-warn");
      if (!warnEl) return;
      const hasNonAscii = /[^\x20-\x7E]/.test(
        (formState.userPassword || "") + (formState.sameOwnerPassword ? "" : formState.ownerPassword || "")
      );
      warnEl.classList.toggle("hidden", !(formState.keyLength === "128" && hasNonAscii));
    };

    const showPwCb = bodyEl.querySelector("#sec-show-pw");
    if (showPwCb) {
      showPwCb.addEventListener("change", (e) => {
        formState.showPasswords = e.target.checked;
        const nextType = formState.showPasswords ? "text" : "password";
        bodyEl.querySelectorAll("[data-pw-field]").forEach((inp) => {
          inp.type = nextType;
        });
      });
    }

    const userPwInput = bodyEl.querySelector("#sec-user-pw");
    if (userPwInput) {
      userPwInput.addEventListener("input", (e) => {
        formState.userPassword = e.target.value;
        updateAes128Warn();
      });
    }

    const userPwConfirmInput = bodyEl.querySelector("#sec-user-pw-confirm");
    if (userPwConfirmInput) {
      userPwConfirmInput.addEventListener("input", (e) => {
        formState.userPasswordConfirm = e.target.value;
      });
    }

    const sameOwnerCb = bodyEl.querySelector("#sec-same-owner");
    if (sameOwnerCb) {
      sameOwnerCb.addEventListener("change", (e) => {
        formState.sameOwnerPassword = e.target.checked;
        renderForm();
      });
    }

    const ownerPwInput = bodyEl.querySelector("#sec-owner-pw");
    if (ownerPwInput) {
      ownerPwInput.addEventListener("input", (e) => {
        formState.ownerPassword = e.target.value;
        updateAes128Warn();
      });
    }

    const ownerPwConfirmInput = bodyEl.querySelector("#sec-owner-pw-confirm");
    if (ownerPwConfirmInput) {
      ownerPwConfirmInput.addEventListener("input", (e) => {
        formState.ownerPasswordConfirm = e.target.value;
      });
    }

    const keyLenSel = bodyEl.querySelector("#sec-keylen");
    if (keyLenSel) {
      keyLenSel.addEventListener("change", (e) => {
        formState.keyLength = e.target.value;
        updateAes128Warn();
      });
    }

    const printSel = bodyEl.querySelector("#sec-print");
    if (printSel) {
      printSel.addEventListener("change", (e) => {
        formState.print = e.target.value;
      });
    }

    const extractCb = bodyEl.querySelector("#sec-extract");
    if (extractCb) {
      extractCb.addEventListener("change", (e) => {
        formState.extract = e.target.checked;
      });
    }

    const modifySel = bodyEl.querySelector("#sec-modify");
    if (modifySel) {
      modifySel.addEventListener("change", (e) => {
        formState.modify = e.target.value;
      });
    }

    const accessCb = bodyEl.querySelector("#sec-access");
    if (accessCb) {
      accessCb.addEventListener("change", (e) => {
        formState.accessibility = e.target.checked;
      });
    }

    const targetSel = bodyEl.querySelector("#sec-target");
    if (targetSel) {
      targetSel.addEventListener("change", (e) => {
        formState.saveTarget = e.target.value;
      });
    }

    footerEl.querySelector("#sec-cancel-btn").addEventListener("click", close);
    footerEl.querySelector("#sec-submit-btn").addEventListener("click", handleSubmit);
  }

  async function handleSubmit() {
    errorMsg = "";
    const isEncrypted = Boolean(info.encrypted);

    if (isEncrypted && !formState.currentPassword) {
      errorMsg = "現在のパスワードを入力してください。";
      renderForm();
      return;
    }

    if (activeTab === "protect") {
      const effectiveOwner = formState.sameOwnerPassword
        ? formState.userPassword
        : formState.ownerPassword;
      if (!formState.userPassword && !effectiveOwner) {
        errorMsg = "閲覧パスワード、または権限パスワード（スイッチをオフにして設定）を入力してください。";
        renderForm();
        return;
      }
      if (formState.userPassword !== formState.userPasswordConfirm) {
        errorMsg = "閲覧パスワードと確認用パスワードが一致しません。";
        renderForm();
        return;
      }
      if (!formState.sameOwnerPassword && formState.ownerPassword !== formState.ownerPasswordConfirm) {
        errorMsg = "権限パスワードと確認用パスワードが一致しません。";
        renderForm();
        return;
      }
    }

    busy = true;
    renderForm();

    try {
      if (activeTab === "decrypt") {
        const res = await decryptPdf(bytes, formState.currentPassword);
        await onApply({
          bytes: res.bytes,
          encrypted: false,
          newOpenPassword: "",
          mode: formState.saveTarget,
        });
        close();
      } else {
        const effectiveOwner = formState.sameOwnerPassword
          ? formState.userPassword
          : formState.ownerPassword || formState.userPassword;
        const res = await encryptPdf(bytes, {
          currentPassword: formState.currentPassword,
          userPassword: formState.userPassword,
          ownerPassword: effectiveOwner,
          keyLength: Number(formState.keyLength),
          permissions: {
            print: formState.print,
            extract: formState.extract,
            modify: formState.modify,
            accessibility: formState.accessibility,
          },
        });
        await onApply({
          bytes: res.bytes,
          encrypted: true,
          newOpenPassword: formState.userPassword || effectiveOwner,
          mode: formState.saveTarget,
        });
        close();
      }
    } catch (err) {
      busy = false;
      errorMsg = err?.message || "処理に失敗しました。";
      renderForm();
    }
  }

  renderForm();
}
