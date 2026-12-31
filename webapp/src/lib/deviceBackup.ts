import { recoveryKey, type DeviceBackup } from "./recoveryStorage";

const format = "kiyometa-device-backup";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const maxBackupBytes = 12 * 1024 * 1024;
const pages = new Set([
  "home", "order-entry", "search-billing", "invoice", "client-master", "product-master",
  "delivery-slip", "schedule", "checklist", "inventory", "production-progress", "management", "profile",
]);
const strings = /^(?:entry-arrangement|billing-(?:from|to)-date|invoice-note|inventory-tab|movement-(?:item|type|notes)|bom-(?:product|parent|inventory-item|component-product|quantity-v2|view)|product-material-item)$/;
const forms = /^(?:(?:guided-[0-9a-f-]{36}-)?(?:entry|client|product)-form|search-form|schedule-form|checklist-form-[\w-]+|inventory-(?:item|purchase)|profile-form|movement-submit|scan-fields)$/i;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(raw: string | null): unknown {
  return raw === null ? undefined : JSON.parse(raw);
}

function submission(value: unknown) {
  return record(value) && typeof value.requestId === "string" && uuid.test(value.requestId) &&
    (value.state === "pending" || value.state === "blocked") && record(value.order) &&
    typeof value.order.id === "string" && uuid.test(value.order.id) &&
    typeof value.order.orderNumber === "string" && typeof value.order.productName === "string" &&
    typeof value.order.client === "string" && typeof value.order.deliveryDate === "string" &&
    typeof value.order.orderDate === "string" && Number.isFinite(value.order.quantity) && Number.isFinite(value.order.orderAmount);
}

function stageDraft(value: unknown) {
  return record(value) && typeof value.requestId === "string" && uuid.test(value.requestId) &&
    typeof value.actualMinutes === "string" && typeof value.processedQuantity === "string" &&
    typeof value.completedQuantity === "string" && typeof value.status === "string" && typeof value.readyToSave === "boolean";
}

function slotValid(slot: string, value: unknown): boolean | undefined {
  if (slot === "page") return typeof value === "string" && pages.has(value);
  if (slot === "delivery-mode") return value === "single" || value === "multiple";
  if (slot === "billing-selection") return Array.isArray(value) && value.every(id => typeof id === "string");
  if (slot === "data-cache") return record(value) && ["clients", "products", "orders"].every(key => Array.isArray(value[key]) && value[key].every(row => record(row) && typeof row.id === "string"));
  if (slot === "production-cache") return record(value) && ["tasks", "routes", "operations"].every(key => Array.isArray(value[key]));
  if (slot === "outbox") return Array.isArray(value) && value.length <= 100 && value.every(submission);
  if (slot === "production-task-drafts") return record(value) &&
    Object.entries(value).every(([key, draft]) => key.split("\0").length === 2 && key.split("\0").every(id => uuid.test(id)) && stageDraft(draft));
  if (slot === "ocr-job") return record(value) && typeof value.name === "string" && (value.lines === undefined || Array.isArray(value.lines));
  if (slot === "scan-lines") return value === null || Array.isArray(value);
  if (slot === "scan-routing") {
    return record(value) && (value.stage === "idle" ? value.data === null :
      ["need-client", "need-product", "filling"].includes(String(value.stage)) && record(value.data) &&
      typeof value.data.client === "string" && typeof value.data.productName === "string" &&
      (value.orderId === undefined || typeof value.orderId === "string" && uuid.test(value.orderId)));
  }
  if (forms.test(slot) || /^(?:guided-[0-9a-f-]{36}-)?entry-repeat-source$/i.test(slot)) return value === null || record(value);
  if (/^(?:(?:guided-[0-9a-f-]{36}-)?(?:entry|client|product)|schedule)-(?:new|dirty)$|^movement-open$/i.test(slot)) return typeof value === "boolean";
  if (/^(?:(?:guided-[0-9a-f-]{36}-)?(?:entry|client|product)|schedule|search)-selection$|^checklist-order$/i.test(slot)) return value === null || typeof value === "string";
  if (slot === "movement-quantity" || slot === "product-material-qty") return Number.isFinite(value);
  if (strings.test(slot)) return typeof value === "string";
}

export function serializeDeviceBackup(owner: string, backup: DeviceBackup) {
  const records = { ...backup.records };
  delete records["profile-cache"];
  return JSON.stringify({ format, version: 1, owner, createdAt: backup.createdAt, records }, null, 2);
}

export class DeviceBackupError extends Error {
  constructor(readonly reason: "invalid" | "account" | "empty") { super(reason); }
}

export function parseDeviceBackup(source: string, owner: string): DeviceBackup {
  try {
    const data: unknown = JSON.parse(source);
    if (!record(data) || typeof data.createdAt !== "number" || !Number.isSafeInteger(data.createdAt) ||
        data.createdAt <= 0 || data.createdAt > 8.64e15 || !record(data.records) || Object.keys(data.records).length > 1500) {
      throw new DeviceBackupError("invalid");
    }
    if (data.format !== undefined && (data.format !== format || data.version !== 1)) throw new DeviceBackupError("invalid");
    const legacy = data.format === undefined && typeof data.records["profile-cache"] === "string" ? parse(data.records["profile-cache"]) : undefined;
    if ((data.format === format ? data.owner : record(legacy) ? legacy.id : undefined) !== owner || !owner) {
      throw new DeviceBackupError("account");
    }
    const records: Record<string, string> = {};
    for (const [slot, raw] of Object.entries(data.records)) {
      if (typeof raw !== "string") throw new DeviceBackupError("invalid");
      const value = parse(raw);
      const valid = slotValid(slot, value);
      if (valid === false) throw new DeviceBackupError("invalid");
      // The JSON never contained the original camera bytes needed to restart a scan.
      if (valid && (slot !== "ocr-job" || (record(value) && Array.isArray(value.lines)))) records[slot] = raw;
    }
    if (!Object.keys(records).length) throw new DeviceBackupError("empty");
    return { createdAt: data.createdAt, records };
  } catch (error) {
    if (error instanceof DeviceBackupError) throw error;
    throw new DeviceBackupError("invalid");
  }
}

export function restoreDeviceBackup(owner: string, backup: DeviceBackup): void {
  const records = new Map(Object.entries(backup.records));
  const key = (slot: string) => recoveryKey(owner, slot);
  const current = (slot: string) => parse(localStorage.getItem(key(slot)));
  const restored = (slot: string) => parse(records.get(slot) ?? null);
  // Keep current caches, which may already reflect changes newer than the file.
  for (const slot of ["data-cache", "production-cache"]) {
    if (localStorage.getItem(key(slot)) !== null) records.delete(slot);
  }
  if (records.has("outbox")) {
    const previous = (current("outbox") ?? []) as { requestId: string; order: { id: string } }[];
    const incoming = restored("outbox") as typeof previous;
    const orders = new Set(previous.map(item => item.order.id));
    const requests = new Set(previous.map(item => item.requestId));
    const merged = [...previous];
    for (const item of incoming) {
      if (orders.has(item.order.id) || requests.has(item.requestId)) continue;
      merged.push(item);
      orders.add(item.order.id);
      requests.add(item.requestId);
    }
    if (merged.length > 100) throw new Error("Too many pending orders to restore.");
    records.set("outbox", JSON.stringify(merged));
  }
  if (records.has("production-task-drafts")) {
    records.set("production-task-drafts", JSON.stringify({ ...restored("production-task-drafts") as object, ...current("production-task-drafts") as object }));
  }
  // Preserve the request identity of any stock submission that's already on this device.
  if (localStorage.getItem(key("movement-submit")) !== null) records.delete("movement-submit");

  const applied: [string, string | null][] = [];
  try {
    for (const [slot, value] of records) {
      const name = key(slot);
      const previous = localStorage.getItem(name);
      localStorage.setItem(name, value);
      applied.push([name, previous]);
    }
  } catch (error) {
    // Remove newly written bytes first so rolling back also works at the quota limit.
    for (const [name] of applied) localStorage.removeItem(name);
    for (const [name, value] of applied) if (value !== null) localStorage.setItem(name, value);
    throw error;
  }
}
