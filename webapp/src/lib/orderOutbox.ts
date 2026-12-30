import type { OrderRecord } from "../App";
import { supabase } from "./supabaseClient";
import { submitOrderOnce, StaleOrderError } from "./db";
import { acknowledgeGuidedOrder } from "./guidedImport";
import { resultCode } from "./resultCodes";
import { genUUID } from "./uuid";
import { readRecovery, writeRecovery } from "./recoveryStorage";

export interface PendingOrder {
  requestId: string;
  order: OrderRecord;
  state: "pending" | "blocked";
  message?: string;
  action?: OrderAction;
  reason?: SyncReason;
  code?: string;
  queuedAt?: number;
  attempted?: boolean;
  reviewedFrom?: OrderRecord;
}
export type OrderAction = "register" | "re-register" | "edit" | "progress";
export type SyncReason = "offline" | "connection" | "service" | "session" | "conflict" | "duplicate" | "rejected" | "schema";
export class QueuedOrderError extends Error {
  constructor(public readonly reason: SyncReason = "offline") { super("Submission saved on this device."); }
}
export class BlockedOrderError extends Error {
  constructor(public readonly submission: PendingOrder) { super("Saved on this device; review this order before retrying."); }
}
export class EarlierOrderSubmissionError extends Error {
  constructor() { super("An earlier submission is still waiting for confirmation."); }
}
export const pendingOrders = (owner: string) => readRecovery<PendingOrder[]>(owner, "outbox") ?? [];
const notify = () => window.dispatchEvent(new Event("kiyometa-outbox"));
function store(owner: string, items: PendingOrder[]) { writeRecovery(owner, "outbox", items); notify(); }
export function discardSubmission(owner: string, requestId: string) {
  store(owner, pendingOrders(owner).filter(item => item.requestId !== requestId));
}
const flights = new Map<string, Promise<OrderRecord>>();
const syncing = new Map<string, Promise<void>>();
export function isRetryable(error: unknown): boolean {
  if (error instanceof StaleOrderError) return false;
  const e = error as { code?: string; rc?: string; status?: number; message?: string };
  if (e?.rc && /^(NET-00[123]|TXN-001|SVC-00[12])$/.test(e.rc)) return true;
  if (e?.code && /^(22|23|28|42|P0)/.test(e.code)) return false;
  if ((e?.status ?? 0) >= 500 || [408, 429].includes(e?.status ?? 0) || /^PGRST00[012]$/.test(e?.code ?? "")) return true;
  if (e?.code?.startsWith("PGRST")) return false;
  return error instanceof TypeError || (e?.status ?? 0) >= 500 ||
    /network|fetch|connection|timeout|timed out|abort/i.test(e?.message ?? "");
}

function updateSubmission(owner: string, id: string, fields: Partial<PendingOrder>) {
  const items = pendingOrders(owner);
  const current = items.find(entry => entry.requestId === id);
  if (current && Object.entries(fields).some(([name, value]) => current[name as keyof PendingOrder] !== value)) {
    store(owner, items.map(entry => entry.requestId === id ? { ...entry, ...fields } : entry));
  }
}
async function deliver(owner: string, item: PendingOrder): Promise<OrderRecord> {
  const key = `${owner}:${item.requestId}`;
  if (flights.has(key)) return flights.get(key)!;
  const flight = (async () => {
    let saved: OrderRecord;
    try {
      if (!navigator.onLine) throw new QueuedOrderError("offline");
      const { data } = await supabase.auth.getSession();
      if (data.session?.user.id !== owner) throw new QueuedOrderError("session");
      updateSubmission(owner, item.requestId, { attempted: true });
      saved = await submitOrderOnce(item.requestId, item.order, owner);
    } catch (error) {
      const e = error as { code?: string; status?: number } | null;
      const status = e?.status ?? 0;
      if (error instanceof QueuedOrderError || isRetryable(error) || status === 401) {
        const reason = error instanceof QueuedOrderError ? error.reason
          : status === 401 ? "session" : !navigator.onLine ? "offline" : status >= 500 || status === 429 ? "service" : "connection";
        updateSubmission(owner, item.requestId, { reason });
        throw new QueuedOrderError(reason);
      }
      const conflict = error instanceof StaleOrderError;
      const submission: PendingOrder = { ...item, attempted: true, state: "blocked",
        reason: conflict ? "conflict" : e?.code === "23505" ? "duplicate" : e?.code === "PGRST202" ? "schema" : "rejected",
        code: conflict ? "CON-001" : resultCode(error, status), message: conflict ? error.message : undefined };
      updateSubmission(owner, item.requestId, submission);
      throw new BlockedOrderError(submission);
    }
    // The server receipt already exists. Preserve the original request if
    // local cleanup fails so it can be replayed safely with the same payload.
    try {
      for (const slot of ["entry-form", "search-form", "schedule-form", `checklist-form-${item.order.id}`]) {
        const draft = readRecovery<OrderRecord | null>(owner, slot);
        if (draft?.id === item.order.id && (draft.version === item.order.version || (item.reviewedFrom && draft.version === item.reviewedFrom.version))) {
          const current = JSON.stringify(draft);
          const isSubmitted = current === JSON.stringify(item.order) || current === JSON.stringify(item.reviewedFrom);
          writeRecovery(owner, slot, isSubmitted ? saved : { ...draft, version: saved.version });
          if (slot === "entry-form") {
            writeRecovery(owner, "entry-new", false);
            writeRecovery(owner, "entry-selection", saved.id);
          }
        }
      }
      acknowledgeGuidedOrder(owner, item.order, saved, item.reviewedFrom);
      discardSubmission(owner, item.requestId);
      window.dispatchEvent(new CustomEvent("kiyometa-order-saved", { detail: { owner, submitted: item.order, reviewedFrom: item.reviewedFrom, saved } }));
      return saved;
    } catch {
      throw new QueuedOrderError("service");
    }
  })();
  flights.set(key, flight);
  try { return await flight; } finally { flights.delete(key); }
}
export async function saveOrderDurably(order: OrderRecord, owner: string, action: OrderAction = order.version == null ? "register" : "edit"): Promise<OrderRecord> {
  if (!owner) throw new Error("Sign in before submitting.");
  const items = pendingOrders(owner);
  let item = items.find(entry => entry.order.id === order.id);
  if (item) {
    if (item.state === "blocked") throw new BlockedOrderError(item);
    if (JSON.stringify(item.order) !== JSON.stringify(order)) {
      if (item.attempted !== false || flights.has(`${owner}:${item.requestId}`)) {
        throw new EarlierOrderSubmissionError();
      }
      item = { ...item, order: structuredClone(order) };
      store(owner, items.map(entry => entry.requestId === item?.requestId ? item : entry));
    }
  } else {
    if (items.length >= 100) throw new Error("Too many pending submissions. Connect and sync before submitting more orders.");
    item = { requestId: genUUID(), order: structuredClone(order), state: "pending", action, queuedAt: Date.now(), attempted: false,
      reason: navigator.onLine ? undefined : "offline" };
    // Do not send anything if durable storage fails.
    store(owner, [...items, item]);
  }
  return deliver(owner, item);
}
export function syncOrders(owner: string): Promise<void> {
  const existing = syncing.get(owner);
  if (existing) return existing;
  const sync = (async () => {
    for (const snapshot of pendingOrders(owner)) {
      const item = pendingOrders(owner).find(entry => entry.requestId === snapshot.requestId);
      if (!item || item.state === "blocked") continue;
      try { await deliver(owner, item); }
      catch (error) { if (error instanceof QueuedOrderError) break; }
    }
  })().finally(() => syncing.delete(owner));
  syncing.set(owner, sync);
  return sync;
}

export async function retryReviewedSubmission(owner: string, requestId: string, reviewed: OrderRecord): Promise<OrderRecord> {
  const items = pendingOrders(owner);
  const original = items.find(item => item.requestId === requestId && item.state === "blocked");
  if (!original || original.order.id !== reviewed.id) throw new Error("This submission changed. Review Pending submissions again.");
  const replacement: PendingOrder = { requestId: genUUID(), order: structuredClone(reviewed), action: original.action,
    queuedAt: original.queuedAt, state: "pending", attempted: false, reviewedFrom: original.reviewedFrom ?? original.order };
  // Replace in one storage write: a storage failure must retain the old action.
  store(owner, items.map(item => item.requestId === requestId ? replacement : item));
  return deliver(owner, replacement);
}
