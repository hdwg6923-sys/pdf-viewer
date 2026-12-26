// Promise-based client for qpdf.worker.js (100% local WebAssembly PDF security engine)

let worker = null;
let seq = 1;
const pending = new Map();

function getWorker() {
  if (!worker) {
    worker = new Worker("./src/qpdf.worker.js");
    worker.onmessage = (event) => {
      const { id, ok, result, error } = event.data;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || "qpdf worker error"));
    };
    worker.onerror = (err) => {
      for (const [, entry] of pending) {
        entry.reject(new Error(err.message || "Worker crashed"));
      }
      pending.clear();
      worker = null;
    };
  }
  return worker;
}

function send(action, payload, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        if (worker) {
          worker.terminate();
          worker = null;
        }
        reject(new Error("PDFセキュリティ処理がタイムアウトしました。ファイルが大きすぎるか、一時的なエラーが発生しました。"));
      }
    }, timeoutMs);

    pending.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    // Copy bytes so caller keeps its own buffer intact
    const copy = new Uint8Array(payload.bytes);
    getWorker().postMessage(
      { id, action, payload: { ...payload, bytes: copy } },
      [copy.buffer]
    );
  });
}

export async function inspectPdfSecurity(bytes, password = "") {
  return send("inspect", { bytes, password });
}

export async function encryptPdf(bytes, options) {
  return send("encrypt", { bytes, ...options });
}

export async function decryptPdf(bytes, currentPassword) {
  return send("decrypt", { bytes, currentPassword });
}
