// Account-scoped storage. Writes happen before a request or React render, so
// abrupt WebView termination cannot leave a submitted action only in memory.
export const recoveryKey = (owner: string, slot: string) => `kiyometa.recovery.v1:${owner}:${slot}`;
export function readRecovery<T>(owner: string, slot: string): T | undefined {
  if (!owner) return undefined;
  try {
    const raw = localStorage.getItem(recoveryKey(owner, slot));
    return raw ? JSON.parse(raw) as T : undefined;
  } catch { return undefined; }
}
export function writeRecovery(owner: string, slot: string, value: unknown): void {
  if (!owner) throw new Error("Sign in before saving work on this device.");
  try {
    localStorage.setItem(recoveryKey(owner, slot), JSON.stringify(value));
    if (slot === "ocr-job") window.dispatchEvent(new Event("kiyometa-ocr-recovery"));
  } catch {
    window.dispatchEvent(new Event("kiyometa-storage-error"));
    throw new Error("Device storage is full or unavailable. Work could not be saved on this device.");
  }
}
export function removeRecovery(owner: string, slot: string): void {
  localStorage.removeItem(recoveryKey(owner, slot));
  if (slot === "ocr-job") window.dispatchEvent(new Event("kiyometa-ocr-recovery"));
}

export function clearRecoveryForOwner(owner: string): void {
  if (!owner) return;
  const prefix = `kiyometa.recovery.v1:${owner}:`;
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (key?.startsWith(prefix)) localStorage.removeItem(key);
  }
  window.dispatchEvent(new Event("kiyometa-ocr-recovery"));
  if (typeof indexedDB !== "undefined") void accessBackups(owner, (_snapshots, store) => { store.delete(owner); }).catch(() => {});
}

export interface DeviceBackup {
  createdAt: number;
  records: Record<string, string>;
}

function accessBackups<T>(owner: string, apply: (snapshots: DeviceBackup[], store: IDBObjectStore) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("kiyometa-device-backups", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("accounts");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("accounts", "readwrite");
      const store = transaction.objectStore("accounts");
      const request = store.get(owner);
      let result: T;
      request.onsuccess = () => {
        try { result = apply(request.result ?? [], store); }
        catch (error) { transaction.abort(); reject(error); }
      };
      transaction.oncomplete = () => { db.close(); resolve(result); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}

export async function backupDeviceWork(owner: string, now = Date.now(), force = false): Promise<DeviceBackup | undefined> {
  if (!owner) return undefined;
  return accessBackups(owner, (snapshots, store) => {
    if (!force && snapshots[0] && now - snapshots[0].createdAt < 24 * 60 * 60 * 1000) return snapshots[0];
    const prefix = recoveryKey(owner, "");
    const entries: [string, string][] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      const value = key?.startsWith(prefix) ? localStorage.getItem(key) : null;
      if (key && value != null) entries.push([key.slice(prefix.length), value]);
    }
    if (!entries.length) return snapshots[0];
    const snapshot = { createdAt: now, records: Object.fromEntries(entries) };
    store.put([snapshot, ...snapshots].slice(0, 7), owner);
    return snapshot;
  });
}
