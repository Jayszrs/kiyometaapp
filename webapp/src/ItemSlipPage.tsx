import { useEffect, useState } from "react";
import { AppShell, type Lang, type Page } from "./App";
import { useDialog } from "./components/AppDialog";
import { fetchWorkInstructionProduct } from "./lib/db";
import { useBillingOrders } from "./lib/useBillingOrders";
import { printBillingDocument, useBillingAction } from "./lib/billingActions";

export default function ItemSlipPage({ orderIds, onNavigate, lang, setLang }: {
  orderIds: string[]; onNavigate: (page: Page) => void; lang: Lang; setLang: (lang: Lang) => void;
}) {
  const text = (ja: string, en: string) => lang === "ja" ? ja : en;
  const dialog = useDialog();
  const orders = useBillingOrders(orderIds);
  const [numbers, setNumbers] = useState<Record<string, string>>({});
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const action = useBillingAction(() => { void dialog.alert(text("印刷を開始できませんでした。", "Could not start printing.")); });
  useEffect(() => {
    let active = true;
    setReady(false); setError(false);
    if (orders.loading || orders.error || !orders.rows.length) return;
    // Reuse repeated products and keep tablet requests bounded.
    const loadNumbers = async () => {
      const products = new Map<string, Awaited<ReturnType<typeof fetchWorkInstructionProduct>>>();
      const entries: [string, string][] = [];
      for (const order of orders.rows) {
        if (!active) return [];
        const key = order.productId || JSON.stringify([order.client, order.productName]);
        if (!products.has(key)) products.set(key, await fetchWorkInstructionProduct(order));
        const product = products.get(key);
        if (!product) throw new Error("Product not found");
        entries.push([order.id, product.productNumber]);
      }
      return entries;
    };
    void loadNumbers().then(entries => { if (active) { setNumbers(Object.fromEntries(entries)); setReady(true); } })
      .catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [orders.rows, orders.loading, orders.error, attempt]);
  const canPrint = ready && !orders.loading && !orders.error && !error && orders.rows.length > 0;
  return <AppShell onNavigate={onNavigate} title={text("現品票", "Item slips")} activePage="item-slip" noPrint showBack backTarget="search-billing" lang={lang} setLang={setLang}>
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2 print:hidden">
      <span>{orders.rows.length} {text("件", "slips")}</span>
      <button className="min-h-11 rounded bg-[#1a3458] px-6 text-white disabled:opacity-40" disabled={!canPrint || action.busy} onClick={() => { if (canPrint) void action.run(() => printBillingDocument(lang, message => dialog.alert(message))); }}>{text("印刷", "Print")}</button>
    </div>
    <main className="route-content billing-print-viewport min-h-0 flex-1 overflow-y-auto bg-slate-200 p-3 sm:p-6">
      {(orders.error || error) && <div role="alert" className="mb-3 rounded border border-red-300 bg-red-50 p-3 print:hidden">{text("受注・製品情報を取得できませんでした。", "Could not load the selected orders or products.")} <button className="min-h-11 px-4 underline" onClick={() => { orders.retry(); setAttempt(value => value + 1); }}>{text("再試行", "Retry")}</button></div>}
      {orders.loading || (!ready && !error && !orders.error && orders.rows.length > 0) ? <p role="status">{text("読み込み中…", "Loading item slips…")}</p> : null}
      {!orders.loading && !orders.rows.length && !orders.error && <p>{text("受注を選択してください。", "Select orders in Search & billing.")}</p>}
      {canPrint && <div className="billing-document item-slip-document mx-auto max-w-3xl bg-white p-4 sm:p-8">
        {orders.rows.map(order => <section className="item-slip" key={order.id} aria-label={`${text("注文番号", "Order")} ${order.orderNumber}`}>
          <table><tbody>
            <tr><th>（株）キヨメタ　{text("現品票", "Item slip")}</th><td><span>{text("注文番号", "Order No.")}</span><strong>{order.orderNumber}</strong></td></tr>
            <tr><td><span>{text("製品名", "Product")}</span><strong>{order.productName}</strong></td><td><span>{text("納入日", "Received date")}</span><span className="item-slip-blank" /></td></tr>
            <tr><td><span>{text("製品番号", "Product No.")}</span><strong>{numbers[order.id]}</strong></td><td><span>{text("数量", "Quantity")}</span><span className="item-slip-blank" /></td></tr>
          </tbody></table>
        </section>)}
      </div>}
    </main>
  </AppShell>;
}
