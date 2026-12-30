import { useEffect, useState } from "react";
import { userError } from "../lib/resultCodes";
import { useAuth } from "../lib/auth";
import { useDialog } from "./AppDialog";
import { pendingOrders, syncOrders, discardSubmission, retryReviewedSubmission, QueuedOrderError, BlockedOrderError, type PendingOrder } from "../lib/orderOutbox";
import { fetchOrdersByIds } from "../lib/db";
import type { Lang, OrderRecord } from "../App";
import { getOcrRecovery, clearOcrRecovery } from "../lib/ocrClient";
import { backupDeviceWork, readRecovery, type DeviceBackup } from "../lib/recoveryStorage";
import { NETWORK_RESTORED_EVENT } from "../lib/networkStatus";
import { saveFileNative } from "../lib/nativeBridge";
import { productionDraftSlot, productionSyncEvent, syncProductionDrafts, type ProductionTaskDraft } from "../lib/productionOutbox";

export function orderSubmissionReason(item: Pick<PendingOrder, "state" | "reason" | "code" | "message">, lang: Lang): string {
  const ja = lang === "ja";
  switch (item.reason) {
    case "offline": return ja ? "オフラインです。端末に保存済み。再接続後に自動送信します。" : "Your device is offline. Saved on this device. Sync resumes when you reconnect.";
    case "connection": return ja ? "通信が中断しました。端末に保存済み。接続が戻ると再試行します。" : "The connection was interrupted. Saved on this device and will retry automatically.";
    case "service": return ja ? "サーバーの応答待ちです。端末に保存済み。自動で再試行します。" : "The order service is unavailable or has not confirmed this save. The device will retry.";
    case "session": return ja ? "セッションの確認待ちです。同じアカウントで接続してください。" : "Waiting for your account session. Reconnect as the same user to resume sync.";
    case "conflict": return ja ? "別の端末で更新されました。最新の注文と入力内容を確認してください。" : item.message || "This order was changed on another device. Review the latest values before retrying.";
    case "duplicate": return ja ? "同じ注文番号が登録されています。番号を確認してください。" : "The server reported a duplicate order. Review the order number before retrying.";
    case "schema": return ja ? "受注同期の設定がありません。管理者にお問い合わせください。入力は端末に保存済みです。" : "The order sync service is missing. Contact the administrator. The submission is saved on this device.";
    case "rejected": return item.code === "SYS-001"
      ? (ja ? "サーバーがこの受注を受け付けませんでした。端末に保存済みです。管理者にお問い合わせください。" : "The order service rejected this submission. It is saved on this device. Ask the administrator to check order submission.")
      : userError(item.code, lang);
    default: return item.state === "blocked"
      ? (ja ? "保存内容を確認してから再送信してください。" : item.message || "This submission needs review before it can sync.")
      : (ja ? "端末に保存済み。次の同期を待っています。" : "Saved on this device. Waiting for the next sync attempt.");
  }
}
export default function RecoveryStatus({ lang, onOpenScan, scanOpen, onOpenProgress }: {
  lang: Lang; onOpenScan: () => void; scanOpen: boolean; onOpenProgress: (orderId: string) => void;
}) {
  const { profile } = useAuth();
  const dialog = useDialog();
  const [online, setOnline] = useState(navigator.onLine);
  const [items, setItems] = useState(() => pendingOrders(profile.id));
  const readStages = () => Object.entries(readRecovery<Record<string, ProductionTaskDraft>>(profile.id, productionDraftSlot) ?? {})
    .filter(([, draft]) => draft.readyToSave);
  const [stages, setStages] = useState(readStages);
  const [expanded, setExpanded] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scan, setScan] = useState(() => getOcrRecovery(profile.id));
  const [backup, setBackup] = useState<DeviceBackup>();
  const [editing, setEditing] = useState<{ requestId: string; order: OrderRecord } | null>(null);
  const text = (en: string, ja: string) => lang === "ja" ? ja : en;
  const message = (error: unknown) => error instanceof BlockedOrderError ? orderSubmissionReason(error.submission, lang)
    : error instanceof QueuedOrderError ? orderSubmissionReason({ state: "pending", reason: error.reason }, lang) : userError(error, lang);
  useEffect(() => {
    let active = true;
    let nextBackupCheck = 0;
    const update = () => setItems(pendingOrders(profile.id));
    const resume = (event?: Event) => {
      if (!active) return;
      setOnline(navigator.onLine);
      if (Date.now() >= nextBackupCheck) {
        nextBackupCheck = Date.now() + 60_000;
        void backupDeviceWork(profile.id).then(value => { if (active) setBackup(value); }).catch(() => { if (active) setStorageError(true); });
      }
      if (navigator.onLine && (event?.type !== NETWORK_RESTORED_EVENT || pendingOrders(profile.id).some(item => item.state === "pending"))) {
        void syncOrders(profile.id);
      }
      if (navigator.onLine) void syncProductionDrafts(profile.id).catch(() => {});
      setStages(readStages());
    };
    const events = ["online", "offline", "focus", "kiyometa-resume", "kiyometa-retry-reads", NETWORK_RESTORED_EVENT];
    const failedStorage = () => setStorageError(true);
    const updateScan = () => setScan(getOcrRecovery(profile.id));
    window.addEventListener("kiyometa-outbox", update);
    window.addEventListener(productionSyncEvent, resumeStages);
    window.addEventListener("kiyometa-storage-error", failedStorage);
    window.addEventListener("kiyometa-ocr-recovery", updateScan);
    for (const name of events) window.addEventListener(name, resume);
    const timer = window.setInterval(() => resume(), 30_000);
    resume();
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("kiyometa-outbox", update);
      window.removeEventListener(productionSyncEvent, resumeStages);
      window.removeEventListener("kiyometa-storage-error", failedStorage);
      window.removeEventListener("kiyometa-ocr-recovery", updateScan);
      for (const name of events) window.removeEventListener(name, resume);
    };
    function resumeStages() { if (active) setStages(readStages()); }
  }, [profile.id]);

  const review = async (item: PendingOrder) => {
    if (item.order.version == null && item.reason !== "conflict") {
      setEditing({ requestId: item.requestId, order: item.order });
      return;
    }
    setBusy(true);
    try {
      const [latest] = await fetchOrdersByIds([item.order.id]);
      if (!latest) {
        await dialog.alert(text("This order is missing on the server. Keep this submission as a reference, or remove it after checking the draft.", "サーバーに注文がありません。下書きを確認するまで保留を保持してください。"));
        return;
      }
      const ignored = new Set(["id", "version", "materialsIssued", "preparationPrintStatus", "preparationPrintedAt"]);
      const changes = (Object.keys(item.order) as (keyof OrderRecord)[])
        .filter(key => !ignored.has(key) && JSON.stringify(item.order[key]) !== JSON.stringify(latest[key]))
        .map(key => key + ": " + JSON.stringify(latest[key]) + " → " + JSON.stringify(item.order[key])).join("\n");
      const confirmed = await dialog.confirm(orderSubmissionReason(item, lang) + "\n\n" +
        text("Server → your submitted values", "サーバー → 送信する値") + "\n" + (changes || text("Fields match.", "値は一致しています。")), {
        confirmLabel: text("Apply reviewed values", "確認した値を送信"), cancelLabel: text("Keep pending", "保留を維持"),
      });
      if (confirmed) await retryReviewedSubmission(profile.id, item.requestId, { ...item.order, version: latest.version });
    } catch (error) { await dialog.alert(message(error)); }
    finally { setBusy(false); }
  };

  const submitCorrection = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      await retryReviewedSubmission(profile.id, editing.requestId, { ...editing.order, orderNumber: editing.order.orderNumber.trim() });
      setEditing(null);
    } catch (error) { setEditing(null); await dialog.alert(message(error)); }
    finally { setBusy(false); }
  };

  const downloadBackup = () => {
    if (!backup) return;
    const name = "kiyometa-device-backup-" + new Date(backup.createdAt).toISOString().slice(0, 10) + ".json";
    const json = JSON.stringify(backup, null, 2);
    if (saveFileNative(name, "application/json", new TextEncoder().encode(json))) return;
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const showOcr = !!scan && !scanOpen;
  if (online && !items.length && !stages.length && !storageError && !showOcr) return null;
  const blocked = items.filter(item => item.state === "blocked").length + stages.filter(([, draft]) => draft.conflict || draft.errorCode).length;
  const pending = items.length + stages.length - blocked;
  const first = items.find(item => item.state === "blocked") ?? items[0];
  const labels = {
    register: text("New order", "新規登録"), "re-register": text("Re-register", "再登録"),
    edit: text("Edit order", "受注編集"), progress: text("Task progress", "作業進捗"),
  };
  const identity = (item: PendingOrder) => [labels[item.action ?? (item.order.version == null ? "register" : "edit")],
    item.order.orderNumber || item.order.id.slice(0, 8), item.order.productName, item.order.deliveryDate].filter(Boolean).join(" · ");

  return <aside className="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950 print:hidden" aria-label={text("Pending work", "保留中の作業")}>
    <div className="flex flex-wrap items-center justify-between gap-2" role="status">
      <div className="min-w-0 flex-1 space-y-1">
        {!online && <p>{text("Your device is offline.", "端末はオフラインです。")}</p>}
        {storageError && <p>{text("The device could not write some local data. Check available storage.", "端末に一部のデータを保存できませんでした。空き容量を確認してください。")}</p>}
        {(first || stages.length > 0) && <p><strong>{text(pending + " waiting to sync · " + blocked + " need review", "同期待ち " + pending + "件 · 要確認 " + blocked + "件")}</strong>
          {first && <span className="block break-words text-xs">{identity(first)} · {orderSubmissionReason(first, lang)}</span>}</p>}
        {showOcr && <p>{scan?.lines ? text("Your scan result is ready.", "スキャン結果の準備ができました。")
          : text("Scan saved on this device. Processing resumes when connected.", "スキャンを端末に保存しました。再接続後に処理を再開します。")}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {!!scan && <button onClick={onOpenScan} className="rounded border border-amber-400 px-3 py-1">{text("Open scan", "スキャンを開く")}</button>}
        {!!scan && <button onClick={() => { clearOcrRecovery(profile.id); setScan(undefined); }} className="rounded border border-amber-400 px-3 py-1">{text("Discard scan", "スキャンを破棄")}</button>}
        {!!(items.length || stages.length) && <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className="rounded border border-amber-400 px-3 py-1 font-600">{text("Pending submissions", "保留中の送信")}</button>}
        {backup && <button type="button" title={new Date(backup.createdAt).toLocaleString()} onClick={downloadBackup} className="rounded border border-amber-400 px-3 py-1">{text("Download device backup", "端末バックアップを保存")}</button>}
      </div>
    </div>
    {expanded && <ul className="mt-2 max-h-56 space-y-2 overflow-y-auto">
      {stages.map(([key, draft]) => <li key={key} className="border-t border-amber-200 pt-2">
        <strong>{[text("Production stage", "製作工程"), draft.orderNumber || key.split("\u0000")[0].slice(0, 8), draft.operationName].filter(Boolean).join(" · ")}</strong>
        <p>{draft.conflict ? text("Another device updated this stage. Review it on the Production Stage Progress page.", "別の端末で工程が更新されました。製作工程進捗で確認してください。")
          : draft.errorCode ? userError(draft.errorCode, lang) : orderSubmissionReason({ state: "pending", reason: online ? draft.waitReason : "offline" }, lang)}</p>
        <button type="button" className="text-xs font-600 underline" onClick={() => onOpenProgress(key.split("\u0000")[0])}>{text("Open order progress", "製作工程を開く")}</button>
      </li>)}
      {items.map(item => <li key={item.requestId} className="space-y-2 border-t border-amber-200 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 break-words"><strong>{identity(item)}</strong><p>{orderSubmissionReason(item, lang)}</p>
            {item.queuedAt && <time dateTime={new Date(item.queuedAt).toISOString()} className="text-xs">{new Date(item.queuedAt).toLocaleString()}</time>}
          </div>
          {item.state === "blocked" ? <>
            <button disabled={busy || !online} onClick={() => void review(item)} className="rounded border border-amber-400 px-3 py-1 font-600 disabled:opacity-50">{text("Review and retry", "確認して再送信")}</button>
            <button disabled={busy} onClick={async () => { if (await dialog.confirm(text("Remove this submission from the queue?", "保留中の送信を削除しますか？"))) discardSubmission(profile.id, item.requestId); }} className="rounded border border-amber-400 px-3 py-1 disabled:opacity-50">{text("Remove pending", "保留を削除")}</button>
          </> : <button disabled={busy || !online} onClick={() => void syncOrders(profile.id)} className="rounded border border-amber-400 px-3 py-1 font-600 disabled:opacity-50">{text("Sync now", "今すぐ同期")}</button>}
        </div>
        {editing?.requestId === item.requestId && <form className="grid grid-cols-2 gap-2 pb-2 sm:grid-cols-4" onSubmit={event => { event.preventDefault(); void submitCorrection(); }}>
          <label>{text("Order number", "注文番号")}<input required maxLength={50} className="block w-full rounded border bg-white px-2 py-1" value={editing.order.orderNumber} onChange={event => setEditing({ ...editing, order: { ...editing.order, orderNumber: event.target.value } })} /></label>
          <label>{text("Delivery date", "納期")}<input required type="date" min={editing.order.orderDate} className="block w-full rounded border bg-white px-2 py-1" value={editing.order.deliveryDate} onChange={event => setEditing({ ...editing, order: { ...editing.order, deliveryDate: event.target.value } })} /></label>
          <label>{text("Quantity", "数量")}<input required type="number" min={1} max={99999} className="block w-full rounded border bg-white px-2 py-1" value={editing.order.quantity} onChange={event => setEditing({ ...editing, order: { ...editing.order, quantity: Number(event.target.value) } })} /></label>
          <label>{text("Total (JPY)", "合計金額（円）")}<input required type="number" min={0} max={999999999} className="block w-full rounded border bg-white px-2 py-1" value={editing.order.orderAmount} onChange={event => setEditing({ ...editing, order: { ...editing.order, orderAmount: Number(event.target.value) } })} /></label>
          <button type="submit" disabled={!online || busy} className="rounded border border-amber-500 px-3 py-1 font-600 disabled:opacity-50">{text("Submit reviewed order", "確認した注文を送信")}</button>
          <button type="button" onClick={() => setEditing(null)} className="rounded border border-amber-400 px-3 py-1">{text("Cancel", "キャンセル")}</button>
        </form>}
      </li>)}
    </ul>}
  </aside>;
}
