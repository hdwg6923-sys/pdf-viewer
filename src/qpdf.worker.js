/* Classic Web Worker running @neslinesli93/qpdf-wasm completely offline */
/* global importScripts, Module */

importScripts("../vendor/qpdf/qpdf.js");

const WASM_URL = new URL("../vendor/qpdf/qpdf.wasm", self.location.href).href;

// Serialize qpdf calls inside the worker so console.log/error interception never interleaves
let opQueue = Promise.resolve();

async function runQpdf(args, inputBytes, expectOutput = false) {
  const stdout = [];
  const stderr = [];

  // Note: vendor/qpdf/qpdf.js binds console.log and console.error inside Module(...)
  // and ignores Module.print / Module.printErr, so we intercept console during each run.
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts) => stdout.push(parts.map(String).join(" "));
  console.error = (...parts) => stderr.push(parts.map(String).join(" "));

  try {
    const qpdf = await Module({
      locateFile: (path) => (path.endsWith(".wasm") ? WASM_URL : path),
      noInitialRun: true,
    });

    const inPath = "/input.pdf";
    const outPath = "/output.pdf";
    qpdf.FS.writeFile(inPath, inputBytes);

    let exitCode = 0;
    try {
      // Pass a fresh copy of args because qpdf.js unshifts argv[0] in place
      exitCode = qpdf.callMain([...args]);
    } catch (err) {
      if (typeof err === "object" && err && typeof err.status === "number") {
        exitCode = err.status;
      } else {
        stderr.push(String(err?.message || err));
        exitCode = 2;
      }
    }

    let outputBytes = null;
    if (expectOutput && (exitCode === 0 || exitCode === 3)) {
      // qpdf exit code 3 = succeeded with warnings
      try {
        outputBytes = new Uint8Array(qpdf.FS.readFile(outPath));
      } catch {
        outputBytes = null;
      }
    }

    try {
      qpdf.FS.unlink(inPath);
    } catch {
      // ignore
    }
    try {
      qpdf.FS.unlink(outPath);
    } catch {
      // ignore
    }

    return {
      exitCode,
      stdout: stdout.join("\n"),
      stderr: stderr.join("\n"),
      outputBytes,
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function parseEncryptionOutput(stdout, stderr, exitCode) {
  const combined = `${stdout}\n${stderr}`;

  if (/invalid password/i.test(combined)) {
    return {
      encrypted: true,
      passwordRequired: true,
      invalidPassword: true,
      passwordMode: "none",
      raw: combined.trim(),
    };
  }

  if (/File is not encrypted/i.test(stdout)) {
    return {
      encrypted: false,
      passwordRequired: false,
      invalidPassword: false,
      passwordMode: "none",
      algorithm: "暗号化なし",
      permissions: {
        print: "full",
        extract: true,
        accessibility: true,
        modify: "all",
      },
      raw: stdout.trim(),
    };
  }

  const getField = (regex) => {
    const m = stdout.match(regex);
    return m ? m[1].trim() : null;
  };

  const rVal = getField(/^R\s*=\s*(\d+)/m);
  const streamMethod = getField(/stream encryption method:\s*(.+)$/m);
  const userPwLine = getField(/^User password\s*=\s*(.*)$/m);

  let algorithm = streamMethod || (rVal ? `R${rVal}` : "暗号化あり");
  if (/AESv3/i.test(algorithm) || rVal === "6") algorithm = "AES-256 (R6)";
  else if (/AESv2/i.test(algorithm) || rVal === "4") algorithm = "AES-128 (R4)";
  else if (/RC4/i.test(algorithm) || rVal === "3") algorithm = "RC4-128";
  else if (rVal === "2") algorithm = "RC4-40";

  const printHigh = /print high resolution:\s*allowed/i.test(stdout);
  const printLow = /print low resolution:\s*allowed/i.test(stdout);
  const print = printHigh ? "full" : printLow ? "low" : "none";

  const extract = /extract for any purpose:\s*allowed/i.test(stdout);
  const accessibility = /extract for accessibility:\s*allowed/i.test(stdout);

  const modAll = /modify anything:\s*allowed/i.test(stdout);
  const modAnnot = /modify annotations:\s*allowed/i.test(stdout);
  const modForms = /modify forms:\s*allowed/i.test(stdout);
  const modAssembly = /modify document assembly:\s*allowed/i.test(stdout);

  let modify = "none";
  if (modAll) modify = "all";
  else if (modAnnot) modify = "annotate";
  else if (modForms) modify = "form";
  else if (modAssembly) modify = "assembly";

  // Detect password mode using user password match or owner probe
  // Note: If qpdf printed "User password = <something>", the supplied password was the owner password!
  // (In R<=4 qpdf recovers user password when owner password is provided; in R>=5 it prints "password mode" only via --show-password-mode)
  return {
    encrypted: true,
    passwordRequired: false,
    invalidPassword: false,
    rVersion: rVal ? Number(rVal) : null,
    algorithm,
    hasUserPassword: userPwLine !== null ? userPwLine.length > 0 : null,
    permissions: {
      print,
      extract,
      accessibility,
      modify,
    },
    exitCode,
    raw: stdout.trim(),
  };
}

async function getPasswordMode(inputBytes, password, { checkRequiresOpen = true } = {}) {
  // Primary path: structured JSON output from qpdf (`--json --json-key=encrypt`)
  const jsonArgs = [];
  if (password) jsonArgs.push(`--password=${password}`);
  jsonArgs.push("--json", "--json-key=encrypt", "/input.pdf");
  const jsonRes = await runQpdf(jsonArgs, inputBytes, false);

  const combinedErr = `${jsonRes.stdout}\n${jsonRes.stderr}`;
  if (/invalid password/i.test(combinedErr)) {
    return {
      encrypted: true,
      passwordRequired: true,
      invalidPassword: true,
      passwordMode: "none",
      raw: combinedErr.trim(),
    };
  }

  let info = null;
  if (jsonRes.stdout.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(jsonRes.stdout);
      const enc = parsed.encrypt;
      if (enc) {
        if (!enc.encrypted) {
          return {
            encrypted: false,
            passwordRequired: false,
            invalidPassword: false,
            passwordMode: "none",
            algorithm: "暗号化なし",
            permissions: {
              print: "full",
              extract: true,
              accessibility: true,
              modify: "all",
            },
          };
        }

        const params = enc.parameters || {};
        const cap = enc.capabilities || {};
        const rVal = params.R ?? null;
        const streamMethod = params.streammethod || "";
        let algorithm = streamMethod || (params.bits ? `${params.bits}-bit` : "暗号化あり");
        if (/AESv3/i.test(streamMethod) || rVal === 6 || params.bits === 256) algorithm = "AES-256 (R6)";
        else if (/AESv2/i.test(streamMethod) || rVal === 4) algorithm = "AES-128 (R4)";
        else if (/RC4/i.test(streamMethod) || rVal === 3) algorithm = "RC4-128";
        else if (rVal === 2) algorithm = "RC4-40";

        const print = cap.printhigh ? "full" : cap.printlow ? "low" : "none";
        let modify = "none";
        if (cap.modify) modify = "all";
        else if (cap.modifyannotations) modify = "annotate";
        else if (cap.modifyforms) modify = "form";
        else if (cap.modifyassembly) modify = "assembly";

        const passwordMode = enc.ownerpasswordmatched
          ? "owner"
          : enc.userpasswordmatched
          ? "user"
          : "none";

        info = {
          encrypted: true,
          passwordRequired: false,
          invalidPassword: false,
          rVersion: rVal,
          algorithm,
          passwordMode,
          ownerMatched: Boolean(enc.ownerpasswordmatched),
          userMatched: Boolean(enc.userpasswordmatched),
          permissions: {
            print,
            extract: cap.extract !== false,
            accessibility: cap.accessibility !== false,
            modify,
          },
        };
      }
    } catch {
      info = null;
    }
  }

  // Fallback to --show-encryption text parser
  if (!info) {
    const args = [];
    if (password) args.push(`--password=${password}`);
    args.push("--show-encryption", "/input.pdf");
    const encRes = await runQpdf(args, inputBytes, false);
    info = parseEncryptionOutput(encRes.stdout, encRes.stderr, encRes.exitCode);
    if (!info.encrypted || info.invalidPassword) {
      return info;
    }
  }

  // Check whether opening the PDF requires a non-empty user password (only needed for inspect UI)
  if (checkRequiresOpen) {
    if (!password) {
      // Opened cleanly with empty password -> no open password required
      info.requiresOpenPassword = false;
    } else {
      const noPwRes = await runQpdf(["--show-encryption", "/input.pdf"], inputBytes, false);
      info.requiresOpenPassword = /invalid password/i.test(
        `${noPwRes.stdout}\n${noPwRes.stderr}`
      );
    }
  }
  if (!info.passwordMode) {
    info.passwordMode = !info.requiresOpenPassword && !password ? "user" : "owner";
  }

  return info;
}

async function handleMessage(event) {
  const { id, action, payload } = event.data;
  try {
    const inputBytes =
      payload.bytes instanceof Uint8Array ? payload.bytes : new Uint8Array(payload.bytes);

    if (action === "inspect") {
      const info = await getPasswordMode(inputBytes, payload.password || "");
      self.postMessage({ id, ok: true, result: info });
      return;
    }

    if (action === "encrypt") {
      const {
        currentPassword = "",
        userPassword = "",
        ownerPassword = "",
        keyLength = 256,
        permissions = {},
      } = payload;

      // Verify current encryption / password first (legally clean owner check)
      const currentInfo = await getPasswordMode(inputBytes, currentPassword, { checkRequiresOpen: false });
      if (currentInfo.encrypted) {
        if (currentInfo.invalidPassword) {
          throw new Error("現在のパスワードが正しくありません。");
        }
        if (!currentPassword) {
          throw new Error("保護されたPDFの設定を変更するには、現在の権限パスワードの入力が必要です。");
        }
        if (currentInfo.passwordMode === "user") {
          throw new Error("セキュリティ設定を変更するには、閲覧パスワードではなく現在の権限パスワード（オーナーパスワード）を入力してください。");
        }
      }

      const effectiveOwnerPw = ownerPassword || userPassword;
      if (!effectiveOwnerPw) {
        throw new Error("閲覧パスワードまたは権限パスワードのいずれかを入力してください。");
      }

      const args = [];
      if (currentPassword) {
        args.push(`--password=${currentPassword}`);
      }
      if (Number(keyLength) === 128) {
        args.push("--allow-weak-crypto");
      }
      args.push("--encrypt", userPassword, effectiveOwnerPw, String(keyLength));

      if (Number(keyLength) === 128) {
        args.push("--use-aes=y");
      }

      const printVal = permissions.print || "full"; // full | low | none
      const modifyVal = permissions.modify || "all"; // all | annotate | form | assembly | none
      const extractVal = permissions.extract === false ? "n" : "y";
      const accessVal = permissions.accessibility === false ? "n" : "y";

      args.push(`--print=${printVal}`);
      args.push(`--modify=${modifyVal}`);
      args.push(`--extract=${extractVal}`);
      args.push(`--accessibility=${accessVal}`);
      args.push("--", "/input.pdf", "/output.pdf");

      const res = await runQpdf(args, inputBytes, true);
      if (!res.outputBytes) {
        throw new Error(res.stderr || "PDFの暗号化処理に失敗しました。");
      }

      self.postMessage(
        { id, ok: true, result: { bytes: res.outputBytes, warnings: res.stderr } },
        [res.outputBytes.buffer]
      );
      return;
    }

    if (action === "decrypt") {
      const { currentPassword = "" } = payload;

      // Enforce explicit current password verification before decrypting
      const currentInfo = await getPasswordMode(inputBytes, currentPassword, { checkRequiresOpen: false });
      if (!currentInfo.encrypted) {
        throw new Error("このPDFはすでにセキュリティ保護されていません。");
      }
      if (currentInfo.invalidPassword) {
        throw new Error("現在のパスワードが正しくありません。");
      }
      if (!currentPassword) {
        throw new Error("セキュリティを解除するには、現在のパスワードの入力が必要です。");
      }
      if (currentInfo.passwordMode === "user") {
        throw new Error("セキュリティを解除するには、閲覧パスワードではなく現在の権限パスワード（オーナーパスワード）を入力してください。");
      }

      const args = [`--password=${currentPassword}`, "--decrypt", "/input.pdf", "/output.pdf"];
      const res = await runQpdf(args, inputBytes, true);
      if (!res.outputBytes) {
        throw new Error(res.stderr || "セキュリティの解除に失敗しました。");
      }

      self.postMessage(
        { id, ok: true, result: { bytes: res.outputBytes, warnings: res.stderr } },
        [res.outputBytes.buffer]
      );
      return;
    }

    throw new Error(`Unknown action: ${action}`);
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error?.message || String(error),
    });
  }
}

self.onmessage = (event) => {
  opQueue = opQueue.then(() => handleMessage(event));
};
