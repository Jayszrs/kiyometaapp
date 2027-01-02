import type { OrderRecord } from "../App";

export function invoiceSelectionIssue(orders: OrderRecord[], selectedIds: string[]): "empty" | "missing" | "mixed" | "ineligible" | null {
  const ids = [...new Set(selectedIds)];
  if (!ids.length) return "empty";
  const selected = ids.map(id => orders.find(order => order.id === id));
  if (selected.some(order => !order)) return "missing";
  const rows = selected as OrderRecord[];
  if (new Set(rows.map(order => order.client.trim())).size !== 1) return "mixed";
  if (rows.some(order => !order.client.trim() || order.progress === "Cancelled" || !Number.isFinite(order.orderAmount) || order.orderAmount <= 0)) return "ineligible";
  return null;
}
