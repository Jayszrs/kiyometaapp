import { readRecovery, writeRecovery, removeRecovery } from "./recoveryStorage";
import type { OrderRecord } from "../App";
import type { ScanFillData } from "./parseQuotation";

export type GuidedStage = "need-client" | "need-product" | "filling";
export type ScanRouting = { stage: "idle"; data: null } | {
  stage: GuidedStage;
  data: ScanFillData;
  orderId?: string;
};

export const emptyScanRouting: ScanRouting = { stage: "idle", data: null };
export const guidedPages = {
  "need-client": "client-master", "need-product": "product-master", filling: "order-entry",
} as const;

export function guidedDraftScope(route: ScanRouting, section: "client" | "product" | "entry"): string {
  return route.stage !== "idle" && route.orderId ? `guided-${route.orderId}-${section}` : section;
}

export function isGuidedOrderSaved(route: ScanRouting, savedId: string): boolean {
  return route.stage === "filling" && route.orderId === savedId;
}

export function clearGuidedImport(owner: string, route: ScanRouting) {
  writeRecovery(owner, "scan-routing", emptyScanRouting);
  if (route.stage === "idle" || !route.orderId) return;
  for (const section of ["client", "product", "entry"] as const) {
    for (const key of ["form", "selection", "new", "dirty", "repeat-source"]) {
      removeRecovery(owner, guidedDraftScope(route, section) + "-" + key);
    }
  }
}

// Apply the receipt before removing its outbox item, even while App is unmounted.
export function acknowledgeGuidedOrder(owner: string, submitted: OrderRecord, saved: OrderRecord, reviewedFrom?: OrderRecord) {
  const route = readRecovery<ScanRouting>(owner, "scan-routing");
  if (!route || !isGuidedOrderSaved(route, saved.id)) return;
  const scope = guidedDraftScope(route, "entry");
  const draft = readRecovery<OrderRecord>(owner, scope + "-form");
  if (draft && JSON.stringify(draft) !== JSON.stringify(submitted) && JSON.stringify(draft) !== JSON.stringify(reviewedFrom)) {
    writeRecovery(owner, scope + "-form", { ...draft, version: saved.version });
    writeRecovery(owner, scope + "-new", false);
    return;
  }
  clearGuidedImport(owner, route);
}
