import { supabase } from "./supabaseClient";
import { diagnosticFetch, flushOcrDiagnostics } from "./diagnostics";
import { readRecovery, writeRecovery, removeRecovery } from "./recoveryStorage";

export interface OcrLine {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  score: number;
  page?: number;
}

// VITE_OCR_URL override, otherwise same-origin /ocr (hosted behind a reverse proxy).
const OCR_BASE: string =
  (import.meta.env.VITE_OCR_URL as string | undefined) ?? window.location.origin;
const OCR_URL: string = `${OCR_BASE}/ocr`;

// The service verifies this token, so a request without one is rejected with
// 401. There is no cache here: the OCR call is a rare, user-initiated action and
// a stale or missing header would surface as a confusing failure.
async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Sign in to use OCR.");
  return { Authorization: `Bearer ${token}` };
}

export class OcrError extends Error {
  constructor(public kind: "timeout" | "unreadable" | "auth" | "busy" | "size" | "service" | "offline" | "connection") {
    super(kind);
  }
}

function responseError(status: number): OcrError {
  return new OcrError([408, 504, 524].includes(status) ? "timeout"
    : status === 422 || status === 400 ? "unreadable"
    : status === 401 || status === 403 ? "auth"
    : status === 429 ? "busy" : status === 413 ? "size" : "service");
}

export function isHeicPhoto(file: File): boolean {
  return /\.(heic|heif|hif)(?:\.mp4)?$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
}

export async function hasHeifHeader(file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const brand = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 16 || brand(4) !== "ftyp") return false;
  const brands = /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/;
  if (brands.test(brand(8))) return true;
  const ftypLength = new DataView(bytes.buffer).getUint32(0);
  for (let offset = 16; offset + 4 <= Math.min(ftypLength, bytes.length); offset += 4) {
    if (brands.test(brand(offset))) return true;
  }
  return false;
}

export function namedHeifPhoto(file: File): File {
  if (/\.(heic|heif|hif)$/i.test(file.name) && !file.type.startsWith("video/")) return file;
  const name = file.name.replace(/(?:\.(?:heic|heif|hif))?\.[^.]+$/i, "") || "quotation-photo";
  return new File([file], `${name}.heic`, { type: "image/heic", lastModified: file.lastModified });
}

// Decode only: creating a crop preview must never start an OCR job.
export async function preparePhoto(file: File, signal: AbortSignal): Promise<Blob> {
  if (!isHeicPhoto(file) && !await hasHeifHeader(file)) return file;
  const body = new FormData();
  body.append("file", namedHeifPhoto(file));
  const headers = await authHeaders();
  headers["x-process-operation"] = "ocr.prepare_photo";
  const response = await diagnosticFetch(`${OCR_URL}/prepare-image`, {
    method: "POST", headers, body, signal,
  });
  if (!response.ok) throw responseError(response.status);
  return response.blob();
}

function pollDelay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new OcrError("timeout")); };
    const timer = window.setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 1200);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

interface OcrRecovery { id?: string; name: string; lines?: OcrLine[]; processId?: string }
export const getOcrRecovery = (owner: string) => readRecovery<OcrRecovery>(owner, "ocr-job");

async function sourceFile(owner: string, file?: File, remove = false): Promise<File | undefined> {
  // IndexedDB stores the uploaded bytes, including a corrected camera image.
  // Closing during upload can then retry the same source, deduped by the server.
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("kiyometa-ocr-recovery", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sources");
    request.onerror = () => reject(new Error("Could not preserve the OCR source on this device."));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("sources", file || remove ? "readwrite" : "readonly");
      const store = tx.objectStore("sources");
      const action = remove ? store.delete(owner) : file ? store.put(file, owner) : store.get(owner);
      let result: File | undefined;
      action.onsuccess = () => { result = action.result as File | undefined; };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(new Error("Could not preserve the OCR source on this device.")); };
    };
  });
}
export function clearOcrRecovery(owner: string): void {
  removeRecovery(owner, "ocr-job");
  removeRecovery(owner, "scan-lines");
  removeRecovery(owner, "scan-fields");
  void sourceFile(owner, undefined, true).catch(() => {});
}

export type OcrProgress = "uploading" | "queued" | "preparing" | "recognizing" | "cleaning" | "master";

export async function runOcr(file?: File, signal?: AbortSignal, onProgress?: (stage: OcrProgress) => void, offlineOwner?: string): Promise<OcrLine[]> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) controller.abort();
  // Backend jobs have a 300s budget. Leave time for the terminal poll rather
  // than cutting off a still-valid result at 90s.
  const timer = window.setTimeout(cancel, 330000);
  const started = performance.now();
  let jobUrl = "";
  let headers: Record<string, string> = {};
  try {
    const offline = !navigator.onLine;
    const owner = offline && offlineOwner ? offlineOwner : (await supabase.auth.getSession()).data.session?.user.id;
    if (!owner) throw new OcrError("auth");
    let recovery = file ? undefined : getOcrRecovery(owner);
    if (recovery?.lines) return recovery.lines;
    if (file) {
      await sourceFile(owner, file);
      recovery = { name: file.name };
      writeRecovery(owner, "ocr-job", recovery);
    }
    if (!recovery) throw new OcrError("service");
    if (offline) throw new OcrError("offline");
    headers = await authHeaders().catch(() => { throw new OcrError("auth"); });
    recovery.processId ??= crypto.randomUUID();
    writeRecovery(owner, "ocr-job", recovery);
    headers["x-process-id"] = recovery.processId;
    headers["x-process-operation"] = "ocr.quotation_scan";
    const upload = async () => {
      onProgress?.("uploading");
      const source = file ?? await sourceFile(owner);
      if (!source) throw new OcrError("service");
      const body = new FormData();
      body.append("file", source, recovery!.name);
      const res = await diagnosticFetch(`${OCR_URL}/jobs`, { method: "POST", body, headers, signal: controller.signal });
      if (!res.ok) throw responseError(res.status);
      const accepted = await res.json();
      if (typeof accepted?.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(accepted.id)) throw new OcrError("service");
      recovery = { name: recovery!.name, id: accepted.id, processId: recovery!.processId };
      writeRecovery(owner, "ocr-job", recovery);
      jobUrl = `${OCR_URL}/jobs/${accepted.id}`;
      onProgress?.("queued");
    };
    if (recovery.id) jobUrl = `${OCR_URL}/jobs/${recovery.id}`;
    else await upload();
    let failures = 0;
    let recoveredMissingJob = false;
    while (!controller.signal.aborted) {
      let poll: Response;
      try {
        poll = await diagnosticFetch(jobUrl, { headers, signal: controller.signal, cache: "no-store" });
      } catch (error) {
        if (controller.signal.aborted || ++failures >= 3) throw error;
        await pollDelay(controller.signal);
        continue;
      }
      if (poll.status === 404 && !recoveredMissingJob) {
        recoveredMissingJob = true;
        await upload(); // Service restart/retention: recover from saved bytes.
        continue;
      }
      if (!poll.ok) throw responseError(poll.status);
      failures = 0;
      const job = await poll.json();
      if (job.status === "done") {
        if (!Array.isArray(job.result?.lines)) throw new OcrError("service");
        writeRecovery(owner, "ocr-job", { ...recovery, lines: job.result.lines });
        return job.result.lines as OcrLine[];
      }
      if (job.status === "error" || job.status === "cancelled") {
        // Retry starts a new job rather than polling a terminal error forever.
        writeRecovery(owner, "ocr-job", { name: recovery!.name });
        throw new OcrError(job.error === "timeout" ? "timeout" : job.error === "unreadable" ? "unreadable"
          : job.error === "size" ? "size" : "service");
      }
      if (!["queued", "running", "cancelling"].includes(job.status)) throw new OcrError("service");
      onProgress?.(job.status === "queued" ? "queued"
        : job.stage === "preparing" ? "preparing"
        : job.stage === "queued" ? "queued" : "recognizing");
      await pollDelay(controller.signal);
    }
    throw new OcrError("timeout");
  } catch (error) {
    if (error instanceof OcrError) throw error;
    throw new OcrError(controller.signal.aborted ? "timeout" : !navigator.onLine ? "offline" : error instanceof TypeError ? "connection" : "service");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    void flushOcrDiagnostics();
    // Closing the modal/app or losing connectivity detaches this poller only.
    // The server keeps processing; the durable job handle resumes on reopen.
    console.info("OCR request duration", Math.round(performance.now() - started), "ms");
  }
}
