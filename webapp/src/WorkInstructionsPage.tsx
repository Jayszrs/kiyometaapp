import { useEffect, useRef, useState } from "react";
import { useNavigationGuard, type Lang, type OrderRecord, type Page, type Product } from "./App";
import WorkInstructionDocument from "./components/WorkInstructionDocument";
import { useDialog } from "./components/AppDialog";
import { useAuth } from "./lib/auth";
import { useDurableState } from "./lib/useDurableState";
import { fetchOrdersByIds, fetchWorkInstructionProduct, markPreparationPrinted, signProductDrawings } from "./lib/db";
import { QueuedOrderError, saveOrderDurably } from "./lib/orderOutbox";
import { isAndroidWebView, printBillingDocument } from "./lib/billingActions";
import { hasNativeBridge } from "./lib/nativeBridge";
import { workInstructionData } from "./lib/workInstructions";
import { userError } from "./lib/resultCodes";

export default function WorkInstructionsPage({ orderId, orderIds, orders, setOrders, onNavigate, returnPage, lang }: {
  orderId: string | null;
  orderIds: string[];
  orders: OrderRecord[];
  setOrders: React.Dispatch<React.SetStateAction<OrderRecord[]>>;
  onNavigate: (page: Page, mode?: undefined, orderId?: string) => void;
  returnPage: Page;
  lang: Lang;
}) {
  const { profile } = useAuth();
  const dialog = useDialog();
  const text = (en: string, ja: string) => lang === "ja" ? ja : en;
  const cached = orders.find(order => order.id === orderId) ?? null;
  const [saved, setSaved] = useState<OrderRecord | null>(cached);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const [draft, setDraft] = useDurableState<OrderRecord | null>(`checklist-form-${orderId}`, () => null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [product, setProduct] = useState<Product | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [queued, setQueued] = useState(false);
  const queuedRef = useRef(false);
  const loadGeneration = useRef(0);
  const [showDrawings, setShowDrawings] = useState(false);
  const [drawings, setDrawings] = useState<string[]>([]);
  const lock = useRef(false);
  const order = draft?.id === orderId ? draft : saved;
  const dirty = Boolean(draft && saved && JSON.stringify(draft.completedTasks ?? []) !== JSON.stringify(saved.completedTasks ?? []));
  const index = orderId ? orderIds.indexOf(orderId) : -1;

  const mergeOrder = (next: OrderRecord) => setOrders(previous => previous.some(row => row.id === next.id)
    ? previous.map(row => row.id === next.id ? next : row) : [...previous, next]);

  const load = async () => {
    const generation = ++loadGeneration.current;
    const before = { draft: draftRef.current, cached: savedRef.current };
    if (!orderId) { setLoading(false); return; }
    setLoading(true); setError("");
    try {
      const [latest] = await fetchOrdersByIds([orderId]);
      if (!latest) throw new Error(text("Order not found.", "受注が見つかりません。"));
      const fullProduct = await fetchWorkInstructionProduct(latest);
      if (generation !== loadGeneration.current) return;
      if (!fullProduct) throw new Error(text("Product not found.", "製品が見つかりません。"));
      setSaved(latest); setProduct(fullProduct); mergeOrder(latest);
      const hasDraft = before.draft && (!before.cached || JSON.stringify(before.draft.completedTasks ?? []) !== JSON.stringify(before.cached.completedTasks ?? []));
      if (!hasDraft) setDraft(null);
    } catch (failure) { if (generation === loadGeneration.current) setError(userError(failure, lang)); }
    finally { if (generation === loadGeneration.current) setLoading(false); }
  };

  useEffect(() => { void load(); return () => { loadGeneration.current += 1; }; }, [orderId]); // The page is keyed by order ID.

  useEffect(() => {
    const acknowledge = (event: Event) => {
      const { owner, submitted, saved: persisted } = (event as CustomEvent<{ owner: string; submitted: OrderRecord; saved: OrderRecord }>).detail;
      if (owner !== profile.id || persisted.id !== orderId) return;
      setSaved(persisted); mergeOrder(persisted); setQueued(false); queuedRef.current = false;
      if (JSON.stringify(draftRef.current?.completedTasks ?? []) === JSON.stringify(submitted.completedTasks ?? [])) setDraft(null);
    };
    window.addEventListener("kiyometa-order-saved", acknowledge);
    return () => window.removeEventListener("kiyometa-order-saved", acknowledge);
  }, [orderId, profile.id]);

  const save = async (): Promise<boolean> => {
    if (!order || loading || lock.current) return false;
    if (!dirty) return true;
    lock.current = true; setBusy(true); setError("");
    try {
      const persisted = await saveOrderDurably(order, profile.id, "progress");
      setSaved(persisted); mergeOrder(persisted); setDraft(null); setQueued(false); queuedRef.current = false;
      return true;
    } catch (failure) {
      if (failure instanceof QueuedOrderError) { setQueued(true); queuedRef.current = true; return true; }
      setError(userError(failure, lang)); return false;
    } finally { lock.current = false; setBusy(false); }
  };

  useNavigationGuard({ dirty: dirty && !queued, save, discard: () => setDraft(null) });

  const print = async () => {
    if (!order || loading || busy || error) return;
    if (isAndroidWebView() && !hasNativeBridge()) { await printBillingDocument(lang, message => dialog.alert(message)); return; }
    if (!await save()) return;
    lock.current = true; setBusy(true);
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await printBillingDocument(lang, message => dialog.alert(message));
      // Opening the document does not change its print status.
      if (navigator.onLine && !queuedRef.current) {
        const [latest] = await fetchOrdersByIds([order.id]);
        if (latest) {
          const printed = await markPreparationPrinted(latest, new Date().toISOString());
          setSaved(printed); mergeOrder(printed);
        }
      }
    } catch (failure) { setError(userError(failure, lang)); }
    finally { lock.current = false; setBusy(false); }
  };

  const openDrawings = async () => {
    if (!product || busy) return;
    setBusy(true);
    try {
      const signed = await signProductDrawings(product.drawingPaths);
      setDrawings(signed.filter(Boolean)); setShowDrawings(true);
    } catch (failure) { void dialog.alert(userError(failure, lang)); }
    finally { setBusy(false); }
  };

  const button = "min-h-11 rounded border border-slate-300 bg-white px-4 py-2 text-sm font-600 text-[#1a3458] active:bg-slate-200 disabled:opacity-40";
  return <div className="print-document-shell flex h-full flex-col overflow-hidden bg-white">
    <header className="flex shrink-0 flex-wrap items-center gap-2 bg-[#1a3458] px-3 py-2 print:hidden">
      <button className={button} disabled={busy} onClick={() => onNavigate(returnPage)}>{text("Back", "戻る")}</button>
      <button className={button} disabled={loading || busy || !order || Boolean(error)} onClick={() => void save().then(async ok => { if (ok) { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); onNavigate(returnPage); } })}>{text("Save & return", "登録して戻る")}</button>
      <span role="status" className="min-w-0 flex-1 px-2 text-sm text-white">{busy ? text("Processing…", "処理中…") : queued ? text("Saved on device · awaiting sync", "端末に保存済み・同期待ち") : dirty ? text("Unsaved changes", "未保存の変更") : text("Saved", "保存済み")}</span>
      {orderIds.length > 1 && <div className="flex items-center gap-2 text-sm text-white"><button className={button} disabled={busy || index <= 0} onClick={() => onNavigate("checklist", undefined, orderIds[index - 1])}>{text("Previous", "前へ")}</button><span>{index + 1} / {orderIds.length}</span><button className={button} disabled={busy || index < 0 || index >= orderIds.length - 1} onClick={() => onNavigate("checklist", undefined, orderIds[index + 1])}>{text("Next", "次へ")}</button></div>}
      <button className={button} disabled={loading || busy || !dirty || Boolean(error)} onClick={() => void save()}>{text("Save", "登録")}</button>
      <button className={button} disabled={loading || busy || !order || Boolean(error)} onClick={() => void print()}>{text("Print", "印刷")}</button>
      <button className={button} disabled={loading || busy || !product?.drawingPaths.some(Boolean)} onClick={() => void openDrawings()}>{text("CAD drawings", "CAD図面へ")}</button>
    </header>
    <main className="route-content checklist-print-content min-h-0 flex-1 overflow-y-auto p-3 sm:p-5">
      {error && <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700 print:hidden"><span>{error}</span><button className={button} disabled={busy} onClick={() => void load()}>{text("Retry", "再試行")}</button></div>}
      {loading ? <p role="status" className="p-6 text-slate-600">{text("Loading work instructions…", "作業指示書を読み込み中…")}</p>
        : order ? <WorkInstructionDocument lang={lang} data={workInstructionData(order, product)} disabled={busy || Boolean(error)} onToggle={taskIndex => {
          const completedTasks = [...(order.completedTasks ?? [])];
          completedTasks[taskIndex] = !completedTasks[taskIndex];
          setDraft({ ...order, completedTasks }); setQueued(false);
        }} /> : <p className="p-6 text-slate-600">{text("Order not found.", "受注が見つかりません。")}</p>}
    </main>
    {showDrawings && <div className="popup-backdrop fixed inset-0 z-50 overflow-y-auto bg-slate-950/80 p-4 print:hidden"><section role="dialog" aria-modal="true" aria-label={text("CAD drawings", "CAD図面")} className="mx-auto max-w-5xl rounded bg-white p-4"><div className="mb-4 flex items-center justify-between"><h2 className="font-700">{text("CAD drawings", "CAD図面")}</h2><button autoFocus className={button} onClick={() => setShowDrawings(false)}>{text("Close", "閉じる")}</button></div>{drawings.length ? drawings.map((drawing, drawingIndex) => <img key={drawingIndex} src={drawing} alt={`${text("Drawing", "図面")} ${drawingIndex + 1}`} className="mb-4 w-full" />) : <p>{text("No drawings registered.", "図面が登録されていません。")}</p>}</section></div>}
  </div>;
}
