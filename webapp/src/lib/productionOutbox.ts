import { saveProductionTask, StaleProductionTaskError, type ProductionTaskProgress, type ProductionTaskStatus } from "./operations";
import { isRetryable } from "./orderOutbox";
import { readRecovery, writeRecovery } from "./recoveryStorage";
import { resultCode } from "./resultCodes";
import { supabase } from "./supabaseClient";

export interface ProductionTaskDraft {
  status: ProductionTaskStatus;
  actualMinutes: string;
  actualTimeBasis: "per_unit" | "per_batch" | null;
  processedQuantity: string;
  completedQuantity: string;
  baseVersion: number | null;
  conflict: boolean;
  readyToSave: boolean;
  requestId: string;
  existingId?: string;
  completedAt?: string | null;
  orderNumber?: string;
  operationName?: string;
  errorCode?: string;
  waitReason?: "offline" | "connection";
}

export const productionDraftSlot = "production-task-drafts";
export const productionSyncEvent = "kiyometa-production-sync";
const inFlight = new Map<string, Promise<void>>();
type Drafts = Record<string, ProductionTaskDraft>;

export function productionNumbers(draft: ProductionTaskDraft) {
  const number = (value: string) => value.trim() === "" ? null : Number(value);
  return { actualMinutes: number(draft.actualMinutes), processedQuantity: number(draft.processedQuantity),
    completedQuantity: number(draft.completedQuantity) };
}

export function syncProductionDrafts(owner: string): Promise<void> {
  const current = inFlight.get(owner);
  if (current) return current;
  if (!owner || !navigator.onLine || !Object.values(readRecovery<Drafts>(owner, productionDraftSlot) ?? {})
    .some(draft => draft.readyToSave && !draft.conflict && !draft.errorCode)) return Promise.resolve();

  const sync = (async () => {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user.id !== owner || !navigator.onLine) return;
    const initial = readRecovery<Drafts>(owner, productionDraftSlot) ?? {};
    for (const [key, queued] of Object.entries(initial)) {
      const drafts = readRecovery<Drafts>(owner, productionDraftSlot) ?? {};
      const draft = drafts[key];
      if (!draft || draft.requestId !== queued.requestId || !draft.readyToSave || draft.conflict || draft.errorCode) continue;
      const [orderId, operationId] = key.split("\u0000");
      if (!orderId || !operationId) continue;
      const numbers = productionNumbers(draft);
      if (Object.values(numbers).some(value => value != null && (!Number.isFinite(value) || value < 0)) ||
        (numbers.processedQuantity != null && numbers.completedQuantity != null && numbers.completedQuantity > numbers.processedQuantity)) continue;
      const snapshot = readRecovery<{ tasks: ProductionTaskProgress[] }>(owner, "production-cache");
      const existing = snapshot?.tasks.find(task => task.orderId === orderId && task.operationId === operationId);
      if (draft.baseVersion != null && !(draft.existingId || existing?.id)) continue;
      const reconcile = (saved?: ProductionTaskProgress, error?: unknown) => {
        const latest = readRecovery<Drafts>(owner, productionDraftSlot) ?? {};
        if (saved && snapshot) {
          const currentSnapshot = readRecovery<typeof snapshot>(owner, "production-cache") ?? snapshot;
          writeRecovery(owner, "production-cache", { ...currentSnapshot,
            tasks: [...currentSnapshot.tasks.filter(task => task.id !== saved.id), saved] });
        }
        const edited = latest[key];
        if (edited?.requestId === draft.requestId) {
          if (JSON.stringify(edited) !== JSON.stringify(draft)) {
            if (saved) latest[key] = { ...edited, baseVersion: saved.version, existingId: saved.id, completedAt: saved.completedAt,
              requestId: crypto.randomUUID() };
          } else if (saved) {
            delete latest[key];
          } else if (error instanceof StaleProductionTaskError) {
            latest[key] = { ...edited, conflict: true };
          } else if (error) {
            latest[key] = { ...edited, errorCode: resultCode(error, Number((error as { status?: number }).status ?? 0)) };
          }
        }
        writeRecovery(owner, productionDraftSlot, latest);
        window.dispatchEvent(new CustomEvent(productionSyncEvent, { detail: { owner, task: saved ?? (error instanceof StaleProductionTaskError ? error.latest : undefined) } }));
      };
      let task;
      try {
        task = await saveProductionTask({ ...numbers, orderId, operationId, status: draft.status, requestId: draft.requestId,
          expectedVersion: draft.baseVersion ?? undefined, existingId: draft.baseVersion == null ? undefined : draft.existingId ?? existing?.id,
          completedAt: draft.completedAt === undefined ? existing?.completedAt : draft.completedAt,
          actualTimeBasis: draft.actualTimeBasis, operatorId: owner });
      } catch (error) {
        if (!navigator.onLine || isRetryable(error) || /unconfirmed|could not be confirmed/i.test(String(error))) {
          const latest = readRecovery<Drafts>(owner, productionDraftSlot) ?? {};
          if (latest[key]?.requestId === draft.requestId) {
            latest[key] = { ...latest[key], waitReason: navigator.onLine ? "connection" : "offline" };
            writeRecovery(owner, productionDraftSlot, latest);
            window.dispatchEvent(new CustomEvent(productionSyncEvent, { detail: { owner } }));
          }
          break;
        }
        reconcile(undefined, error);
        continue;
      }
      reconcile(task);
    }
  })().finally(() => inFlight.delete(owner));
  inFlight.set(owner, sync);
  return sync;
}
