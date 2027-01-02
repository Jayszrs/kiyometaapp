import { createPortal } from "react-dom";
import { useDeviceBackup } from "./components/DeviceBackup";
import { buildBomTree } from "./lib/bom";
import { createContext, lazy, Suspense, useContext, useState, useMemo, useEffect, useRef, useTransition } from "react";
import { useAuth, useCanDelete } from "./lib/auth";
import { fetchMasterPage, fetchClientsPage, fetchProductsPage, fetchOrdersPage, fetchOrdersForRange, fetchOrderStatusCounts, fetchProduct, fetchProductTasksByIds, markPreparationPrinted, fetchOrdersByIds, StaleOrderError, deleteOrder, upsertClient, deleteClient, upsertProduct, deleteProduct, signProductDrawings, validateDrawingFile } from "./lib/db";
import RecoveryStatus, { orderSubmissionReason } from "./components/RecoveryStatus";
import { useDurableState } from "./lib/useDurableState";
import { readRecovery, writeRecovery } from "./lib/recoveryStorage";
import { clearGuidedImport, emptyScanRouting, guidedDraftScope, guidedPages, isGuidedOrderSaved, type ScanRouting } from "./lib/guidedImport";
import { saveOrderDurably, QueuedOrderError, BlockedOrderError, EarlierOrderSubmissionError } from "./lib/orderOutbox";
import { genUUID } from "./lib/uuid";
import { addDaysJST, dateFromISO, endOfMonthJST, todayJST } from "./lib/date";
import { getScheduleCalendarDays, getScheduleCalendarRange } from "./lib/calendarRange";
import { allowedTransitions, PROGRESS_CANCELLED, transitionRejection } from "./lib/orderStatus";
import { runOcr, OcrError, getOcrRecovery, clearOcrRecovery, hasHeifHeader, isHeicPhoto, namedHeifPhoto, type OcrLine, type OcrProgress } from "./lib/ocrClient";
import { parseQuotation, type ScanFillData } from "./lib/parseQuotation";
import { findClientMatch, findProductMatch } from "./lib/scanMatching";
import { useIsTabletOrWider } from "./lib/useMediaQuery";
import UndoButton from "./components/UndoButton";
import { useDialog } from "./components/AppDialog";
import { Icon } from "./components/Icon";
import { PageLoading } from "./components/LoadingDialog";
import ModuleErrorBoundary from "./components/ModuleErrorBoundary";
import { ResizeHandle, useResizablePanel } from "./components/ResizablePanel";
import SuggestionPopover from "./components/SuggestionPopover";
import DrawingPreview from "./components/DrawingPreview";
import { supabase } from "./lib/supabaseClient";
import { subscribeRealtime } from "./lib/diagnostics";
import { useLoadingScope } from "./lib/loading";
import { useBillingAction, isAndroidWebView, printBillingDocument } from "./lib/billingActions";
import { NETWORK_RESTORED_EVENT, NETWORK_STATUS_EVENT, friendlyNetworkMessage, isConnectivityError, reportConnectivityError, reportConnectivityRestored } from "./lib/networkStatus";
import { AppError, userError } from "./lib/resultCodes";
import { hasNativeBridge, printNative, saveFileNative } from "./lib/nativeBridge";
import {
  deleteBomItem,
  fetchManufacturingOperations,
  fetchWipValuationSettings,
  fetchProductMaterialData,
  saveBomItem,
  type BomItem,
  type InventoryItem,
  type ManufacturingOperation,
} from "./lib/operations";

// Photo editing is only needed inside the quotation scanner. Keep its image
// and canvas code out of the main app bundle and load it on demand.
const PhotoEditor = lazy(() => import("./components/PhotoEditor"));

// One loader map so the same dynamic imports can be prefetched on idle. Once a
// chunk is cached, navigating to that module resolves without suspending, so
// the transition below swaps pages instantly instead of showing a loader.
const pageLoaders = {
  inventory: () => import("./InventoryPage"),
  management: () => import("./ManagementPage"),
  profile: () => import("./ProfilePage"),
  productionProgress: () => import("./ProgressBoard"),
} as const;

// ---- Types ----

type Page =
  | "home"
  | "order-entry"
  | "search-billing"
  | "invoice"
  | "client-master"
  | "product-master"
  | "delivery-slip"
  | "schedule"
  | "checklist"
  | "inventory"
  | "production-progress"
  | "management"
  | "profile";

type DeliverySlipMode = "single" | "multiple";

function preparePage(page: Page): Promise<unknown> | null {
  // Fetch data inside the destination screen, where its skeleton and menu stay usable.
  if (page === "inventory") return pageLoaders.inventory();
  if (page === "production-progress") return pageLoaders.productionProgress();
  if (page === "management") return pageLoaders.management();
  if (page === "profile") return pageLoaders.profile();
  return null;
}

function waitAtMost(promise: Promise<unknown>, milliseconds: number): Promise<void> {
  return new Promise(resolve => {
    const timer = window.setTimeout(resolve, milliseconds);
    void promise.catch(() => undefined).finally(() => {
      window.clearTimeout(timer);
      resolve();
    });
  });
}

export interface OrderRecord {
  id: string;
  productId?: string;
  orderDate: string;
  deliveryDate: string;
  client: string;
  orderNumber: string;
  productName: string;
  quantity: number;
  orderAmount: number;
  progress: string;
  requiredManhours: number;
  workedManhours: number;
  productionEndDate: string;
  orderContact: string;
  contactContents: string;
  finishTask: boolean;
  hasContact: boolean;
  completedTasks?: boolean[];
  preparationPrintStatus?: "pending" | "completed";
  preparationPrintedAt?: string;
  // Concurrency and workflow state owned by the database. version increments on
  // every successful write and is sent back as a precondition (see db.ts);
  // materialsIssued mirrors inventory_stock_applied and gates which status
  // moves are still safe.
  version?: number;
  materialsIssued?: boolean;
}

export interface Client {
  id: string;
  name: string;
  phone: string;
  email: string;
  postalCode: string;
  address: string;
  version?: number;
}

export interface ProductTask {
  content: string;
  time: number | "";
}

export interface Product {
  id: string;
  clientName: string;
  productName: string;
  productNumber: string;
  internalCompanyName: string;
  unitPrice: number | "";
  tasks: ProductTask[];
  // drawings holds what the <img> renders: a data URI while a file is being
  // picked, otherwise a short lived signed URL, or "" for an empty slot.
  // drawingPaths holds the durable Storage key for the same slots, index
  // aligned, and is the only part worth persisting. Keeping them separate is
  // what stops a save from writing an expired URL to the database.
  drawings: string[];
  drawingPaths: string[];
  version?: number;
}

type FormErrors = Record<string, string>;

// ---- Icons ----

export { AppShell, Icon };
export type { Page, DeliverySlipMode, Lang };


// ---- Sample data ----

// The office works in Japan time, so the default order date is the JST day.
// toISOString() returned the UTC day, which was the previous date for every
// entry made before 09:00 JST.
const today = todayJST();

function makeTasks(count = 54): ProductTask[] {
  return Array.from({ length: count }, () => ({ content: "", time: "" as number | "" }));
}

function makeDrawings(count = 4): string[] {
  return Array.from({ length: count }, () => "");
}

const PROGRESS_OPTIONS = [
  "Order request",
  "In preparation",
  "Preparation complete",
  "In production",
  "Complete",
  "Shipped",
];

const PROGRESS_JA: Record<string, string> = {
  "Order request": "受注",
  "In preparation": "準備中",
  "Preparation complete": "準備完了",
  "In production": "製作中",
  Complete: "完了",
  Shipped: "出荷済み",
  "Contact": "要連絡",
  Cancelled: "キャンセル",
};

const SCHEDULE_STATUS_COLORS: Record<string, string> = {
  "Order request": "bg-pink-500 text-white border-pink-600",
  "In preparation": "bg-purple-500 text-white border-purple-600",
  "Preparation complete": "bg-green-400 text-slate-800 border-green-500",
  "In production": "bg-cyan-400 text-slate-800 border-cyan-500",
  Complete: "bg-blue-600 text-white border-blue-700",
  Shipped: "bg-yellow-400 text-slate-800 border-yellow-500",
  "Contact": "bg-red-600 text-white border-red-700",
  Cancelled: "bg-slate-500 text-white border-slate-600",
};

const ARRANGEMENT_OPTIONS = [
  "Material procurement",
  "Subcontracting",
  "Machine scheduling",
  "Labor assignment",
  "No arrangement",
];

// Reduced consumption tax on the standard rate. Kept as one named constant
// because the invoice and the delivery slip both used to inline the literal
// 0.1, which meant changing the rate meant finding every copy of the number.
const TAX_RATE = 0.1;

function displayUnit(unit: string, lang: Lang): string {
  if (lang !== "ja") return unit;
  const normalized = unit.trim().toLowerCase();
  return ({ pcs: "個", pc: "個", piece: "個", pieces: "個", set: "セット", sets: "セット" } as Record<string, string>)[normalized] ?? unit;
}

// Search text can contain Kanji, Hiragana, Katakana, full-width characters,
// Latin text, or a mixture. NFKC makes width variants comparable. Converting
// Katakana to Hiragana also lets Japanese users find the same text when the
// keyboard or master data uses a different kana form.
function normalizeSuggestionText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ja-JP")
    .replace(/[\u30a1-\u30f6]/g, char => String.fromCharCode(char.charCodeAt(0) - 0x60));
}

// Delete is administrator-only (see useCanDelete). The buttons stay visible but
// disabled so the reason is discoverable instead of the control vanishing on a
// page an operator still has to use.
function deleteHint(lang: Lang) {
  return lang === "ja"
    ? "削除できるしているのは管理者のみです。取り消す場合は在庫調整やコメントで記録してください。"
    : "Only an administrator can delete. Record a correction with an inventory adjustment or a comment instead.";
}

// ---- Validation ----

const ALPHANUM = /^[a-zA-Z0-9\-_ ]*$/;
const PHONE_RE = /^[0-9\-]*$/;
const POSTAL_RE = /^\d{3}-\d{4}$/;

function validateOrder(form: OrderRecord, clients: Client[], products: Product[], lang: Lang, repeatSource?: Pick<OrderRecord, "client" | "productName"> | null, guidedSource?: ScanFillData): FormErrors {
  const e: FormErrors = {};
  const knownProduct = repeatSource ?? guidedSource;
  const sameProduct = knownProduct?.client === form.client && knownProduct?.productName === form.productName;

  if (!form.orderDate) e.orderDate = lang === "ja" ? "受注日が必要です。" : "Order date is required.";

  if (!form.deliveryDate) {
    e.deliveryDate = lang === "ja" ? "納期が必要です。" : "Delivery date is required.";
  } else if (form.orderDate && form.deliveryDate < form.orderDate) {
    e.deliveryDate = lang === "ja" ? "納期は受注日以降にしてください。" : "Delivery date must be equal to or later than the order date.";
  }

  if (!form.client) {
    e.client = lang === "ja" ? "取引先が必要です。" : "Client is required.";
  } else if (!sameProduct && !clients.some(c => c.name === form.client)) {
    e.client = lang === "ja" ? "取引先マスタに存在する取引先を選択してください。" : "Client must match an existing entry in the Client Master.";
  }

  if (form.orderNumber.length > 50) e.orderNumber = lang === "ja" ? "最大50文字です。" : "Maximum 50 characters.";
  if (repeatSource && !form.orderNumber) e.orderNumber = lang === "ja" ? "注文番号を入力してください。" : "Enter the order number for the repeat order.";

  if (!form.productName) {
    e.productName = lang === "ja" ? "製品名が必要です。" : "Product name is required.";
  } else if (form.productName.length > 100) {
    e.productName = lang === "ja" ? "最大100文字です。" : "Maximum 100 characters.";
  } else if (!sameProduct && !products.some(p => p.productName === form.productName && p.clientName === form.client)) {
    e.productName = lang === "ja" ? "製品マスタに存在する製品を選択してください。" : "Product must match an existing entry in the Product Master.";
  }

  if (!Number.isInteger(form.quantity) || form.quantity < 1 || form.quantity > 99999)
    e.quantity = lang === "ja" ? "1〜99,999 の整数で入力してください。" : "Must be a whole number between 1 and 99,999.";

  if (!Number.isInteger(form.orderAmount) || form.orderAmount < 0 || form.orderAmount > 999999999)
    e.orderAmount = lang === "ja" ? "0〜999,999,999 の整数で入力してください（小数不可）。" : "Must be a whole number from 0 to 999,999,999. No decimals.";

  if (!Number.isInteger(form.requiredManhours) || form.requiredManhours < 0 || form.requiredManhours > 9999)
    e.requiredManhours = lang === "ja" ? "0〜9,999 の整数で入力してください。" : "Must be a whole number from 0 to 9,999.";

  if (!Number.isInteger(form.workedManhours) || form.workedManhours < 0 || form.workedManhours > 9999)
    e.workedManhours = lang === "ja" ? "0〜9,999 の整数で入力してください。" : "Must be a whole number from 0 to 9,999.";
  else if (form.workedManhours > form.requiredManhours)
    e.workedManhours = lang === "ja" ? "実働時間は所要時間を超えられません。" : "Worked man-hours cannot exceed required man-hours.";

  if (form.orderContact.length > 500)
    e.orderContact = lang === "ja" ? `最大500文字です（現在 ${form.orderContact.length} 文字）。` : `Maximum 500 characters (${form.orderContact.length} used).`;

  if (form.productionEndDate && form.orderDate && form.productionEndDate < form.orderDate)
    e.productionEndDate = lang === "ja" ? "受注日より前にはできません。" : "Cannot be earlier than the order date.";
  else if (form.productionEndDate && form.deliveryDate && form.productionEndDate > form.deliveryDate)
    e.productionEndDate = lang === "ja" ? "納期より後にはできません。" : "Cannot be later than the delivery date.";

  return e;
}

function validateClient(form: Client, allClients: Client[], isNew: boolean, lang: Lang): FormErrors {
  const e: FormErrors = {};

  if (!form.name) {
    e.name = lang === "ja" ? "取引先名が必要です。" : "Client name is required.";
  } else if (form.name.length > 100) {
    e.name = lang === "ja" ? "最大100文字です。" : "Maximum 100 characters.";
  } else if (isNew && allClients.some(c => c.name === form.name)) {
    e.name = lang === "ja" ? "この取引先名は既に存在します。重複しない名前にしてください。" : "Client name must be unique. This name already exists.";
  }

  if (form.phone.length > 20) e.phone = lang === "ja" ? "最大20文字です。" : "Maximum 20 characters.";
  else if (form.phone && !PHONE_RE.test(form.phone)) e.phone = lang === "ja" ? "数字とハイフンのみ入力できます。" : "Only digits and hyphens are allowed.";

  if (form.postalCode && !POSTAL_RE.test(form.postalCode))
    e.postalCode = lang === "ja" ? "形式は「3桁-4桁」（例: 393-0011）としてください。" : "Format must be: 3 digits, hyphen, 4 digits (e.g. 393-0011).";

  if (form.address.length > 255) e.address = lang === "ja" ? "最大255文字です。" : "Maximum 255 characters.";

  return e;
}

function validateProduct(form: Product, allProducts: Product[], isNew: boolean, lang: Lang): FormErrors {
  const e: FormErrors = {};

  if (!form.productName) {
    e.productName = lang === "ja" ? "製品名が必要です。" : "Product name is required.";
  } else if (form.productName.length > 100) {
    e.productName = lang === "ja" ? "最大100文字です。" : "Maximum 100 characters.";
  }

  if (!form.productNumber) {
    e.productNumber = lang === "ja" ? "製品番号が必要です。" : "Product number is required.";
  } else if (form.productNumber.length > 50) {
    e.productNumber = lang === "ja" ? "最大50文字です。" : "Maximum 50 characters.";
  } else if (!ALPHANUM.test(form.productNumber)) {
    e.productNumber = lang === "ja" ? "英数字、ハイフン、アンダースコアのみ使用できます。" : "Only letters, numbers, hyphens, and underscores.";
  } else if (isNew && allProducts.some(p => p.clientName === form.clientName && p.productNumber === form.productNumber)) {
    e.productNumber = lang === "ja" ? "製品番号は取引先ごとに一意にする必要があります。" : "Product number must be unique per client.";
  }

  const up = form.unitPrice === "" ? NaN : Number(form.unitPrice);
  if (isNaN(up) || !Number.isInteger(up) || up < 0 || up > 99999999)
    e.unitPrice = lang === "ja" ? "0〜99,999,999 の整数で入力してください。" : "Must be a whole number from 0 to 99,999,999.";

  form.tasks.forEach((t, i) => {
    if (t.content.length > 100)
      e[`task_content_${i}`] = lang === "ja" ? `行 ${i + 1}: 最大100文字です。` : `Row ${i + 1}: maximum 100 characters.`;
    if (t.time !== "") {
      const n = Number(t.time);
      if (isNaN(n) || n < 0 || n > 999.9)
        e[`task_time_${i}`] = lang === "ja" ? `行 ${i + 1}: 0.0〜999.9 の数値で入力してください。` : `Row ${i + 1}: must be 0.0 to 999.9.`;
    }
  });

  return e;
}

// A value of only spaces is truthy, so it would pass every `!field` check above
// and reach the database as a blank-looking name. Text is trimmed once, before
// validation and before the write. trim() also removes ideographic (U+3000) and
// no-break spaces, which Japanese keyboards produce readily.
function cleanOrder(o: OrderRecord): OrderRecord {
  return {
    ...o,
    client: o.client.trim(),
    orderNumber: o.orderNumber.trim(),
    productName: o.productName.trim(),
    orderContact: o.orderContact.trim(),
    contactContents: o.contactContents.trim(),
  };
}

function cleanClient(c: Client): Client {
  return {
    ...c,
    name: c.name.trim(),
    phone: c.phone.trim(),
    email: c.email.trim(),
    postalCode: c.postalCode.trim(),
    address: c.address.trim(),
  };
}

function cleanProduct(p: Product): Product {
  return {
    ...p,
    clientName: p.clientName.trim(),
    productName: p.productName.trim(),
    productNumber: p.productNumber.trim(),
    tasks: p.tasks.map(t => ({ ...t, content: t.content.trim() })),
  };
}

// ---- UI primitives ----

function FieldLabel({ children }: { children: React.ReactNode }) {
  return <span className="block text-sm font-600 text-slate-500 mb-1">{children}</span>;
}

function FieldError({ msg }: { msg?: string }) {
  if (!msg) return null;
  return (
    <p className="flex items-center gap-1 mt-1 text-sm text-red-600">
      <Icon name="alert-triangle" size={13} className="shrink-0" />
      {msg}
    </p>
  );
}

function FieldBox({ label, error, children, className = "" }: {
  label: string; error?: string; children: React.ReactNode; className?: string;
}) {
  return (
    <div className={className}>
      <FieldLabel>{label}</FieldLabel>
      {children}
      <FieldError msg={error} />
    </div>
  );
}

export function TextInput({ value, onChange, type = "text", placeholder = "", className = "", readOnly = false, hasError = false, maxLength, step, name }: {
  value: string | number; onChange?: (v: string) => void; type?: string;
  placeholder?: string; className?: string; readOnly?: boolean;
  hasError?: boolean; maxLength?: number; step?: string; name?: string;
}) {
  const border = hasError
    ? "border-red-400 focus:border-red-500 focus:ring-red-500/20"
    : "border-slate-300 focus:border-[#1a3458] focus:ring-[#1a3458]/20";
  return (
    <input type={type} value={value} readOnly={readOnly} placeholder={placeholder} name={name}
      maxLength={maxLength} step={step}
      onClick={event => { if (type === "date" && !readOnly) event.currentTarget.showPicker?.(); }}
      onChange={e => onChange?.(e.target.value)}
      className={`w-full px-3 py-2 text-base border rounded-sm bg-white focus:outline-none focus:ring-2 transition-colors ${border} ${readOnly ? "bg-slate-50 text-slate-400 cursor-default" : ""} ${className}`} />
  );
}

function SelectInput({ value, onChange, options, hasError = false, placeholder = "select...", className = "" }: {
  value: string; onChange: (v: string) => void; options: string[]; hasError?: boolean; placeholder?: string; className?: string;
}) {
  const border = hasError
    ? "border-red-400 focus:border-red-500"
    : "border-slate-300 focus:border-[#1a3458]";
  return (
    <select value={value} onChange={e => onChange(e.target.value)}
      className={`w-full px-3 py-2 text-base border rounded-sm bg-white focus:outline-none transition-colors ${border} ${className}`}>
      {options.map(o => <option key={o} value={o}>{o || placeholder}</option>)}
    </select>
  );
}

type BtnVariant = "primary" | "action" | "danger" | "ghost" | "outline" | "info";

export function Btn({ children, onClick, variant = "outline", size = "md", disabled = false, className = "", ariaLabel, title }: {
  children: React.ReactNode; onClick?: () => void;
  variant?: BtnVariant; size?: "sm" | "md" | "lg"; disabled?: boolean; className?: string; ariaLabel?: string; title?: string;
}) {
  const vars: Record<BtnVariant, string> = {
    primary: "bg-[#1a3458] hover:bg-[#112240] text-white border-[#1a3458]",
    action: "bg-[#0d7377] hover:bg-[#0a5a5e] text-white border-[#0d7377]",
    danger: "bg-red-600 hover:bg-red-700 text-white border-red-600",
    ghost: "bg-white/10 hover:bg-white/20 text-white border-white/30",
    outline: "bg-white hover:bg-slate-50 text-slate-700 border-slate-300 hover:border-slate-400",
    info: "bg-[#dbeafe] hover:bg-[#bfdbfe] text-[#1e3a8a] border-[#93c5fd]",
  };
  const sizes = { sm: "px-3 py-1.5 text-sm gap-1.5", md: "px-4 py-2 text-base gap-2", lg: "px-6 py-2.5 text-base gap-2" };
  return (
    <button onClick={onClick} disabled={disabled} aria-label={ariaLabel} title={title}
      className={`inline-flex items-center justify-center font-600 border rounded-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${vars[variant]} ${sizes[size]} ${className}`}>
      {children}
    </button>
  );
}

export function StatusBadge({ status, small = false, lang }: { status: string; small?: boolean; lang?: Lang }) {
  return (
    <span className={`inline-block px-1.5 py-0.5 font-500 border rounded-sm ${small ? "text-xs" : "text-sm"} ${SCHEDULE_STATUS_COLORS[status] ?? "bg-slate-50 text-slate-600 border-slate-200"}`}>
      {lang === "ja" ? PROGRESS_JA[status] ?? status : status}
    </span>
  );
}

// ---- Scan routing banner ----

function ScanBanner({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-3 px-5 py-3 bg-blue-50 border-b border-blue-200 shrink-0">
      <Icon name="info" size={17} className="text-blue-600 mt-0.5" />
      <p className="text-sm text-blue-800">{message}</p>
    </div>
  );
}

function NetworkStatusBanner({ lang }: { lang: Lang }) {
  const [networkState, setNetworkState] = useState<"offline" | "service" | null>(() => navigator.onLine ? null : "offline");
  const [checking, setChecking] = useState(false);
  const [mounted, setMounted] = useState(() => !navigator.onLine);

  useEffect(() => {
    if (networkState) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), 220);
    return () => window.clearTimeout(timer);
  }, [networkState]);

  useEffect(() => {
    let checkingTimer: number | undefined;
    const retryReads = () => {
      setChecking(true);
      setNetworkState(navigator.onLine ? "service" : "offline");
      window.dispatchEvent(new Event("kiyometa-retry-reads"));
      window.clearTimeout(checkingTimer);
      checkingTimer = window.setTimeout(() => setChecking(false), 700);
    };
    const markOffline = () => { setNetworkState("offline"); setChecking(false); };
    const onNetworkStatus = (event: Event) => {
      const state = (event as CustomEvent<{ state?: "offline" | "service" }>).detail?.state;
      setNetworkState(!navigator.onLine || state === "offline" ? "offline" : "service");
      setChecking(false);
    };
    const onRestored = () => { setNetworkState(null); setChecking(false); };
    window.addEventListener("offline", markOffline);
    window.addEventListener("online", retryReads);
    window.addEventListener(NETWORK_STATUS_EVENT, onNetworkStatus);
    window.addEventListener(NETWORK_RESTORED_EVENT, onRestored);
    return () => {
      window.clearTimeout(checkingTimer);
      window.removeEventListener("offline", markOffline);
      window.removeEventListener("online", retryReads);
      window.removeEventListener(NETWORK_STATUS_EVENT, onNetworkStatus);
      window.removeEventListener(NETWORK_RESTORED_EVENT, onRestored);
    };
  }, []);

  if (!mounted) return null;
  const visible = networkState !== null;
  const offline = networkState === "offline";
  const message = lang === "ja"
    ? offline ? "オフラインです。接続が戻ると保存済みの変更を再試行します。" : "Kiyometaのサービスに接続できません。接続を確認するか、再試行してください。"
    : offline ? "Your device is offline. Saved changes will sync when the connection returns." : "Kiyometa cannot connect. Check the network or try again.";
  return (
    <div className={`network-banner-slot ${visible ? "is-visible" : "is-closing"}`} aria-hidden={!visible}>
      <div className="network-banner-clip">
        <div role="status" aria-live="polite" className="network-banner-panel flex items-center justify-between gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          <div className="flex min-w-0 items-center gap-2"><Icon name={offline ? "wifi-off" : "alert-triangle"} size={16} className="shrink-0" /><span>{message}</span></div>
          <button type="button" disabled={checking} onClick={() => { setChecking(true); setNetworkState(navigator.onLine ? "service" : "offline"); window.dispatchEvent(new Event("kiyometa-retry-reads")); window.setTimeout(() => setChecking(false), 700); }} className="shrink-0 rounded border border-amber-400 bg-white px-3 py-1.5 text-xs font-700 transition-colors hover:bg-amber-100 disabled:opacity-50">
            {checking ? (lang === "ja" ? "確認中…" : "Retrying…") : (lang === "ja" ? "再試行" : "Try again")}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---- Shell ----

// Shared so every page's header can send the operator to the screen they came
// from instead of a fixed target. Pages keep their own fallback label/target.
const BackNavContext = createContext<(() => void) | null>(null);
type NavigationGuard = { dirty: boolean; save: () => Promise<boolean>; discard: () => void; guided?: boolean };
type GuidedBrowse = { page: "client-master"; record: Client | null } | { page: "product-master"; record: Product | null } | { page: "order-entry"; record: OrderRecord | null };
type GuidedPageProps<T> = { scanRouting: ScanRouting; initialSelection?: { record: T | null }; browseGuided: (record: T | null) => void };
const NavigationGuardContext = createContext<((guard: NavigationGuard | null) => void) | null>(null);
export function useNavigationGuard(guard: NavigationGuard): void {
  const register = useContext(NavigationGuardContext);
  useEffect(() => {
    register?.(guard);
    return () => register?.(null);
  }, [register, guard.dirty, guard.save, guard.discard, guard.guided]);
}

function AppShell({ children, onNavigate, showBack = false, backTarget = "home" as Page, backLabel = "Home", title, lang, setLang, noPrint = false, activePage }: {
  children: React.ReactNode; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
  showBack?: boolean; backTarget?: Page; backLabel?: string; title?: string;
  noPrint?: boolean; activePage?: Page;
  lang?: "ja" | "en"; setLang?: (l: "ja" | "en") => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { profile } = useAuth();
  const goBack = useContext(BackNavContext);
  return (
    <div className={`flex flex-col h-full bg-[#f5f6f8] ${noPrint ? "print-document-shell" : ""}`} style={{ fontFamily: "'Work Sans', system-ui, sans-serif" }}>
      <NavDrawer open={menuOpen} onClose={() => setMenuOpen(false)} onNavigate={onNavigate} lang={lang} activePage={activePage} />
      <header className={`app-header flex items-center gap-1 px-3 py-2 sm:px-4 bg-[#1a3458] text-white shrink-0 ${noPrint ? "print:hidden" : ""}`}>
        {/* The hamburger used to be swapped out for the back arrow, so entering
            a submenu locked the operator out of the whole navigation. Both are
            now always reachable, with the hamburger held at the far left
            because it is the control they reach for most often. */}
        <button onClick={() => setMenuOpen(true)} title={lang === "ja" ? "メニュー" : "Menu"} aria-label={lang === "ja" ? "メニュー" : "Menu"} className="header-control is-button">
          <Icon name="menu" size={20} />
        </button>
        {showBack && (
          <button onClick={() => (goBack ? goBack() : onNavigate(backTarget))} title={backLabel} aria-label={backLabel} className="header-control is-button">
            <Icon name="arrow-left" size={20} />
          </button>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <img src="/app-logo.png" alt="Kiyometa" className="h-7 w-7 shrink-0 rounded object-cover" />
          <div className="min-w-0">
            <span className="block truncate text-base font-600">{title ?? "Kiyometa Order Management"}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {lang !== undefined && setLang && (
            <div className="header-control header-language">
              <ToggleSwitch
                checked={lang === "en"}
                onChange={v => setLang(v ? "en" : "ja")}
                offLabel="日本語"
                onLabel="English"
                dark
              />
            </div>
          )}
          <UndoButton lang={lang ?? "ja"} canViewAudit={profile.role === "administrator"} />
          <UserMenuButton onNavigate={onNavigate} lang={lang ?? "ja"} />
        </div>
      </header>
      <div className="app-shell-body flex-1 overflow-hidden min-h-0 flex flex-col">
        {children}
      </div>
    </div>
  );
}

export function PageContainer({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`mx-auto w-full max-w-7xl ${className}`}>{children}</div>;
}

function UserMenuButton({ onNavigate, lang }: { onNavigate: (p: Page) => void; lang: Lang }) {
  const { profile, signOut } = useAuth();
  return (
    <div className="flex items-center gap-1.5 shrink-0">
      {/* The operator keeps their username in the header, inside a wrapper so
          it never reads as text floating next to an icon. The person icon sits
          in a circle within the same control. */}
      <div className="header-control" title={`${lang === "ja" ? "プロフィール" : "My profile"} (@${profile.username})`}>
        <button onClick={() => onNavigate("profile")} className="gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/15">
            <Icon name="user" size={14} />
          </span>
          <span className="hidden max-w-[10rem] truncate text-sm font-600 md:inline">{profile.username}</span>
        </button>
      </div>
      <div className="header-control" title={lang === "ja" ? "ログアウト" : "Sign out"}>
        <button onClick={signOut} aria-label={lang === "ja" ? "ログアウト" : "Sign out"}>
          <Icon name="log-out" size={17} />
        </button>
      </div>
    </div>
  );
}

function NavDrawer({ open, onClose, onNavigate, lang = "en", activePage }: { open: boolean; onClose: () => void; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void; lang?: Lang; activePage?: Page }) {
  const { profile } = useAuth();
  const backup = useDeviceBackup();
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open, onClose]);
  const items = [
    { key: "navHome" as const, page: "home" as Page, icon: "home" },
    { key: "navOrderEntry" as const, page: "order-entry" as Page, icon: "file-text" },
    { key: "navSearchBilling" as const, page: "search-billing" as Page, icon: "search" },
    { key: "navClientMaster" as const, page: "client-master" as Page, icon: "users" },
    { key: "navProductMaster" as const, page: "product-master" as Page, icon: "package" },
    { key: "navSchedule" as const, page: "schedule" as Page, icon: "calendar" },
    { key: "navProductionProgress" as const, page: "production-progress" as Page, icon: "check-square" },
    { key: "navInventory" as const, page: "inventory" as Page, icon: "database" },
    { key: "navProfile" as const, page: "profile" as Page, icon: "user" },
    ...(profile.role === "administrator"
      ? [{ key: "navManagement" as const, page: "management" as Page, icon: "shield" }]
      : []),
  ];
  return createPortal(
    <div className={`drawer-backdrop fixed inset-0 z-50 flex ${open ? "is-open" : "is-closing"}`} aria-hidden={!open} inert={!open}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
       <nav aria-label={t("navTitle", lang)} className={`nav-drawer-panel relative h-full w-[min(18rem,88vw)] bg-white flex flex-col shadow-xl ${open ? "is-open" : "is-closing"}`}>
        <div className="flex items-center justify-between px-5 py-4 bg-[#1a3458] text-white">
          <span className="font-600 text-base">{t("navTitle", lang)}</span>
          <button onClick={onClose} className="p-1 rounded hover:bg-white/20 cursor-pointer" aria-label={lang === "ja" ? "閉じる" : "Close"}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-2">
          {items.map(item => (
            <button key={item.key} onClick={() => { onNavigate(item.page); onClose(); }}
              className={`nav-item w-full flex items-center gap-4 px-5 py-3 text-left border-b border-slate-100 cursor-pointer ${item.page === activePage ? "bg-[#1a3458]/10 hover:bg-[#1a3458]/15" : "hover:bg-slate-50"}`}>
              <span className={`flex items-center justify-center w-9 h-9 rounded text-white shrink-0 ${item.page === activePage ? "bg-[#0d7377]" : "bg-[#1a3458]"}`}>
                <Icon name={item.icon} size={16} />
              </span>
              <span className={`text-base ${item.page === activePage ? "font-700 text-[#1a3458]" : "font-600 text-slate-800"}`}>{t(item.key, lang)}</span>
            </button>
          ))}
          <button type="button" onClick={() => { onClose(); backup.open(); }}
            className="nav-item flex w-full items-center gap-4 border-b border-slate-100 px-5 py-3 text-left hover:bg-slate-50">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-[#1a3458] text-white">
              <Icon name="database" size={16} />
            </span>
            <span className="text-base font-600 text-slate-800">{lang === "ja" ? "端末バックアップ" : "Device backup"}</span>
          </button>
        </div>
        {/* The operator identity needs a wrapper with room, not a label squeezed
            next to an icon in the header. Sitting at the end of the drawer it
            reads as who this session belongs to. */}
        <div className="border-t border-slate-100 bg-slate-50 px-5 py-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#1a3458] text-white">
              <Icon name="user" size={16} />
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-700 text-slate-800">{profile.username}</p>
              <p className="text-xs text-slate-500">{profile.role === "administrator" ? "Administrator" : "Operator"}</p>
            </div>
          </div>
        </div>
      </nav>
    </div>, document.body
  );
}

// ---- Scan modal ----

const OCR_STAGES: OcrProgress[] = ["uploading", "queued", "preparing", "recognizing", "cleaning", "master"];
const LOADING_STEP_KEYS = ["scanStepUploading", "scanStepQueued", "scanStepScanning", "scanStepRetrieving", "scanStepCleaning", "scanStepMaster"] as const;

const SCAN_FIELD_LABEL: Record<string, keyof typeof LABELS> = {
  orderDate: "scanFldOrderDate",
  deliveryDate: "scanFldDeliveryDate",
  client: "scanFldClient",
  orderNumber: "scanFldOrderNumber",
  productNumber: "scanFldProductNo",
  productName: "scanFldProductName",
  quantity: "scanFldQuantity",
  unitPrice: "scanFldUnitPrice",
  orderAmount: "scanFldAmount",
  processName: "scanFldProcess",
  clientPostalCode: "scanFldPostal",
  clientAddress: "scanFldAddress",
  clientPhone: "scanFldPhone",
};

function saveErrorMessage(error: unknown, lang: Lang): string {
  if (error instanceof QueuedOrderError) return orderSubmissionReason({ reason: error.reason, state: "pending" }, lang);
  if (error instanceof BlockedOrderError) return `${error.submission.order.orderNumber || error.submission.order.productName} · ${orderSubmissionReason(error.submission, lang)}`;
  if (error instanceof EarlierOrderSubmissionError) return lang === "ja"
    ? "前回の送信結果を確認中です。今回の編集は端末の下書きに保存されています。前回の同期後にもう一度保存してください。"
    : "An earlier submission is awaiting confirmation. These edits are saved as a draft on this device. Save them after the first submission syncs.";
  return friendlyNetworkMessage(error, lang);
}

function ScanModal({ clients, products, onClose, onApply, lang }: {
  clients: Client[];
  products: Product[];
  onClose: () => void;
  onApply: (data: ScanFillData) => Promise<void>;
  lang: Lang;
}) {
  const { profile } = useAuth();
  const [ocrLines, setOcrLines] = useDurableState<OcrLine[] | null>("scan-lines", null);
  const [busy, setBusy] = useState(false);
  const [applying, setApplying] = useState(false);
  const applyingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [editedData, setEditedData] = useDurableState<ScanFillData | null>("scan-fields", null);
  const [resolvedAlerts, setResolvedAlerts] = useState<Set<string>>(() => new Set());
  const leftPanel = useResizablePanel<HTMLDivElement>({ initial: 288, min: 220, max: 460, storageKey: "kiyometa.scan.left" });
  const uploadRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<File | null>(null);
  const [editingPhoto, setEditingPhoto] = useState(false);
  const [lastScan, setLastScan] = useState<File | null>(null);
  const scanLinesRef = useRef(ocrLines);
  scanLinesRef.current = ocrLines;
  const requestRef = useRef<AbortController | null>(null);
  // Detach polling on unmount, but clear the ref so the next mount — and React
  // Strict Mode's mount → cleanup → mount — can still resume a saved scan.
  // Leaving the ref set made the resume guard below skip forever, so reopening
  // a scan that finished on the server showed an empty dialog.
  useEffect(() => () => { const inflight = requestRef.current; requestRef.current = null; inflight?.abort(); }, []);
  const custom = useMemo(
    () => ocrLines ? parseQuotation(ocrLines, lang) : null,
    [ocrLines, lang],
  );

  const [loadingStep, setLoadingStep] = useState(0);

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const chosen = e.target.files?.[0];
    const fromCamera = e.target === cameraRef.current;
    e.target.value = "";
    if (!chosen) return;
    const heif = isHeicPhoto(chosen) || await hasHeifHeader(chosen).catch(() => false);
    const file = heif ? namedHeifPhoto(chosen) : chosen;
    if (!heif && (file.type.startsWith("video/") || /\.mp4$/i.test(file.name))) {
      setError(lang === "ja" ? "動画ではなく注文書の写真またはPDFを選択してください。" : "Choose a photo or PDF of the order document.");
      return;
    }
    if (!navigator.onLine && heif) { setPhoto(null); setEditingPhoto(false); void scanFile(file); return; }
    if (fromCamera || file.type.startsWith("image/") || heif) {
      setPhoto(file); setEditingPhoto(true); setError(null);
    } else { setPhoto(null); setEditingPhoto(false); void scanFile(file); }
  };
  const scanFile = async (file?: File) => {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    if (file) setLastScan(file);
    setLoadingStep(file ? 0 : 1);
    setBusy(true);
    setError(null);
    setOcrLines(null);
    setEditedData(null);
    try {
      const lines = await runOcr(file, controller.signal, stage => {
        if (requestRef.current === controller && !controller.signal.aborted) setLoadingStep(OCR_STAGES.indexOf(stage));
      }, profile.id);
      if (controller.signal.aborted) return;
      setLoadingStep(4);
      const parsed = parseQuotation(lines, lang);
      if (!parsed.fields.some(f => f.status !== "missing" &&
        (!["productName", "processName"].includes(f.key) || f.confidence >= 0.75))) {
        setError(t("scanErrNoFields", lang));
        return;
      }
      setOcrLines(lines);
      setLoadingStep(5);
      const matchedClient = findClientMatch(clients, parsed.data.client);
      const client = matchedClient?.name ?? parsed.data.client;
      const matchedProduct = findProductMatch(products, client, parsed.data.productName, parsed.data.productNumber);
      setEditedData({
        ...parsed.data,
        client,
        // Prefer the master-stored name when OCR leaves the part-name blank.
        productName: parsed.data.productName || matchedProduct?.productName || "",
      });
      setResolvedAlerts(new Set());
    } catch (err) {
      if (requestRef.current === controller && !controller.signal.aborted) {
        if (err instanceof OcrError && (err.kind === "offline" || err.kind === "connection")) {
          setError(lang === "ja" ? "スキャンを端末に保存しました。接続が戻ると読み取りを再開します。" : "Scan saved on this device. It will resume when the connection returns.");
          reportConnectivityError(new TypeError("network connection interrupted"));
          return;
        }
        if (isConnectivityError(err)) {
          reportConnectivityError(err);
          return;
        }
        const kind = err instanceof OcrError ? err.kind : "service";
        setError(t(kind === "timeout" ? "scanErrTimeout" : kind === "unreadable" ? "scanErrNoFields"
          : kind === "auth" ? "scanErrAuth" : kind === "busy" ? "scanErrBusy"
          : kind === "size" ? "scanErrSize" : "scanErrUnreachable", lang));
      }
    } finally {
      // A resumed request can overlap the aborted one from an earlier mount;
      // only the request still recorded here may release the busy state.
      if (requestRef.current === controller) {
        requestRef.current = null;
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    const resume = () => {
      const recovery = getOcrRecovery(profile.id);
      if (recovery && (recovery.lines || navigator.onLine) && !scanLinesRef.current && !requestRef.current) void scanFile();
    };
    resume();
    window.addEventListener("online", resume);
    window.addEventListener("kiyometa-resume", resume);
    const timer = window.setInterval(resume, 30_000);
    return () => { window.removeEventListener("online", resume); window.removeEventListener("kiyometa-resume", resume); window.clearInterval(timer); };
  }, []);

  const clearCustom = () => {
    clearOcrRecovery(profile.id);
    setOcrLines(null);
    setError(null);
    setEditedData(null);
    setResolvedAlerts(new Set());
  };

  const setField = (key: keyof ScanFillData, val: string) => {
    setEditedData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        [key]: (key === "quantity" || key === "orderAmount" || key === "unitPrice") ? (Number(val.normalize("NFKC").replace(/[,¥￥\s]/g, "")) || 0) : val,
      };
    });
    // Choosing a reading or retyping the field answers its ambiguity alert, so
    // the bubble clears itself without a separate dismiss control.
    setResolvedAlerts(prev => prev.has(`ambiguous:${key}`) ? prev : new Set(prev).add(`ambiguous:${key}`));
  };

  // Both matchers normalise every candidate string, so recomputing them on each
  // keystroke in the editable fields made typing in this dialog scan the whole
  // client and product tables per character.
  const matchedClient = useMemo(
    () => editedData ? findClientMatch(clients, editedData.client) : undefined,
    [clients, editedData?.client],
  );
  const clientExists = !!matchedClient;
  const productExists = useMemo(
    () => editedData
      ? !!findProductMatch(products, matchedClient?.name ?? editedData.client, editedData.productName, editedData.productNumber)
      : false,
    [products, matchedClient?.name, editedData?.client, editedData?.productName, editedData?.productNumber, editedData],
  );

  // Each warning is its own bubble and clears as soon as the form resolves it:
  // an ambiguity alert clears when its field is edited, a mismatch when the
  // numbers add up again, a missing alert when the field is filled in.
  const isEmptyValue = (v: unknown) => v === undefined || v === null || v === "" || v === 0;
  const mismatchActive = !!editedData && editedData.quantity > 0 && editedData.unitPrice > 0 && editedData.orderAmount > 0
    && Math.abs(editedData.quantity * editedData.unitPrice - editedData.orderAmount) > 0.01;
  const visibleAlerts = (custom?.alerts ?? []).filter(a => {
    if (a.kind === "ambiguous") return !resolvedAlerts.has(a.id);
    if (a.kind === "multiItem") return true;
    if (a.kind === "mismatch") return mismatchActive;
    return a.key ? isEmptyValue(editedData?.[a.key]) : true;
  });

return (
    <div className="popup-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/50" onClick={applying ? undefined : onClose} />
      <div className="popup-panel relative w-full max-w-4xl bg-white rounded-sm shadow-2xl flex flex-col max-h-[88vh] border border-slate-200">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div className="flex items-center gap-3">
            <Icon name="scan" size={20} className="text-[#1a3458]" />
            <h2 className="text-lg font-700 text-slate-800">{t("scanModalTitle", lang)}</h2>
          </div>
          <button onClick={onClose} disabled={applying} className="p-1.5 rounded hover:bg-slate-100 cursor-pointer transition-colors">
            <Icon name="close" size={18} className="text-slate-500" />
          </button>
        </div>

        <div className="flex flex-1 overflow-hidden">
          <div ref={leftPanel.panelRef} className="w-72 shrink-0 border-r border-slate-200 bg-slate-50 flex flex-col overflow-y-auto">
            <div className="px-4 py-4 space-y-3 shrink-0">
              <div className="flex items-center gap-2">
                {busy && <Icon name="loader" size={14} className="text-[#1a3458] animate-spin" />}
                <p className="text-sm font-600 text-slate-600">
                  {busy ? t("workingOnDoc", lang) : t("captureHeading", lang)}
                </p>
              </div>
              <input hidden type="file" ref={uploadRef} accept="image/*,.heic,.heif,.pdf,.mp4" onChange={handleFile} />
              <input hidden type="file" ref={cameraRef} accept="image/*" capture="environment" onChange={handleFile} />
              <div className="grid grid-cols-1 gap-2">
                <Btn variant="outline" onClick={() => uploadRef.current?.click()} disabled={busy || applying || editingPhoto}>
                  <Icon name="upload" size={15} /> {t("scanUploadDoc", lang)}
                </Btn>
                <Btn variant="outline" onClick={() => cameraRef.current?.click()} disabled={busy || applying || editingPhoto}>
                  <Icon name="camera" size={15} /> {t("scanTakePhoto", lang)}
                </Btn>
              </div>
              {error && (
                <p className="flex items-start gap-1.5 text-sm text-red-700">
                  <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" /> {error}
                </p>
              )}
              {!busy && !editingPhoto && ((error && (lastScan || getOcrRecovery(profile.id))) || (!custom && getOcrRecovery(profile.id)) || photo) && (
                <div className="grid grid-cols-1 gap-2">
                  {error && (lastScan || getOcrRecovery(profile.id)) && <Btn variant="info" onClick={() => void scanFile(getOcrRecovery(profile.id) ? undefined : lastScan ?? undefined)}>{lang === "ja" ? "再試行" : "Retry scan"}</Btn>}
                  {!custom && getOcrRecovery(profile.id) && <Btn variant="info" onClick={clearCustom}>{t("scanDiscard", lang)}</Btn>}
                  {photo && <Btn variant="info" onClick={() => setEditingPhoto(true)}>{lang === "ja" ? "写真を再編集" : "Edit photo again"}</Btn>}
                </div>
              )}
              {busy && (
                <div className="pt-1 space-y-1.5">
                  {LOADING_STEP_KEYS.map((key, i) => (
                    <div key={key} className={`flex items-center gap-2 text-sm ${i <= loadingStep ? "text-slate-700" : "text-slate-400"}`}>
                      {i < loadingStep ? (
                        <Icon name="check" size={14} className="text-green-600 shrink-0" />
                      ) : i === loadingStep ? (
                        <Icon name="loader" size={14} className="text-[#1a3458] animate-spin shrink-0" />
                      ) : (
                        <span className="w-3.5 h-3.5 rounded-full border border-slate-300 shrink-0" />
                      )}
                      <span className={i === loadingStep ? "font-600" : ""}>{t(key, lang)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {custom && (
              <div className="px-4 py-4 border-t border-slate-200 space-y-3 shrink-0">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-600 text-slate-700 min-w-0">
                    {t("scanParsedAs", lang)} <span className="font-700 text-[#1a3458]">{custom.title}</span>
                  </p>
                  <button onClick={clearCustom} className="flex items-center gap-1 shrink-0 text-xs font-600 text-slate-500 border border-slate-300 rounded-sm px-2 py-1 hover:text-red-700 hover:border-red-300 cursor-pointer transition-colors">
                    <Icon name="close" size={12} /> {t("scanDiscard", lang)}
                  </button>
                </div>

                <div className="flex flex-col gap-1.5 text-sm">
                  <span className={`flex items-center gap-1.5 ${clientExists ? "text-green-700" : "text-amber-700"}`}>
                    <Icon name={clientExists ? "check" : "alert-triangle"} size={14} />
                    {t(clientExists ? "scanClientFound" : "scanClientNotFound", lang)}
                  </span>
                  <span className={`flex items-center gap-1.5 ${productExists ? "text-green-700" : "text-amber-700"}`}>
                    <Icon name={productExists ? "check" : "alert-triangle"} size={14} />
                    {t(productExists ? "scanProductFound" : "scanProductNotFound", lang)}
                  </span>
                </div>

                {visibleAlerts.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {visibleAlerts.map(a => {
                      const key = a.key;
                      const chosen = key ? String(editedData?.[key] ?? "") : "";
                      return (
                        <div key={a.id}
                          className="text-sm rounded-sm px-3 py-2 space-y-2 text-amber-800 bg-amber-50 border border-amber-100">
                          <p>{a.message}</p>
                          {a.candidates && key && (
                            <div className="flex flex-wrap gap-2">
                              {a.candidates.map(candidate => (
                                <button key={candidate} type="button" aria-pressed={chosen === candidate}
                                  onClick={() => setField(key, candidate)}
                                  className={`max-w-full break-words text-left border rounded-sm px-2 py-2 cursor-pointer text-xs ${chosen === candidate ? "border-[#1a3458] bg-[#1a3458] text-white" : "border-amber-300 bg-white text-slate-700"}`}>
                                  {chosen === candidate && <span aria-hidden="true">✓ </span>}{candidate}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <ResizeHandle label={t("resizePanel", lang)} {...leftPanel.handleProps} />

          <main className="flex-1 overflow-y-auto min-w-0">
            {editingPhoto && photo ? <Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-sm text-slate-600">{lang === "ja" ? "写真編集を準備しています…" : "Preparing photo editor…"}</div>}><PhotoEditor key={photo.lastModified + photo.name} file={photo} lang={lang}
              onCancel={() => setEditingPhoto(false)}
              onRetake={() => cameraRef.current?.click()}
              onConfirm={file => { setEditingPhoto(false); void scanFile(file); }} /></Suspense> : !custom ? (
              busy ? (
                <div className="h-full flex flex-col items-center justify-center gap-6 px-8">
                  <div className="w-full max-w-sm">
                    <div className="mt-4 flex flex-col gap-2">
                      {LOADING_STEP_KEYS.map((key, i) => (
                        <div key={key} className={`flex items-center gap-2.5 text-sm ${i < loadingStep ? "text-slate-500" : i === loadingStep ? "font-600 text-[#1a3458]" : "text-slate-400"}`}>
                          {i < loadingStep ? (
                            <Icon name="check" size={15} className="text-green-600 shrink-0" />
                          ) : i === loadingStep ? (
                            <Icon name="loader" size={15} className="text-[#1a3458] animate-spin shrink-0" />
                          ) : (
                            <span className="w-4 h-4 rounded-full border border-slate-300 shrink-0" />
                          )}
                          {t(key, lang)}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="h-full flex flex-col items-center justify-center gap-5 px-8 text-center">
                  <Icon name="scan" size={52} className="text-slate-200" />
                  <div className="space-y-1.5">
                    <p className="text-base font-600 text-slate-600">{t("scanNoDocTitle", lang)}</p>
                    <p className="text-sm text-slate-400">{t("scanNoDocBody", lang)}</p>
                  </div>
                </div>
              )
            ) : (
              <div className="grid grid-cols-2 gap-x-5 gap-y-4 p-5">
                {custom.fields.map((f, i) => {
                  const dataKey = f.key;
                  const value = editedData?.[dataKey];
                  const val = f.status === "missing" && value === 0 ? "" : String(value ?? f.source);
                  return (
                    <div key={i} className="flex flex-col gap-1">
                      <label htmlFor={`scan-field-${dataKey}`} className="text-sm font-600 text-slate-700">
                        {SCAN_FIELD_LABEL[f.key] ? t(SCAN_FIELD_LABEL[f.key], lang) : f.label}
                      </label>
                      {dataKey ? (
                        <input
                          id={`scan-field-${dataKey}`}
                          type={dataKey === "orderDate" || dataKey === "deliveryDate" ? "date" : ["quantity", "unitPrice", "orderAmount"].includes(dataKey) ? "number" : "text"}
                          step="any"
                          value={val}
                          placeholder={f.status === "missing" ? t("scanNotFound", lang) : undefined}
                          onChange={e => setField(dataKey, e.target.value)}
                          className="w-full px-2.5 py-1.5 text-sm font-mono border border-slate-200 rounded-sm focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:ring-[#1a3458]/20 bg-white transition-colors"
                        />
                      ) : (
                        <span className="text-sm font-mono text-slate-400">{f.source}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </main>
        </div>

        <div className="flex items-center gap-3 px-5 py-4 border-t border-slate-200">
          <Btn variant="outline" onClick={onClose} disabled={applying}>{t("scanCancel", lang)}</Btn>
          <div className="flex-1" />
          {custom && !editingPhoto && !busy && (
            <Btn variant="primary" size="lg" disabled={!editedData || applying} onClick={async () => {
              if (!editedData || applyingRef.current) return;
              applyingRef.current = true;
              setApplying(true);
              try { await onApply(editedData); }
              finally { applyingRef.current = false; setApplying(false); }
            }}>
              <Icon name="check" size={16} />
              {clientExists && productExists ? t("scanApply", lang) : t("scanGuidedImport", lang)}
            </Btn>
          )}
        </div>
      </div>
    </div>
  );
}

// ---- Page: Home ----

function HomePage({ orders, onNavigate, onOpenScan, lang, setLang }: { orders: OrderRecord[]; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void; onOpenScan: () => void; lang: Lang; setLang: (l: Lang) => void }) {
  const { profile } = useAuth();
  const isWide = useIsTabletOrWider();
  const nowJst = new Date().toLocaleString("en-US", { timeZone: "Asia/Tokyo" });
  const dateStr = new Date(nowJst).toLocaleDateString(lang === "ja" ? "ja-JP" : "en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  const jstHour = new Date(nowJst).getHours();
  const greetingKey = jstHour < 11 ? "greetingMorning" : jstHour < 18 ? "greetingDay" : "greetingEvening";
  const [statusCounts, setStatusCounts] = useState(() => ({
    inProduction: orders.filter(o => o.progress === "In production").length,
    shipped: orders.filter(o => o.progress === "Shipped").length,
  }));
  useEffect(() => {
    const controller = new AbortController();
    void fetchOrderStatusCounts(controller.signal).then(setStatusCounts).catch(error => {
      if (!controller.signal.aborted) reportConnectivityError(error);
    });
    return () => controller.abort();
  }, []);
  const inProd = statusCounts.inProduction;
  const shipped = statusCounts.shipped;

  // Every module in the drawer belongs here too. Schedule had been left out of
  // this list, so the sections grid silently offered only 7 of the 8 modules.
  const quickNav = [
    { label: t("orderEntry", lang), desc: "Create and manage orders", page: "order-entry" as Page, icon: "file-text" },
    { label: t("searchBilling", lang), desc: "Search orders, print invoices and delivery slips", page: "search-billing" as Page, icon: "search" },
    { label: t("clientMaster", lang), desc: "View and edit client information", page: "client-master" as Page, icon: "users" },
    { label: t("productMaster", lang), desc: "View and edit product specifications", page: "product-master" as Page, icon: "package" },
    { label: t("navSchedule", lang), desc: "Production plan and due dates", page: "schedule" as Page, icon: "calendar" },
    { label: t("navProductionProgress", lang), desc: "Track each manufacturing process by order", page: "production-progress" as Page, icon: "check-square" },
    { label: t("navInventory", lang), desc: "Materials, purchasing, and stock mutations", page: "inventory" as Page, icon: "database" },
    { label: t("navProfile", lang), desc: "Photo and employee details", page: "profile" as Page, icon: "user" },
    ...(profile.role === "administrator" ? [
      { label: t("navManagement", lang), desc: "Employee access and activity history", page: "management" as Page, icon: "shield" },
    ] : []),
  ];

  return (
    <AppShell onNavigate={onNavigate} title={t("appTitle", lang)} activePage="home" lang={lang} setLang={setLang}>
      <div className="route-content page-enter flex-1 overflow-y-auto">
        <div className="border-b border-slate-200 bg-white">
          <PageContainer className="flex flex-col gap-3 px-4 pb-5 pt-6 sm:flex-row sm:items-end sm:justify-between sm:px-8 sm:pt-7">
            <div>
              <h1 className="text-2xl font-700 text-[#1a3458]">{t(greetingKey, lang)}</h1>
              <p className="text-base text-slate-500 mt-1">{dateStr}</p>
            </div>
            <p className="text-sm text-slate-500 sm:text-right">
              <span className="font-600 text-slate-700">{inProd}</span>{t("inProdSuffix", lang)},{" "}
              <span className="font-600 text-slate-700">{shipped}</span>{t("shippedSuffix", lang)}
            </p>
          </PageContainer>
        </div>

        <PageContainer className="space-y-6 px-4 py-5 sm:px-8 sm:py-6">

          {/* Row 1: Quick actions */}
          <div className="grid grid-cols-1 gap-3 min-[390px]:grid-cols-2">
            <button onClick={() => onNavigate("order-entry")}
              className="flex items-center gap-3 px-5 py-4 bg-[#1a3458] text-white rounded-sm hover:bg-[#112240] transition-colors cursor-pointer">
              <Icon name="plus" size={20} className="text-blue-200 shrink-0" />
              <span className="font-700 text-base">{t("newOrder", lang)}</span>
            </button>
            <button onClick={onOpenScan}
              className="flex items-center gap-3 px-5 py-4 bg-white border border-slate-200 rounded-sm hover:border-[#1a3458] transition-colors cursor-pointer group">
              <Icon name="scan" size={20} className="text-slate-400 group-hover:text-[#1a3458] transition-colors shrink-0" />
              <span className="font-700 text-base text-slate-800">{t("scanButton", lang)}</span>
            </button>
          </div>

          {/* Row 2: Sections */}
          <div>
            <p className="text-xs font-700 text-slate-400 mb-2">{t("sectionsHeader", lang)}</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {quickNav.map(item => (
                <button key={item.label} onClick={() => onNavigate(item.page)}
                  className="flex flex-col items-center gap-2 px-4 py-4 bg-white border border-slate-200 rounded-sm hover:border-[#1a3458] hover:bg-slate-50 cursor-pointer transition-colors text-center">
                  <span className="flex items-center justify-center w-9 h-9 rounded bg-[#f0f4f8] text-[#1a3458]">
                    <Icon name={item.icon} size={18} />
                  </span>
                  <span className="text-sm font-600 text-slate-800 leading-tight">{item.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Row 3: Recent orders */}
          <section>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-base font-700 text-slate-700">{t("recentOrders", lang)}</h2>
              <button onClick={() => onNavigate("order-entry")}
                className="flex items-center gap-1 text-sm text-[#0d7377] hover:text-[#0a5a5e] font-600 cursor-pointer transition-colors">
                {t("viewAll", lang)} <Icon name="chevron-right" size={14} />
              </button>
            </div>
            <div className="overflow-hidden rounded-sm border border-slate-200 bg-white">
              {/* Both layouts used to be built at once, with CSS hiding one of
                  them. That doubled the rows and event props for every list on
                  the page. Now only the layout that matches the screen is
                  rendered. `isWide` is exactly Tailwind's sm breakpoint. */}
              {!isWide && (
              <div className="divide-y divide-slate-100">
                {orders.map(o => (
                    <button key={o.id} type="button" onClick={() => onNavigate("order-entry")}
                      className="row-culled block w-full space-y-3 p-4 text-left transition-colors hover:bg-slate-50">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="break-words font-700 text-slate-800">{o.productName}</p>
                        <p className="mt-0.5 truncate text-sm text-slate-500">{o.client}</p>
                      </div>
                      <StatusBadge status={o.progress} lang={lang} />
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      <div>
                        <p className="text-xs font-600 text-slate-400">{t("amountLabel", lang)}</p>
                        <p className="mt-0.5 font-mono font-700 text-slate-700">¥{o.orderAmount.toLocaleString()}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs font-600 text-slate-400">{t("deliveryLabel", lang)}</p>
                        <p className="mt-0.5 font-mono text-slate-600">{o.deliveryDate}</p>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
              )}
              {isWide && (
              <table className="w-full border-collapse text-base">
                <thead>
                  <tr className="border-b border-slate-200">
                    <th className="text-left px-4 py-2.5 text-sm font-600 text-slate-500">{t("productNameLabel", lang)}</th>
                    <th className="text-left px-4 py-2.5 text-sm font-600 text-slate-500">{t("clientLabel", lang)}</th>
                    <th className="text-right px-4 py-2.5 text-sm font-600 text-slate-500">{t("amountLabel", lang)}</th>
                    <th className="text-left px-4 py-2.5 text-sm font-600 text-slate-500">{t("progressLabel", lang)}</th>
                    <th className="text-right px-4 py-2.5 text-sm font-600 text-slate-500">{t("deliveryLabel", lang)}</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map(o => (
                    <tr key={o.id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50 cursor-pointer transition-colors" onClick={() => onNavigate("order-entry")}>
                      <td className="px-4 py-3 font-500 text-slate-800">{o.productName}</td>
                      <td className="px-4 py-3 text-sm text-slate-500">{o.client.split(" ")[0]}</td>
                      <td className="px-4 py-3 text-right font-mono text-sm text-slate-700">¥{o.orderAmount.toLocaleString()}</td>
                      <td className="px-4 py-3"><StatusBadge status={o.progress} lang={lang} /></td>
                      <td className="px-4 py-3 text-right font-mono text-sm text-slate-500">{o.deliveryDate}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              )}
            </div>
          </section>

        </PageContainer>
      </div>
    </AppShell>
  );
}

// ---- Page 1: Order entry ----

// ---- Translations ----

const LABELS = {
  displayOrder:       { ja: "表示順",           en: "Display Order" },
  sortBy:             { ja: "並び替え基準",      en: "Sort by" },
  deliveryDate:       { ja: "納期",             en: "Delivery Date" },
  orderDate:          { ja: "受注日",           en: "Order Date" },
  direction:          { ja: "方向",             en: "Direction" },
  ascending:          { ja: "昇順",             en: "Ascending ↑" },
  descending:         { ja: "降順",             en: "Descending ↓" },
  filter:             { ja: "絞り込み",          en: "Filter" },
  progress:           { ja: "進捗状況",          en: "Progress" },
  "Order request":    { ja: "発注依頼",          en: "Order request" },
  "In preparation":   { ja: "準備中",            en: "In preparation" },
  "Preparation complete": { ja: "準備完了",      en: "Preparation complete" },
  "In production":    { ja: "製作中",            en: "In production" },
  "Complete":         { ja: "完了",             en: "Complete" },
  "Shipped":          { ja: "出荷済み",          en: "Shipped" },
  orderDateLabel:     { ja: "受注日",           en: "Order Date" },
  deliveryDateLabel:  { ja: "納期",             en: "Delivery Date" },
  client:             { ja: "取引先",           en: "Client" },
  orderNumber:        { ja: "注文番号",          en: "Order Number" },
  productName:        { ja: "製品名",           en: "Product Name" },
  productNumber:      { ja: "製品番号",          en: "Product Number" },
  quantity:           { ja: "数量",             en: "Quantity" },
  orderAmount:        { ja: "受注金額",          en: "Order Amount" },
  autoBadge:          { ja: "自動",             en: "Auto" },
  yenUnit:            { ja: "円",              en: "¥" },
  manhours:           { ja: "工数",             en: "Man-hours" },
  requiredManhours:   { ja: "必要工数",          en: "Required" },
  workedManhours:     { ja: "作業工数",          en: "Worked" },
  remainingManhours:  { ja: "残り工数",          en: "Remaining" },
  productionEndDate:  { ja: "製作終了日",        en: "Production End Date" },
  progressStatus:     { ja: "進捗状況",          en: "Progress Status" },
  finishTask:         { ja: "終了作業",          en: "Finish Task" },
  done:               { ja: "完了",             en: "Done" },
  pending:            { ja: "未完了",            en: "Pending" },
  contact:            { ja: "連絡",             en: "Contact" },
  contactOff:         { ja: "オフ",             en: "Off" },
  contactOn:          { ja: "要手配",           en: "Required Arrangements" },
  orderContact:       { ja: "注文連絡",          en: "Order Contact" },
  contactContents:    { ja: "連絡内容",          en: "Contact Contents" },
  scanHint:           { ja: "注文書からフォームを自動入力", en: "Auto-fill from order document" },
  scanButton:         { ja: "注文書スキャン",     en: "Scan order document" },
  calc:               { ja: "計算",             en: "Calc" },
  searchBilling:      { ja: "検索・請求",        en: "Search & billing" },
  newButton:          { ja: "新規",             en: "New" },
  saveButton:         { ja: "保存",             en: "Save" },
  deleteButton:       { ja: "削除",             en: "Delete" },
  selectPlaceholder:  { ja: "選択...",          en: "select..." },
  searchItem:         { ja: "検索アイテム",      en: "Search Item" },
  searchPlaceholder:  { ja: "製品名・取引先",     en: "Product / Client" },
  deliveryDateFilter: { ja: "納期日",           en: "Delivery Date Filter" },
  toggleOff:          { ja: "オフ",             en: "Off" },
  toggleOn:           { ja: "オン",             en: "On" },
  afterDate:          { ja: "以降",             en: "After this date" },
  calendarDisplay:    { ja: "カレンダーに表示",   en: "Show on calendar" },
  searchPeriod:       { ja: "検索期間",          en: "Search Period" },
  sameDay:            { ja: "同日",             en: "Same Day" },
  oneMonth:           { ja: "1ヶ月",            en: "One Month" },
  fromLabel:          { ja: "自",              en: "From" },
  toLabel:            { ja: "至",              en: "To" },
  clientSection:      { ja: "取引先",           en: "Client" },
  statusSection:      { ja: "状態",             en: "Status" },
  selectOrders:       { ja: "対象注文",          en: "Orders to include" },
  dlvPrefix:          { ja: "納",              en: "Dlv" },
  orderNoPrefix:      { ja: "注文",             en: "Order No." },
  partNoPrefix:       { ja: "製番",             en: "Part No." },
  unitPriceLabel:     { ja: "単価",             en: "Unit Price" },
  qtyLabel:           { ja: "数量",             en: "Quantity" },
  taxExclAmount:      { ja: "税抜金額",          en: "Tax-excl. Amount" },
  qtyUnit:            { ja: "個",              en: "units" },
  prePrepPrint:       { ja: "準備印刷",      en: "Preparation Print" },
  singleSlipPrint:    { ja: "単一納品書印刷",     en: "Single Delivery Slip Print" },
  multipleSlipPrint:  { ja: "複数納品書印刷",     en: "Multiple Delivery Slip Print" },
  invoicePrint:       { ja: "請求書印刷",        en: "Invoice Print" },
  csvCreate:          { ja: "CSV作成",          en: "CSV Creation" },
  errorBanner:        { ja: "保存前に以下のエラーを修正してください。", en: "Please correct the following errors before saving:" },
  clientMaster:       { ja: "取引先マスタ",      en: "Client Master" },
  backButton:         { ja: "ホーム",           en: "Home" },
  searchClients:      { ja: "取引先を検索...",   en: "Search clients..." },
  clientDetails:      { ja: "取引先詳細",        en: "Client Details" },
  editingPrefix:      { ja: "編集中",           en: "Editing" },
  newClient:          { ja: "新規取引先",        en: "New Client" },
  clientNameLabel:    { ja: "取引先名",          en: "Client name" },
  phoneNumber:        { ja: "電話番号",          en: "Phone number" },
  emailAddress:       { ja: "メールアドレス",     en: "Email address" },
  postalCodeLabel:    { ja: "郵便番号",          en: "Postal code" },
  addressLabel:       { ja: "住所",             en: "Address" },
  noClientsFound:     { ja: "該当する取引先が見つかりません", en: "No clients found" },
  saveAndContinue:    { ja: "保存して続行",       en: "Save & continue" },
  addressAutoFill:    { ja: "[自動] 郵便番号 {postal} の住所", en: "[Auto-filled] Address for postal code {postal}" },
  productMaster:      { ja: "製品マスタ",        en: "Product Master" },
  searchItemPlaceholder: { ja: "製品名・品番・社内名称を検索...", en: "Search name, drawing no., or internal name..." },
  appTitle:         { ja: "キヨメタ受注管理",   en: "Kiyometa Order Management" },
  greeting:         { ja: "おはようございます",   en: "Good morning" },
  greetingMorning:  { ja: "おはようございます",   en: "Good morning" },
  greetingDay:      { ja: "こんにちは",          en: "Good afternoon" },
  greetingEvening:  { ja: "こんばんは",          en: "Good evening" },
  navTitle:         { ja: "ナビゲーション",       en: "Navigation" },
  navHome:          { ja: "ホーム",            en: "Home" },
  navOrderEntry:    { ja: "受注入力",           en: "Order entry" },
  navSearchBilling: { ja: "検索・請求",         en: "Search & billing" },
  navClientMaster:  { ja: "取引先マスタ",        en: "Client master" },
  navProductMaster: { ja: "製品マスタ",          en: "Product master" },
  navSchedule:      { ja: "生産計画",           en: "Schedule" },
  navProductionProgress: { ja: "製作工程進捗", en: "Production stage progress" },
  navInventory:     { ja: "在庫管理",           en: "Inventory" },
  navProfile:       { ja: "マイプロフィール",   en: "My profile" },
  navManagement:    { ja: "権限管理",           en: "Role management" },
  inProdSuffix:     { ja: "件 製作中",           en: " in production" },
  shippedSuffix:    { ja: "件 出荷済み",         en: " shipped" },
  newOrder:         { ja: "新規",              en: "New order" },
  sectionsHeader:   { ja: "セクション",          en: "Sections" },
  orderEntry:       { ja: "受注登録",           en: "Order entry" },
  recentOrders:     { ja: "最近の受注",          en: "Recent orders" },
  viewAll:          { ja: "すべて見る",          en: "View all" },
  clientLabel:      { ja: "取引先",             en: "Client" },
  amountLabel:      { ja: "受注金額",           en: "Amount" },
  progressLabel:    { ja: "進捗状況",           en: "Progress" },
  deliveryLabel:    { ja: "納期",              en: "Delivery" },
  invoiceTitle:     { ja: "請求書",             en: "Invoice" },
  prevPage:         { ja: "前へ",              en: "Previous page" },
  nextPage:         { ja: "次へ",              en: "Next page" },
  printButton:      { ja: "印刷",              en: "Print" },
  pageOf:           { ja: "{c} / {t}",         en: "page {c} of {t}" },
  billingDateLabel: { ja: "請求日",             en: "Billing date" },
  paymentDeadline:  { ja: "お支払い期限",        en: "Payment deadline" },
  subjectPrefix:    { ja: "件名:",             en: "Subject:" },
  totalAmount:      { ja: "合計金額",           en: "Total Amount" },
  taxRate:          { ja: "税率",              en: "Tax Rate" },
  taxAmount:        { ja: "消費税額",           en: "Tax Amount" },
  billedAmount:     { ja: "お請求金額",         en: "Billed Amount" },
  invoiceAmount:    { ja: "金額",              en: "Amount" },
  itemLabel:        { ja: "品目",              en: "Product / Item" },
  sendersCompany:   { ja: "株式会社キヨメタ",     en: "Kiyometa" },
  returnButton:     { ja: "戻る",              en: "Return" },
  orderNotFound:    { ja: "注文が見つかりません。", en: "Order not found." },
  tasksButton:      { ja: "製作工程の進捗",       en: "Production Stage Progress" },
  saveAndReturn:    { ja: "登録して戻る",        en: "Save & Return" },
  toCad:            { ja: "CAD図面へ",          en: "To CAD" },
  taskLabelPrefix:  { ja: "作業",              en: "Task " },
  deliverySlipTitle: { ja: "納品書",            en: "Delivery slip" },
  inCharge:         { ja: "担当",              en: "In charge" },
  deliveryConditions:{ ja: "納入条件",          en: "Delivery conditions" },
  paymentTerms:     { ja: "お支払い条件",        en: "Payment terms" },
  orderNoLabel:     { ja: "発注 No.",           en: "Order No." },
  consumptionTax:   { ja: "消費税",             en: "Consumption tax" },
  taxIncludedAmount:{ ja: "税込金額",           en: "Tax-included amount" },
  scheduleTitle:    { ja: "生産スケジュール",     en: "Schedule & Capacity" },
  scheduleFilter:   { ja: "状態フィルタ",        en: "Status filter" },
  remainingHeads:   { ja: "残",               en: "Remaining" },
  headsUnit:        { ja: "人",               en: "heads" },
  orderDetailsHeader:{ ja: "受注詳細",          en: "Order Details" },
  selectBlockHint:  { ja: "カレンダーのタスクブロックを選択すると、詳細を表示・編集できます。", en: "Select a task block on the calendar to view and edit its details." },
  deliveryMargin:   { ja: "納期余裕",           en: "Delivery Margin" },
  dayUnit:          { ja: "日",               en: "days" },
  saved:            { ja: "保存しました",        en: "Saved" },
  noProductsFound:    { ja: "該当する製品が見つかりません", en: "No products found" },
  productNameLabel:   { ja: "製品名",           en: "Product name" },
  productNumberLabel: { ja: "製品番号",          en: "Product number" },
  unitPriceYen:       { ja: "単価 (円)",        en: "Unit price (¥)" },
  drawings:           { ja: "図面 (1-{n})",     en: "Drawings (1-{n})" },
  drawingLabel:       { ja: "図面",             en: "Drawing" },
  addImage:           { ja: "クリックして画像を追加", en: "Tap or click to add an image" },
  addDrawingSlots:    { ja: "画像スロットを追加",  en: "Add more drawing slots" },
  drawingSignFailed:  { ja: "保存済みの画像を読み込めませんでした。触及していない他の項目は保存できます。この製品を開き直すと再試行します。", en: "Stored images could not be loaded. Other untouched fields can still be saved; reopening this product will retry." },
  drawingLoading:     { ja: "画像を読み込み中…", en: "Loading image…" },
  drawingUnavailable: { ja: "画像を表示できません", en: "Image unavailable" },
  totalRequiredTime:  { ja: "総必要時間",          en: "Total required time" },
  autoCalculated:     { ja: "自動計算",            en: "Auto-calculated" },
  autoCalcInfo:       { ja: "合計時間は下のタスクから自動計算されます。", en: "Total time is automatically calculated from the tasks below." },
  minPerUnit:         { ja: "分/1個",              en: "min / 1 unit" },
  totalCalculation:   { ja: "合計計算",            en: "Total Calculation" },
  manufacturingTasks: { ja: "製造タスク (1-54)",  en: "Manufacturing tasks (1-54)" },
  taskNoHeader:       { ja: "No.",                 en: "No." },
  taskContent:        { ja: "作業内容",            en: "Task Content" },
  taskTime:           { ja: "作業時間（分/1個）",   en: "Task Time (min/unit)" },
  minUnit:            { ja: "分",              en: "min" },
  unitDelivery:       { ja: "納期まで",          en: "Until Delivery" },
  unitRequired:       { ja: "必要工数",          en: "Required Man-hours" },
  unitMargin:         { ja: "納期までの余裕",     en: "Margin until Delivery" },
  unitEnd:            { ja: "終了まで",          en: "Until End" },
  dayHeader:          { ja: "日",              en: "days" },
  hrHeader:           { ja: "時間",             en: "hr" },
  minHeader:          { ja: "分",              en: "min" },
  scanModalTitle:     { ja: "注文書をスキャン",     en: "Scan order document" },
  captureHeading:     { ja: "注文書を撮影",         en: "Capture an order document" },
  workingOnDoc:       { ja: "処理中",            en: "Working on your document" },
  resizeFilter:       { ja: "フィルター幅を調整（ドラッグ）", en: "Drag to resize filter" },
  resizeList:         { ja: "一覧幅を調整（ドラッグ）", en: "Drag to resize list" },
  resizeDetail:       { ja: "詳細幅を調整（ドラッグ）", en: "Drag to resize details" },
  resizePanel:        { ja: "パネル幅を調整（ドラッグ）", en: "Drag to resize panel" },
  scanUploadDoc:      { ja: "書類をアップロード",  en: "Upload document" },
  scanTakePhoto:      { ja: "写真を撮る",         en: "Take photo" },
  scanNoDocTitle:     { ja: "まだ書類がありません",  en: "No document captured yet." },
  scanNoDocBody:      { ja: "スキャンしたPDFまたは画像、注文書の写真をアップロードしてください。", en: "Upload a scanned PDF or image, or take a photo of the order document." },
  scanParsedAs:       { ja: "解析結果",          en: "Parsed as" },
  scanDiscard:        { ja: "破棄",            en: "Discard" },
  scanCancel:         { ja: "キャンセル",         en: "Cancel" },
  scanClientFound:    { ja: "取引先に登録あり",     en: "Client found" },
  scanClientNotFound: { ja: "取引先に未登録",      en: "Client not in master" },
  scanProductFound:   { ja: "製品に登録あり",      en: "Product found" },
  scanProductNotFound:{ ja: "製品に未登録",       en: "Product not in master" },
  scanFieldHeader:    { ja: "項目",            en: "Field" },
  scanValueHeader:    { ja: "値",             en: "Value" },
  scanNotFound:       { ja: "検出なし",          en: "Not found" },
  scanApply:          { ja: "フォームに反映",       en: "Apply to form" },
  scanGuidedImport:   { ja: "登録して続行",       en: "Begin guided import" },
  scanStepUploading:  { ja: "書類を送信中...",       en: "Uploading document..." },
  scanStepQueued:     { ja: "OCRの順番待ち...",       en: "Waiting for OCR..." },
  scanStepScanning:   { ja: "画像を準備中...",         en: "Preparing document..." },
  scanStepRetrieving: { ja: "文字を抽出中...",     en: "Retrieving text..." },
  scanStepCleaning:   { ja: "整理・マッチ中...",    en: "Cleaning and matching..." },
  scanStepMaster:     { ja: "マスタと照合中...",   en: "Checking against master data..." },
  scanErrNoFields:    { ja: "項目を抽出できませんでした。明るい場所で、書類の文字が鮮明に写るよう撮り直してください。", en: "No fields could be identified. Retake the photo with better lighting and clearly visible order document details." },
  scanErrTimeout: { ja: "読み取りが時間内に完了しませんでした。再試行するか、写真を切り抜いてください。", en: "The scan took too long. Retry or crop the photo before scanning again." },
  scanErrAuth: { ja: "ログインし直してから再試行してください。", en: "Please sign in again, then retry the scan." },
  scanErrBusy: { ja: "認識サービスが混雑しています。少し待って再試行してください。", en: "The recognition service is busy. Wait a moment, then retry." },
  scanErrSize: { ja: "ファイルが大きすぎます。写真を切り抜くか、小さいファイルを選択してください。", en: "This file is too large. Crop the photo or choose a smaller file." },
  scanErrUnreachable: { ja: "認識サービスに接続できません。しばらくしてから再試行してください。", en: "The recognition service is unavailable. Please retry shortly." },
  scanFldOrderDate:   { ja: "受注日",           en: "Order date" },
  scanFldDeliveryDate:{ ja: "納期",             en: "Delivery date" },
  scanFldClient:      { ja: "取引先",           en: "Client" },
  scanFldOrderNumber: { ja: "注文番号",          en: "Order no." },
  scanFldProductNo:   { ja: "図面 / 品目番号",    en: "Drawing / item no." },
  scanFldProductName: { ja: "製品名",           en: "Product name" },
  scanFldQuantity:    { ja: "数量",             en: "Quantity" },
  scanFldUnitPrice:   { ja: "単価",             en: "Unit price" },
  scanFldAmount:      { ja: "金額 (税抜)",       en: "Amount (excl. tax)" },
  scanFldProcess:     { ja: "工程",             en: "Process" },
  scanFldPostal:      { ja: "郵便番号",          en: "Postal code" },
  scanFldAddress:     { ja: "住所",             en: "Address" },
  scanFldPhone:       { ja: "電話番号",          en: "Phone" },
} as const;

type Lang = "ja" | "en";
function t(key: keyof typeof LABELS, lang: Lang): string {
  return LABELS[key][lang];
}

// ---- Toggle Switch ----

function ToggleSwitch({ checked, onChange, offLabel = "オフ", onLabel = "オン", dark = false }: {
  checked: boolean; onChange: (v: boolean) => void; offLabel?: string; onLabel?: string; dark?: boolean;
}) {
  return (
    <button type="button" onClick={() => onChange(!checked)}
      // The header placement sits inside the shared header-control chip, which
      // owns size, fill and focus; here we only keep the internal spacing. The
      // old focus:outline-none left the control unreachable by keyboard without
      // any replacement indicator.
      className={dark ? "gap-2 w-full" : "flex items-center gap-2 cursor-pointer group"}>
      <span className={`text-sm font-600 transition-colors ${dark ? (!checked ? "text-white" : "text-white/50") : (!checked ? "text-slate-700" : "text-slate-400")}`}>{offLabel}</span>
      <span className={`relative inline-flex w-11 h-6 rounded-full border-2 transition-colors duration-200 ${dark ? (checked ? "bg-[#0d7377] border-[#0d7377]" : "bg-white/20 border-white/30") : (checked ? "bg-[#1a3458] border-[#1a3458]" : "bg-slate-200 border-slate-300")}`}>
        <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform duration-200 ${checked ? "translate-x-5" : "translate-x-0"}`} />
      </span>
      <span className={`text-sm font-600 transition-colors ${dark ? (checked ? "text-white" : "text-white/50") : (checked ? "text-[#1a3458]" : "text-slate-400")}`}>{onLabel}</span>
    </button>
  );
}

// ---- Time Matrix Column (vertical stack of 3 read-only boxes) ----

function TimeStack({ titleJa, titleEn, values, lang }: {
  titleJa: string; titleEn: string; values: { d: number; h: number; m: number }; lang: Lang;
}) {
  const unitLabels = lang === "ja" ? ["日", "時間", "分"] : ["days", "hr", "min"];
  return (
    <div className="flex flex-col gap-1">
      <p className="text-center text-sm font-700 text-[#1a3458]">{lang === "ja" ? titleJa : titleEn}</p>
      {unitLabels.map((label, i) => {
        const v = i === 0 ? values.d : i === 1 ? values.h : values.m;
        return (
          <div key={label} className="flex items-center gap-1.5">
            <span className="w-9 shrink-0 text-xs font-700 text-slate-500">{label}</span>
            <output
              title={lang === "ja" ? "自動計算" : "Calculated automatically"}
              className="flex min-w-0 flex-1 items-center justify-center rounded-sm border border-slate-200 bg-slate-50 px-2 py-1.5 font-mono text-base text-slate-600"
            >{v}</output>
          </div>
        );
      })}
    </div>
  );
}

function OrderEntryPage({ orders, setOrders, clients, products, scanRouting, initialSelection, browseGuided, onNavigate, onOpenScan, lang, setLang }: {
  orders: OrderRecord[]; setOrders: React.Dispatch<React.SetStateAction<OrderRecord[]>>;
  clients: Client[]; products: Product[];
  onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
  onOpenScan: () => void;
  lang: Lang; setLang: (l: Lang) => void;
} & GuidedPageProps<OrderRecord>) {
  const canDelete = useCanDelete();
  const { profile } = useAuth();
  const dialog = useDialog();
  const newId = () => genUUID();
  const guided = scanRouting.stage === "filling" ? scanRouting : null;
  const scope = guided ? guidedDraftScope(guided, "entry") : "entry";

  const blankForm = (): OrderRecord => ({
    id: guided?.orderId ?? newId(), orderDate: today, deliveryDate: today,
    client: "", orderNumber: "", productName: "", quantity: 1, orderAmount: 0,
    progress: "Order request", requiredManhours: 0, workedManhours: 0,
    productionEndDate: "", orderContact: "", contactContents: "", finishTask: false, hasContact: false,
    completedTasks: [],
  });

  const [selectedId, setSelectedId] = useDurableState(`${scope}-selection`, initialSelection?.record?.id ?? "", Boolean(initialSelection));
  const [form, setForm] = useDurableState<OrderRecord>(`${scope}-form`, () => (guided
    ? { ...blankForm(), orderDate: guided.data.orderDate, deliveryDate: guided.data.deliveryDate, client: guided.data.client, orderNumber: guided.data.orderNumber, productName: guided.data.productName, quantity: guided.data.quantity, orderAmount: guided.data.orderAmount }
    : initialSelection?.record ?? blankForm()), Boolean(initialSelection));
  const formBaselineRef = useRef(JSON.stringify(form));
  const [isNew, setIsNew] = useDurableState(`${scope}-new`, !initialSelection?.record, Boolean(initialSelection));
  const [repeatSource, setRepeatSource] = useDurableState<Pick<OrderRecord, "client" | "productName"> | null>(`${scope}-repeat-source`, null, Boolean(initialSelection));
  const repeating = isNew && !!repeatSource;
  const [listRefresh, setListRefresh] = useState(0);
  const [usingCachedOrders, setUsingCachedOrders] = useState(!navigator.onLine);
  const [errors, setErrors] = useState<FormErrors>({});
  const [suggestionField, setSuggestionField] = useState<"client" | "product" | null>(null);
  const clientInput = useRef<HTMLInputElement>(null);
  const productInput = useRef<HTMLInputElement>(null);
  const [clientSuggestions, setClientSuggestions] = useState<Client[]>([]);
  const [productSuggestions, setProductSuggestions] = useState<Product[]>([]);
  const [searchText, setSearchText] = useState("");
  const [sortBy, setSortBy] = useState<"delivery" | "order">("delivery");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [progressFilter, setProgressFilter] = useState<Record<string, boolean>>(
    Object.fromEntries(PROGRESS_OPTIONS.map(p => [p, true]))
  );
  const [deliveryFilterOn, setDeliveryFilterOn] = useState(false);
  const [deliveryFilterDate, setDeliveryFilterDate] = useState(today);
  const [calendarDisplay, setCalendarDisplay] = useState(false);
  const [arrangement, setArrangement] = useDurableState("entry-arrangement", "");
  const [listPage, setListPage] = useState(0);
  const [orderPage, setOrderPage] = useState({ rows: orders.slice(0, 50), total: orders.length });
  const filterPanel = useResizablePanel({ initial: 208, min: 150, max: 420, storageKey: "kiyometa.order-entry.filter" });
  const listPanel = useResizablePanel({ initial: 224, min: 160, max: 460, storageKey: "kiyometa.order-entry.list" });

  useEffect(() => {
    if (initialSelection) { setForm(form); setSelectedId(selectedId); setIsNew(isNew); setRepeatSource(null); }
  }, []); // Persist the explicit selection when a guided form is paused.

  const ARRANGEMENT_JA: Record<string, string> = {
    "Material procurement": "材料手配",
    "Subcontracting": "外注手配",
    "Machine scheduling": "機械手配",
    "Labor assignment": "人員手配",
    "No arrangement": "手配なし",
  };

  const selectedProgresses = useMemo(() => Object.entries(progressFilter).filter(([, enabled]) => enabled).map(([status]) => status), [progressFilter]);
  useEffect(() => {
    const retry = () => { setUsingCachedOrders(!navigator.onLine); setListRefresh(value => value + 1); };
    const events = ["online", "offline", "kiyometa-resume", "kiyometa-retry-reads", "kiyometa-order-saved"];
    for (const event of events) window.addEventListener(event, retry);
    return () => { for (const event of events) window.removeEventListener(event, retry); };
  }, []);
  useEffect(() => {
    if (!navigator.onLine) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchOrdersPage({ page: listPage, pageSize: 50, search: searchText,
        fromDate: deliveryFilterOn ? deliveryFilterDate : undefined, statuses: selectedProgresses,
        sortBy: sortBy === "delivery" ? "delivery_date" : "order_date", ascending: sortDir === "asc", signal: controller.signal })
        .then(({ rows, total }) => { if (!controller.signal.aborted) { setOrderPage({ rows, total }); setUsingCachedOrders(false); } })
        .catch(error => { if (!controller.signal.aborted) { setUsingCachedOrders(true); reportConnectivityError(error); } });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [listPage, searchText, deliveryFilterOn, deliveryFilterDate, selectedProgresses, sortBy, sortDir, listRefresh]);
  useEffect(() => setListPage(0), [searchText, deliveryFilterOn, deliveryFilterDate, selectedProgresses, sortBy, sortDir]);
  const searchTerm = searchText.trim().toLowerCase();
  const sortField = sortBy === "delivery" ? "deliveryDate" : "orderDate";
  const cachedOrders = usingCachedOrders ? orders.filter(order => selectedProgresses.includes(order.progress)
    && (!deliveryFilterOn || order.deliveryDate >= deliveryFilterDate)
    && [order.client, order.productName, order.orderNumber].some(value => value.toLowerCase().includes(searchTerm)))
    .sort((a, b) => (sortDir === "asc" ? 1 : -1) * a[sortField].localeCompare(b[sortField])) : [];
  const filtered = usingCachedOrders ? cachedOrders.slice(listPage * 50, (listPage + 1) * 50) : orderPage.rows;
  const orderCount = usingCachedOrders ? cachedOrders.length : orderPage.total;

  const sf = (v: keyof OrderRecord) => (e: string) => {
    setForm(prev => ({ ...prev, [v]: e }));
    setErrors(prev => ({ ...prev, [v]: "" }));
  };

  const setProductByName = (name: string) => {
    const p = products.find(pt => pt.productName === name && pt.clientName === form.client);
    const perUnit = p ? p.tasks.reduce((s, t) => s + (Number(t.time) || 0), 0) : 0;
    const total = perUnit * Math.max(form.quantity || 0, 1);
    const unitPrice = p && p.unitPrice !== "" ? Number(p.unitPrice) : 0;
    setForm(prev => ({ ...prev, productName: name, requiredManhours: total, orderAmount: prev.quantity * unitPrice }));
    setErrors(prev => ({ ...prev, productName: "", requiredManhours: "", orderAmount: "" }));
  };

  const reRegisterOrder = () => {
    if (isNew || form.version == null) return;
    setRepeatSource({ client: form.client, productName: form.productName });
    setForm({ ...blankForm(), client: form.client, productName: form.productName, orderDate: todayJST(),
      deliveryDate: "", quantity: 0, orderAmount: -1 });
    setIsNew(true);
    setSelectedId("");
    setErrors({});
  };

  useEffect(() => {
    const controller = new AbortController();
    const needle = normalizeSuggestionText(form.client.trim());
    if (!needle) { setClientSuggestions([]); return () => controller.abort(); }
    const cached = () => setClientSuggestions(clients.filter(client => normalizeSuggestionText(client.name).toLowerCase().includes(needle.toLowerCase())).slice(0, 6));
    if (!navigator.onLine) { cached(); return () => controller.abort(); }
    const timer = window.setTimeout(() => void fetchClientsPage({ search: needle, pageSize: 6, signal: controller.signal })
      .then(page => { if (!controller.signal.aborted) setClientSuggestions(page.rows); })
      .catch(() => { if (!controller.signal.aborted) cached(); }), 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [clients, form.client]);
  useEffect(() => {
    const controller = new AbortController();
    const needle = form.productName.trim();
    if (!needle) { setProductSuggestions([]); return () => controller.abort(); }
    const cached = () => setProductSuggestions(products.filter(product => (!form.client || product.clientName === form.client)
      && [product.productName, product.productNumber].some(value => value.toLowerCase().includes(needle.toLowerCase()))).slice(0, 6));
    if (!navigator.onLine) { cached(); return () => controller.abort(); }
    const timer = window.setTimeout(() => void fetchProductsPage({ search: needle, client: form.client || undefined, pageSize: 6, signal: controller.signal })
      .then(page => { if (!controller.signal.aborted) setProductSuggestions(page.rows); })
      .catch(() => { if (!controller.signal.aborted) cached(); }), 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [products, form.client, form.productName]);
  const matchingOrderHistory = useMemo(
    () => orders.filter(order => order.client === form.client && order.productName === form.productName).slice(0, 20),
    [form.client, form.productName, orders],
  );

  const suggestionParts = (value: string, needle: string) => {
    const start = value.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
    if (start < 0 || !needle) return <>{value}</>;
    return <>{value.slice(0, start)}<strong className="font-800 text-[#1a3458]">{value.slice(start, start + needle.length)}</strong>{value.slice(start + needle.length)}</>;
  };

  const suggestionEvents = (input: HTMLInputElement | null) => ({
    onBlur: (event: React.FocusEvent) => {
      const list = document.getElementById(`${input?.id}-suggestions`);
      if (!event.currentTarget.contains(event.relatedTarget) && !list?.contains(event.relatedTarget)) setSuggestionField(null);
    },
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape" && suggestionField) {
        if (event.target !== input) input?.focus();
        setSuggestionField(null);
      }
      if (event.key === "ArrowDown" && event.target === input) {
        const first = document.getElementById(`${input?.id}-suggestions`)?.querySelector("button");
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }
    },
  });

  const handleNew = () => {
    if (guided) { browseGuided(null); return; }
    const blank = blankForm(); formBaselineRef.current = JSON.stringify(blank); setForm(blank); setIsNew(true); setRepeatSource(null); setSelectedId(""); setErrors({});
  };

  const handleSave = async () => {
    const cleaned = cleanOrder(form);
    setForm(cleaned);
    const errs = validateOrder(cleaned, [...clients, ...clientSuggestions], [...products, ...productSuggestions], lang, repeating ? repeatSource : null, guided?.data);
    if (Object.keys(errs).length > 0) { setErrors(errs); return false; }
    const creating = isNew && !(guided && cleaned.version != null);
    const record = creating ? { ...cleaned, id: /^[0-9a-f-]{36}$/i.test(cleaned.id) ? cleaned.id : newId(), version: undefined } : cleaned;
    setForm(record);
    try {
      const saved = await saveOrderDurably(record, profile.id, repeating ? "re-register" : creating ? "register" : "edit");
      formBaselineRef.current = JSON.stringify(saved);
      setOrders(prev => prev.some(o => o.id === saved.id)
        ? prev.map(o => o.id === saved.id ? saved : o)
        : [saved, ...prev]);
      if (!guided || readRecovery<ScanRouting>(profile.id, "scan-routing")?.stage === "filling") {
        setForm(current => current.id === record.id ? { ...current, version: saved.version } : current);
      }
      if (!guided && readRecovery<OrderRecord>(profile.id, "entry-form")?.id === saved.id) {
        setSelectedId(saved.id);
        setIsNew(false);
        setRepeatSource(null);
      }
    } catch (err) {
      if (err instanceof QueuedOrderError) {
        formBaselineRef.current = JSON.stringify(record);
        setErrors({});
        return true;
      }
      void dialog.alert(saveErrorMessage(err, lang));
      return false;
    }
    setErrors({});
    return true;
  };

  const orderDraftDirty = JSON.stringify(form) !== formBaselineRef.current;
  useNavigationGuard({
    dirty: Boolean(guided) || orderDraftDirty,
    guided: Boolean(guided),
    save: handleSave,
    discard: handleNew,
  });

  const handleDelete = async () => {
    if (!(await dialog.confirm("Delete this order? You can recover it with Undo.", { tone: "danger" }))) return;
    const deletedId = form.id;
    try {
      await deleteOrder(deletedId);
    } catch (err) {
      dialog.alert(lang === "ja" ? `受注の削除に失敗しました: ${saveErrorMessage(err, lang)}` : `Failed to delete order: ${saveErrorMessage(err, lang)}`);
      return;
    }
    const rest = orders.filter(o => o.id !== deletedId);
    setOrders(rest);
    if (rest[0]) { setForm(rest[0]); setSelectedId(rest[0].id); }
    else { handleNew(); }
    setErrors({});
  };

  const remaining = (form.requiredManhours || 0) - (form.workedManhours || 0);
  const MINUTES_PER_DAY = 480;
  const calcDHM = (totalMins: number) => ({
    d: Math.floor(Math.abs(totalMins) / MINUTES_PER_DAY) * Math.sign(totalMins),
    h: Math.floor((Math.abs(totalMins) % MINUTES_PER_DAY) / 60) * Math.sign(totalMins),
    m: (Math.abs(totalMins) % 60) * Math.sign(totalMins),
  });
  const todayDate = new Date(); todayDate.setHours(0, 0, 0, 0);

  const deliveryTotalMins = (() => {
    if (!form.deliveryDate) return 0;
    const dd = new Date(form.deliveryDate); dd.setHours(0, 0, 0, 0);
    const days = Math.round((dd.getTime() - todayDate.getTime()) / 86400000);
    return Math.max(0, days) * MINUTES_PER_DAY;
  })();
  const deliveryDHM = calcDHM(deliveryTotalMins);
  const requiredDHM = calcDHM(form.requiredManhours || 0);
  const marginMinutes = deliveryTotalMins - remaining;
  const marginDHM = calcDHM(marginMinutes);
  const untilEndDHM = (() => {
    if (!form.productionEndDate) return { d: 0, h: 0, m: 0 };
    const ed = new Date(form.productionEndDate); ed.setHours(0, 0, 0, 0);
    const days = Math.round((ed.getTime() - todayDate.getTime()) / 86400000);
    return calcDHM(Math.max(0, days) * MINUTES_PER_DAY);
  })();

  const inputCls = (hasErr?: boolean) =>
    `w-full px-3 py-2 text-base border rounded-sm bg-white focus:outline-none focus:ring-2 transition-colors ${hasErr ? "border-red-400 focus:border-red-500 focus:ring-red-500/20" : "border-slate-300 focus:border-[#1a3458] focus:ring-[#1a3458]/20"}`;

  const L = (key: keyof typeof LABELS) => t(key, lang);

  return (
    <AppShell onNavigate={onNavigate} title={t("appTitle", lang)} activePage="order-entry" showBack backTarget="home" backLabel={t("backButton", lang)} lang={lang} setLang={setLang}>

      <div className="route-content responsive-workspace flex flex-1 overflow-hidden min-h-0">

        {/* Column 1: Filter & Sort */}
        <aside ref={filterPanel.panelRef} className="responsive-panel responsive-panel-filter w-52 flex flex-col bg-white border-r-2 border-slate-200 shrink-0 overflow-y-auto">

          {/* Display Order */}
          <div className="px-3 pt-3 pb-3 border-b border-slate-200">
            <p className="text-xs font-700 text-white bg-[#1a3458] px-2 py-1 mb-2 rounded-sm">{L("displayOrder")}</p>

            <p className="text-xs font-700 text-slate-500 mb-1.5">{L("sortBy")}</p>
            <div className="space-y-1.5">
              {([["delivery", "deliveryDate"] as const, ["order", "orderDate"] as const]).map(([v, labelKey]) => (
                <label key={v} className="flex items-center gap-2.5 cursor-pointer" onClick={() => setSortBy(v)}>
                  <span className={`flex items-center justify-center w-5 h-5 rounded-full border-2 shrink-0 transition-colors ${sortBy === v ? "border-[#1a3458] bg-[#1a3458]" : "border-slate-300 bg-white"}`}>
                    {sortBy === v && <span className="w-2 h-2 rounded-full bg-white" />}
                  </span>
                  <span className="text-sm font-700 text-slate-700">{L(labelKey)}</span>
                </label>
              ))}
            </div>

            <p className="text-xs font-700 text-slate-500 mt-2 mb-1.5">{L("direction")}</p>
            <div className="space-y-1.5">
              {([["asc", "ascending"] as const, ["desc", "descending"] as const]).map(([v, labelKey]) => (
                <label key={v} className="flex items-center gap-2.5 cursor-pointer" onClick={() => setSortDir(v)}>
                  <span className={`flex items-center justify-center w-5 h-5 rounded-full border-2 shrink-0 transition-colors ${sortDir === v ? "border-[#0d7377] bg-[#0d7377]" : "border-slate-300 bg-white"}`}>
                    {sortDir === v && <span className="w-2 h-2 rounded-full bg-white" />}
                  </span>
                  <span className="text-sm font-700 text-slate-700">{L(labelKey)}</span>
                </label>
              ))}
            </div>
          </div>

          {/* Progress Filter */}
          <div className="px-3 pt-3 pb-3 border-b border-slate-200">
            <p className="text-xs font-700 text-white bg-[#0d7377] px-2 py-1 mb-2 rounded-sm">{L("filter")}</p>
            <p className="text-xs font-700 text-slate-500 mb-1.5">{L("progress")}</p>
            <div className="space-y-1.5">
              {PROGRESS_OPTIONS.map(p => (
                <label key={p} className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={!!progressFilter[p]}
                    onChange={e => setProgressFilter(prev => ({ ...prev, [p]: e.target.checked }))}
                    className="w-4 h-4 accent-[#1a3458] cursor-pointer shrink-0" />
                  <span className="text-sm font-700 text-slate-700">
                    {lang === "ja" ? PROGRESS_JA[p] : p}
                  </span>
                </label>
              ))}
            </div>
          </div>

          {/* Date Filter */}
          <div className="px-3 pt-3 pb-3">
            <p className="text-xs font-700 text-white bg-slate-600 px-2 py-1 mb-2 rounded-sm">{L("deliveryDateFilter")}</p>
            <div className="flex items-center mb-2">
              <ToggleSwitch checked={deliveryFilterOn} onChange={setDeliveryFilterOn} offLabel={L("toggleOff")} onLabel={L("toggleOn")} />
            </div>
            <div className="mb-1">
              <input type="date" value={deliveryFilterDate} onChange={e => setDeliveryFilterDate(e.target.value)}
                className="w-full px-2 py-1.5 text-sm border-2 border-slate-300 rounded-sm bg-white focus:outline-none focus:border-[#1a3458]" />
            </div>
            <p className="text-sm font-700 text-slate-600 mb-2">{L("afterDate")}</p>
            <label className="flex items-center gap-2 cursor-pointer mb-2">
              <input type="checkbox" checked={calendarDisplay} onChange={e => setCalendarDisplay(e.target.checked)}
                className="w-4 h-4 accent-[#1a3458] cursor-pointer" />
              <span className="text-xs text-slate-600">{L("calendarDisplay")}</span>
            </label>
          </div>
        </aside>

        <ResizeHandle label={t("resizeFilter", lang)} {...filterPanel.handleProps} />

        {/* Column 2: Search & Record List */}
        <aside ref={listPanel.panelRef} className="responsive-panel responsive-panel-list w-56 flex flex-col bg-[#f8f9fb] border-r-2 border-slate-200 shrink-0 overflow-hidden">
          <div className="px-3 pt-3 pb-2 border-b border-slate-200 shrink-0">
            <p className="text-xs font-700 text-white bg-[#1a3458] px-2 py-1 mb-2 rounded-sm">{L("searchItem")}</p>
            <div className="flex items-center gap-2 px-2.5 py-2 border-2 border-slate-300 rounded-sm bg-white focus-within:border-[#1a3458] transition-colors">
              <Icon name="search" size={16} className="text-slate-400 shrink-0" />
              <input value={searchText} onChange={e => setSearchText(e.target.value)} placeholder={L("searchPlaceholder")}
                className="flex-1 text-base focus:outline-none bg-transparent" />
            </div>
            <p className="text-sm text-slate-600 mt-1.5 font-600">
              <span className="text-lg font-700 text-[#1a3458]">{orderPage.total}</span> {lang === "ja" ? "件" : "items"}
            </p>
          </div>

          <div className="flex-1 overflow-y-auto min-h-0">
            {filtered.map(o => (
              <button key={o.id} onClick={() => {
                if (guided) { browseGuided(o); return; }
                formBaselineRef.current = JSON.stringify(o); setForm(o); setSelectedId(o.id); setIsNew(false); setRepeatSource(null); setErrors({});
              }}
                className={`w-full text-left px-3 py-3 border-b border-slate-200 hover:bg-white cursor-pointer transition-colors ${selectedId === o.id ? "bg-blue-50 border-l-4 border-l-[#1a3458]" : "border-l-4 border-l-transparent"}`}>
                <div className="flex items-center justify-between mb-0.5">
                  <span className="text-xs text-slate-500 font-mono font-600">{lang === "ja" ? `(納)${o.deliveryDate}` : `(Dlv)${o.deliveryDate}`}</span>
                  {selectedId === o.id && <span className="w-2 h-2 rounded-full bg-[#1a3458]" />}
                </div>
                <div className="text-xs text-slate-400">{o.client.split(" ")[0]}</div>
                <div className="text-sm font-700 text-slate-800 mt-0.5 truncate">{o.productName}</div>
                <div className="flex items-center justify-between gap-1 mt-1">
                  <span className="text-xs text-slate-500">{lang === "ja" ? `数量${o.quantity}個/${o.orderAmount.toLocaleString()}円` : `Qty ${o.quantity} / ¥${o.orderAmount.toLocaleString()}`}</span>
                  <StatusBadge status={o.progress} small />
                </div>
              </button>
            ))}
            {filtered.length === 0 && (
              <div className="px-3 py-6 text-center text-sm text-slate-400">{lang === "ja" ? "データが見つかりません" : "No records found"}</div>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-200 p-2 text-xs text-slate-500">
            <button type="button" disabled={listPage === 0} onClick={() => setListPage(page => Math.max(0, page - 1))} className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40">{lang === "ja" ? "前へ" : "Previous"}</button>
            <span>{listPage + 1} / {Math.max(1, Math.ceil(orderCount / 50))}</span>
            <button type="button" disabled={(listPage + 1) * 50 >= orderCount} onClick={() => setListPage(page => page + 1)} className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40">{lang === "ja" ? "次へ" : "Next"}</button>
          </div>
        </aside>

        <ResizeHandle label={t("resizeList", lang)} {...listPanel.handleProps} />

        {/* Column 3: Main Activity Form */}
        <main className="page-enter responsive-main flex-1 overflow-y-auto min-h-0 bg-white">
          {repeating && <p role="status" className="border-b border-blue-200 bg-blue-50 px-4 py-2 text-sm text-blue-900">{lang === "ja"
            ? "同じ製品を再登録します。新しい納期、数量、受注金額、注文番号を入力してください。"
            : "Re-registering this product. Enter the new delivery date, quantity, total price, and order number."}</p>}

          {/* Scan bar */}
          <div className="flex items-center justify-between px-4 py-2 bg-slate-50 border-b border-slate-200 shrink-0">
            <div className="flex items-center gap-2 text-slate-500">
              <Icon name="scan" size={16} />
              <span className="text-sm">{L("scanHint")}</span>
            </div>
            <Btn variant="outline" size="sm" onClick={onOpenScan}>
              <Icon name="scan" size={15} />{L("scanButton")}
            </Btn>
          </div>

          {/* Error banner */}
          {Object.values(errors).some(v => v) && (
            <div className="flex items-start gap-3 px-4 py-3 bg-red-50 border-b border-red-200">
              <Icon name="alert-triangle" size={17} className="text-red-600 mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-700 text-red-700">{L("errorBanner")}</p>
                <ul className="list-disc list-inside mt-1 space-y-0.5">
                  {Object.entries(errors).filter(([, v]) => v).map(([k, v]) => (
                    <li key={k} className="text-sm text-red-700">{v}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          <div className="p-4 space-y-4">

            {/* Row 1: Dates + Client + Order Number */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("orderDateLabel")}</label>
                <input type="date" value={form.orderDate}
                  onClick={event => event.currentTarget.showPicker?.()}
                  onChange={e => { setForm(prev => ({ ...prev, orderDate: e.target.value })); setErrors(prev => ({ ...prev, deliveryDate: e.target.value && form.deliveryDate && e.target.value > form.deliveryDate ? "Delivery date must be on or after order date." : "" })); }}
                  className={inputCls(!!errors.orderDate)} />
                {errors.orderDate && <p className="text-xs text-red-600 mt-0.5">{errors.orderDate}</p>}
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("deliveryDateLabel")}</label>
                <input type="date" value={form.deliveryDate}
                  onClick={event => event.currentTarget.showPicker?.()}
                  onChange={e => { setForm(prev => ({ ...prev, deliveryDate: e.target.value })); setErrors(prev => ({ ...prev, deliveryDate: e.target.value && form.orderDate && e.target.value < form.orderDate ? "Delivery date must be on or after order date." : "" })); }}
                  list="delivery-date-history" className={inputCls(!!errors.deliveryDate)} />
                <datalist id="delivery-date-history">{matchingOrderHistory.map(order => <option key={order.id} value={order.deliveryDate} />)}</datalist>
                {errors.deliveryDate && <p className="text-xs text-red-600 mt-0.5">{errors.deliveryDate}</p>}
              </div>
              <div>
                <label htmlFor="order-client" className="block text-sm font-700 text-slate-600 mb-1">{L("client")}</label>
                <div className="relative" {...suggestionEvents(clientInput.current)}>
                  <input id="order-client" ref={clientInput} readOnly={repeating} value={form.client} onFocus={() => setSuggestionField("client")} onChange={e => { sf("client")(e.target.value); setSuggestionField("client"); }} placeholder={L("selectPlaceholder")} className={inputCls(!!errors.client) + " pr-3"} autoComplete="off" />
                  {!repeating && suggestionField === "client" && clientSuggestions.length > 0 && <SuggestionPopover anchor={clientInput.current}>
                    {clientSuggestions.map(client => <button type="button" key={client.id} onMouseDown={event => event.preventDefault()} onClick={() => { sf("client")(client.name); setSuggestionField(null); }} className="suggestion-item block w-full px-3 py-2 text-left text-sm text-slate-700 hover:bg-blue-50">{suggestionParts(client.name, form.client)}</button>)}
                  </SuggestionPopover>}
                </div>
                {errors.client && <p className="text-xs text-red-600 mt-0.5">{errors.client}</p>}
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("orderNumber")}</label>
                <div className="relative">
                  <input value={form.orderNumber} onChange={e => sf("orderNumber")(e.target.value)} maxLength={50}
                    list="order-number-history" className={inputCls(!!errors.orderNumber) + " pr-9"} />
                  <datalist id="order-number-history">{matchingOrderHistory.map(order => <option key={order.id} value={order.orderNumber} />)}</datalist>
                  <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-slate-500">▾</span>
                </div>
                {errors.orderNumber && <p className="text-xs text-red-600 mt-0.5">{errors.orderNumber}</p>}
              </div>
            </div>

            {/* Row 2: Product + Product Number + Quantity + Amount */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-[1.2fr_1fr_1fr_1.2fr]">
              <div>
                <label htmlFor="order-product" className="block text-sm font-700 text-slate-600 mb-1">{L("productName")}</label>
                <div className="relative" {...suggestionEvents(productInput.current)}>
                  <input id="order-product" ref={productInput} readOnly={repeating} value={form.productName} onFocus={() => setSuggestionField("product")} onChange={e => { setForm(prev => ({ ...prev, productName: e.target.value })); setErrors(prev => ({ ...prev, productName: "" })); setSuggestionField("product"); }} placeholder={L("selectPlaceholder")} className={inputCls(!!errors.productName) + " pr-3"} autoComplete="off" />
                  {!repeating && suggestionField === "product" && productSuggestions.length > 0 && <SuggestionPopover anchor={productInput.current}>
                    {productSuggestions.map(product => <button type="button" key={product.id} onMouseDown={event => event.preventDefault()} onClick={() => { setProductByName(product.productName); setSuggestionField(null); }} className="suggestion-item block w-full px-3 py-2 text-left text-sm text-slate-700 hover:bg-blue-50"><span className="block">{suggestionParts(product.productName, form.productName)}</span><span className="font-mono text-xs text-slate-400">{product.productNumber}</span></button>)}
                  </SuggestionPopover>}
                </div>
                {errors.productName && <p className="text-xs text-red-600 mt-0.5">{errors.productName}</p>}
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("productNumber")}</label>
                <div className="relative">
                  <select disabled={repeating}
                    value={products.find(p => p.productName === form.productName && p.clientName === form.client)?.productNumber ?? ""}
                    onChange={e => {
                      const p = products.find(x => x.productNumber === e.target.value);
                      setProductByName(p?.productName ?? "");
                    }}
                    className={inputCls() + " pr-9 appearance-none"}>
                    {["", ...products.filter(p => !form.client || p.clientName === form.client).map(p => p.productNumber)].map(o => <option key={o} value={o}>{o || L("selectPlaceholder")}</option>)}
                  </select>
                  <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-slate-500">▾</span>
                </div>
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("quantity")}</label>
                <input type="number" value={form.quantity === 0 ? "" : form.quantity}
                  onChange={e => {
                    const c = e.target.value.replace(/^0+(?=\d)/, "");
                    const qty = c === "" ? 0 : parseInt(c, 10);
                    const p = products.find(pt => pt.productName === form.productName && pt.clientName === form.client);
                    const unitPrice = p && p.unitPrice !== "" ? Number(p.unitPrice) : 0;
                    const perUnitMinutes = p ? p.tasks.reduce((sum, task) => sum + (Number(task.time) || 0), 0) : 0;
                    setForm(prev => ({ ...prev, quantity: qty, orderAmount: repeating ? prev.orderAmount : qty * unitPrice, requiredManhours: Math.round(qty * perUnitMinutes) }));
                    setErrors(prev => ({ ...prev, quantity: "", orderAmount: "", requiredManhours: "" }));
                  }}
                  list="quantity-history" className={inputCls(!!errors.quantity)} />
                <datalist id="quantity-history">{matchingOrderHistory.map(order => <option key={order.id} value={order.quantity} />)}</datalist>
                {errors.quantity && <p className="text-xs text-red-600 mt-0.5">{errors.quantity}</p>}
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">
                  {L("orderAmount")}
                  {!repeating && <span className="ml-1.5 text-xs font-600 text-blue-400">({L("autoBadge")})</span>}
                </label>
                <div className="flex gap-1.5">
                  <input type="number" min={0} max={999999999} value={form.orderAmount < 0 || (!repeating && form.orderAmount === 0) ? "" : form.orderAmount}
                    list="amount-history" onChange={e => { const c = e.target.value.replace(/^0+(?=\d)/, ""); setForm(prev => ({ ...prev, orderAmount: c === "" ? (repeating ? -1 : 0) : Number(c) })); setErrors(prev => ({ ...prev, orderAmount: "" })); }}
                    className={`flex-1 min-w-0 px-3 py-2 text-base border rounded-sm bg-white focus:outline-none focus:ring-2 transition-colors ${errors.orderAmount ? "border-red-400" : "border-slate-300 focus:border-[#1a3458] focus:ring-[#1a3458]/20"}`} />
                  <datalist id="amount-history">{matchingOrderHistory.map(order => <option key={order.id} value={order.orderAmount} />)}</datalist>
                  <span className="flex items-center text-base font-700 text-slate-600 shrink-0">{L("yenUnit")}</span>
                </div>
                {errors.orderAmount && <p className="text-xs text-red-600 mt-0.5">{errors.orderAmount}</p>}
              </div>
            </div>

            {/* Row 3: Order Contact */}
            <div>
              <label className="block text-sm font-700 text-slate-600 mb-1">
                {L("orderContact")}
                <span className="ml-2 text-xs text-slate-400 font-400">{form.orderContact.length}/500</span>
              </label>
              <textarea value={form.orderContact} rows={2}
                onChange={e => { setForm(prev => ({ ...prev, orderContact: e.target.value })); setErrors(prev => ({ ...prev, orderContact: "" })); }}
                className={`w-full px-3 py-2 text-base border rounded-sm resize-none focus:outline-none focus:ring-2 transition-colors ${errors.orderContact ? "border-red-400 focus:border-red-500 focus:ring-red-500/20" : "border-slate-300 focus:border-[#1a3458] focus:ring-[#1a3458]/20"}`} />
              {errors.orderContact && <p className="text-xs text-red-600 mt-0.5">{errors.orderContact}</p>}
            </div>

            {/* Row 4: Man-hours Math Matrix -> [Required (min)] - [Worked (min)] = [Remaining (min)] */}
            <div className="border border-slate-200 rounded-sm p-3 bg-white">
              <div className="responsive-math-grid grid grid-cols-[1fr_auto_1fr_auto_1fr] gap-3 items-center">
                <div>
                  <label className="block text-sm font-700 text-[#1a3458] mb-2">{L("requiredManhours")} ({L("minUnit")})</label>
                  <output
                    title={lang === "ja" ? "製品の作業時間 × 受注数量から自動計算" : "Calculated automatically from product task time × order quantity"}
                    className="flex min-h-10 w-full items-center rounded-sm border border-slate-200 bg-slate-50 px-3 py-2 text-base text-slate-500">{form.requiredManhours || 0}</output>
                  <p className="mt-1 text-xs text-slate-400">{lang === "ja" ? "自動計算：製品の作業時間 × 数量" : "Auto: product time × quantity"}</p>
                </div>
                <div className="self-center text-3xl font-900 text-[#1a3458] select-none">-</div>
                <div>
                  <label className="block text-sm font-700 text-[#1a3458] mb-2">{L("workedManhours")} ({L("minUnit")})</label>
                  <input type="number" value={form.workedManhours === 0 ? "" : form.workedManhours}
                    onChange={e => { const c = e.target.value.replace(/^0+(?=\d)/, ""); const val = c === "" ? 0 : parseInt(c, 10); setForm(prev => ({ ...prev, workedManhours: val })); setErrors(prev => ({ ...prev, workedManhours: val > form.requiredManhours ? "Worked cannot exceed required." : "" })); }}
                    className={inputCls(!!errors.workedManhours)} />
                  {errors.workedManhours && <p className="text-xs text-red-600 mt-1">{errors.workedManhours}</p>}
                </div>
                <div className="self-center text-3xl font-900 text-[#1a3458] select-none">=</div>
                <div>
                  <label className="block text-sm font-700 text-[#1a3458] mb-2">{L("remainingManhours")} ({L("minUnit")})</label>
                  <output
                    title={lang === "ja" ? "必要工数から実績工数を差し引いて自動計算" : "Calculated automatically from required time minus worked time"}
                    className="flex min-h-10 w-full items-center rounded-sm border border-slate-200 bg-slate-50 px-3 py-2 text-base text-slate-500">{remaining}</output>
                </div>
              </div>
            </div>

            {/* Row 5: Schedule Math Matrix -> [Until Delivery] - [Required] = [Margin] */}
            <div className="border border-slate-200 rounded-sm p-3 bg-white">
              <div className="responsive-math-grid grid grid-cols-[1fr_auto_1fr_auto_1fr] gap-3 items-center">
                <TimeStack titleJa={L("unitDelivery")} titleEn={L("unitDelivery")} values={deliveryDHM} lang={lang} />
                <div className="self-center text-3xl font-900 text-[#1a3458] select-none">-</div>
                <TimeStack titleJa={L("unitRequired")} titleEn={L("unitRequired")} values={requiredDHM} lang={lang} />
                <div className="self-center text-3xl font-900 text-[#1a3458] select-none">=</div>
                <TimeStack titleJa={L("unitMargin")} titleEn={L("unitMargin")} values={marginDHM} lang={lang} />
              </div>
            </div>

            {/* Row 6: Production End Date + Until End (separate, below the schedule matrix) */}
            <div className="border border-slate-200 rounded-sm p-3 bg-slate-50">
              <div className="grid grid-cols-1 gap-6 items-start sm:grid-cols-2">
                <div>
                  <label className="block text-sm font-700 text-slate-600 mb-1">{L("productionEndDate")}</label>
                  <input type="date" value={form.productionEndDate}
                    onClick={event => event.currentTarget.showPicker?.()}
                    onChange={e => { setForm(prev => ({ ...prev, productionEndDate: e.target.value })); const err = e.target.value && form.orderDate && e.target.value < form.orderDate ? "Cannot be earlier than the order date." : e.target.value && form.deliveryDate && e.target.value > form.deliveryDate ? "Cannot be later than the delivery date." : ""; setErrors(prev => ({ ...prev, productionEndDate: err })); }}
                    className={`${inputCls(!!errors.productionEndDate)} cursor-pointer`} />
                  {errors.productionEndDate && <p className="text-xs text-red-600 mt-0.5">{errors.productionEndDate}</p>}
                </div>
                <div>
                  <TimeStack titleJa={L("unitEnd")} titleEn={L("unitEnd")} values={untilEndDHM} lang={lang} />
                </div>
              </div>
            </div>

            {/* Row 7: Progress Status + Finish Task + Tasks */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("progressStatus")}</label>
                <div className="relative">
                  <select value={form.progress} onChange={e => sf("progress")(e.target.value)}
                    className={inputCls() + " pr-9 appearance-none"}>
                    {PROGRESS_OPTIONS.map(o => (
                      <option key={o} value={o}>{lang === "ja" ? PROGRESS_JA[o] : o}</option>
                    ))}
                  </select>
                  <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-slate-500">▾</span>
                </div>
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-2">{L("finishTask")}</label>
                <label className="flex items-center gap-3 cursor-pointer">
                  <input type="checkbox" checked={form.finishTask}
                    onChange={e => setForm(prev => ({ ...prev, finishTask: e.target.checked }))}
                    className="w-5 h-5 accent-[#1a3458] cursor-pointer" />
                  <span className={`text-base font-700 ${form.finishTask ? "text-emerald-700" : "text-slate-400"}`}>
                    {form.finishTask ? `✓ ${L("done")}` : L("pending")}
                  </span>
                </label>
              </div>
              <div className="flex flex-col">
                <span className="block text-sm font-700 text-slate-600 mb-1">{L("tasksButton")}</span>
              </div>
            </div>

            {/* Row 8: Contact toggle + Required Arrangements dropdown */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="px-4 py-3 bg-amber-50 border border-amber-200 rounded-sm flex items-center justify-between">
                <span className="text-sm font-700 text-slate-700 shrink-0">{L("contact")}</span>
                <div className="ml-auto">
                  <ToggleSwitch checked={form.hasContact} onChange={v => setForm(prev => ({ ...prev, hasContact: v }))}
                    offLabel={L("contactOff")} onLabel={L("toggleOn")} />
                </div>
              </div>
              <div>
                <label className="block text-sm font-700 text-slate-600 mb-1">{L("contactOn")}</label>
                <div className="relative">
                  <select value={arrangement} onChange={e => setArrangement(e.target.value)}
                    className="w-full px-3 py-2 pr-9 text-base border border-slate-300 rounded-sm bg-white appearance-none focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:ring-[#1a3458]/20 cursor-pointer">
                    <option value="" disabled>{L("selectPlaceholder")}</option>
                    {ARRANGEMENT_OPTIONS.map(o => (
                      <option key={o} value={o}>{lang === "ja" ? ARRANGEMENT_JA[o] : o}</option>
                    ))}
                  </select>
                  <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-3 text-slate-500">▾</span>
                </div>
              </div>
            </div>

            {/* Row 9: Contact Contents textarea */}
            <div>
              <label className="block text-sm font-700 text-slate-600 mb-1">{L("contactContents")}</label>
              <textarea value={form.contactContents} rows={4}
                onChange={e => setForm(prev => ({ ...prev, contactContents: e.target.value }))}
                className="w-full px-3 py-2 text-base border border-slate-300 rounded-sm resize-none focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:ring-[#1a3458]/20 transition-colors" />
            </div>
          </div>
        </main>
      </div>

      {/* Bottom action bar */}
      <footer className="grid shrink-0 grid-cols-2 gap-2 bg-[#1a3458] px-3 py-3 sm:flex sm:items-center sm:gap-3 sm:px-5">
        <Btn variant="ghost" size="lg" onClick={() => onNavigate("search-billing")}>
          <Icon name="search" size={16} /><span>{L("searchBilling")}</span>
        </Btn>
        <div className="hidden flex-1 sm:block" />
        <Btn variant="ghost" size="lg" onClick={handleNew}>
          <Icon name="plus" size={16} /><span>{L("newButton")}</span>
        </Btn>
        <Btn variant="outline" size="lg" disabled={isNew || !form.client || !form.productName} onClick={reRegisterOrder}>
          <Icon name="copy" size={16} /><span>{lang === "ja" ? "再登録" : "Re-register"}</span>
        </Btn>
        <Btn variant="action" size="lg" onClick={handleSave}>
          <Icon name="save" size={16} /><span>{L("saveButton")}</span>
        </Btn>
        <Btn variant="danger" size="lg" disabled={Boolean(guided) || !canDelete} title={canDelete ? undefined : deleteHint(lang)} onClick={handleDelete}>
          <Icon name="trash" size={16} /><span>{L("deleteButton")}</span>
        </Btn>
      </footer>
    </AppShell>
  );
}

// ---- Page 2: Search & billing ----

function SearchBillingPage({ orders: _orders, setOrders, clients, products, onNavigate, billingOrderIds, setBillingOrderIds, lang, setLang }: {
  orders: OrderRecord[]; setOrders: React.Dispatch<React.SetStateAction<OrderRecord[]>>;
  clients: Client[]; products: Product[]; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
  billingOrderIds: string[]; setBillingOrderIds: React.Dispatch<React.SetStateAction<string[]>>;
  lang: Lang; setLang: (l: Lang) => void;
}) {
  const { profile } = useAuth();
  const dialog = useDialog();
  const billingAction = useBillingAction(() => { void dialog.alert(lang === "ja" ? "処理を開始できませんでした。再試行してください。" : "Could not start this action. Please retry."); });
  const [fromDate, setFromDate] = useDurableState("billing-from-date", addDaysJST(today, -30));
  const [toDate, setToDate] = useDurableState("billing-to-date", endOfMonthJST(today));
  const [clientFilter, setClientFilter] = useState<Record<string, boolean>>({});
  const [statusFilter, setStatusFilter] = useState<Record<string, boolean>>(
    Object.fromEntries(PROGRESS_OPTIONS.map(p => [p, true]))
  );
  const [listPage, setListPage] = useState(0);
  const [selectedOrdersData, setSelectedOrders] = useState<OrderRecord[]>([]);
  const [orderPage, setOrderPage] = useState({ rows: [] as OrderRecord[], total: 0 });
  const [orderPageLoading, setOrderPageLoading] = useState(true);

  const productByKey = useMemo(() => {
    const m = new Map<string, Product>();
    products.forEach(p => m.set(`${p.clientName}|${p.productName}`, p));
    return m;
  }, [products]);

  const monthAgo = () => addDaysJST(today, -30);

  // Right edit panel state
  const blankSBForm = (): OrderRecord => ({
    id: `o${Date.now()}`, orderDate: today, deliveryDate: today,
    client: "", orderNumber: "", productName: "", quantity: 1, orderAmount: 0,
    progress: "Order request", requiredManhours: 0, workedManhours: 0,
    productionEndDate: "", orderContact: "", contactContents: "", finishTask: false, hasContact: false,
    completedTasks: [],
  });
  const [selectedId, setSelectedId] = useDurableState<string | null>("search-selection", null);
  const [panelForm, setPanelForm] = useDurableState<OrderRecord>("search-form", blankSBForm);
  const panelBaselineRef = useRef(JSON.stringify(panelForm));
  const panelDirty = selectedId !== null && JSON.stringify(panelForm) !== panelBaselineRef.current;
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const filterPanel = useResizablePanel({ initial: 224, min: 150, max: 420, storageKey: "kiyometa.search.filter" });
  const detailPanel = useResizablePanel({ initial: 320, min: 220, max: 560, storageKey: "kiyometa.search.detail", edge: "left" });

  // The billing and delivery documents are driven by this selection. It lives
  // here rather than in the print pages so the documents reflect what the
  // operator actually ticked, and so returning here shows the same selection.
  const canDelete = useCanDelete();
  const isBillable = (o: OrderRecord) => o.progress !== PROGRESS_CANCELLED && o.orderAmount > 0;
  const toggleBillable = (o: OrderRecord) => {
    if (!isBillable(o)) return;
    setBillingOrderIds(prev => prev.includes(o.id) ? prev.filter(id => id !== o.id) : [...prev, o.id]);
  };

  const selectOrder = (o: OrderRecord) => { panelBaselineRef.current = JSON.stringify(o); setSelectedId(o.id); setPanelForm({ ...o }); setDeleteConfirm(null); };
  const resetSelection = () => { const blank = blankSBForm(); panelBaselineRef.current = JSON.stringify(blank); setSelectedId(null); setPanelForm(blank); setDeleteConfirm(null); };

  const handleSave = async () => {
    if (!panelForm.client || !panelForm.productName || !panelForm.deliveryDate) return;
    try {
      const saved = await saveOrderDurably(panelForm, profile.id);
      panelBaselineRef.current = JSON.stringify(saved);
      setOrders(prev => prev.map(o => o.id === saved.id ? saved : o));
      setPanelForm(current => current.id === saved.id ? { ...current, version: saved.version } : current);
    } catch (err) {
      if (err instanceof QueuedOrderError) { panelBaselineRef.current = JSON.stringify(panelForm); return; }
      void dialog.alert(saveErrorMessage(err, lang));
    }
  };

  useNavigationGuard({ dirty: panelDirty, save: async () => { await handleSave(); return true; }, discard: resetSelection });

  const handleDelete = async (id: string) => {
    try {
      await deleteOrder(id);
    } catch (err) {
      dialog.alert(lang === "ja" ? `受注の削除に失敗しました: ${saveErrorMessage(err, lang)}` : `Failed to delete order: ${saveErrorMessage(err, lang)}`);
      return;
    }
    setOrders(prev => prev.filter(o => o.id !== id));
    setDeleteConfirm(null);
    if (panelForm.id === id) resetSelection();
  };

  const spf = (k: keyof OrderRecord) => (e: string) => setPanelForm(prev => ({ ...prev, [k]: e }));
  const npf = (k: keyof OrderRecord) => (e: string) => {
    const clean = e.replace(/^0+(?=\d)/, "");
    setPanelForm(prev => ({ ...prev, [k]: clean === "" ? 0 : parseInt(clean, 10) }));
  };

  // These run on every keystroke in this page's form fields, so the filter and
  // the selection check are memoised. `anyClientSelected` was previously
  // recomputed by Object.values(...).some(Boolean) once per order, and
  // `billingOrderIds.includes` rescanned the array once per order and again in
  // `every` - both quadratic in the order count.
  const selectedBillingIds = useMemo(() => new Set(billingOrderIds), [billingOrderIds]);

  const listPageSize = 50;
  const selectedClients = useMemo(() => Object.entries(clientFilter).filter(([, enabled]) => enabled).map(([name]) => name), [clientFilter]);
  const selectedStatuses = useMemo(() => Object.entries(statusFilter).filter(([, enabled]) => enabled).map(([status]) => status), [statusFilter]);
  useEffect(() => {
    const controller = new AbortController();
    setOrderPageLoading(true);
    void fetchOrdersPage({ page: listPage, pageSize: listPageSize, fromDate, toDate, clients: selectedClients, statuses: selectedStatuses, signal: controller.signal })
      .then(({ rows, total }) => { setOrderPage({ rows, total }); setOrderPageLoading(false); })
      .catch(error => { if (!controller.signal.aborted) { reportConnectivityError(error); setOrderPageLoading(false); } });
    return () => controller.abort();
  }, [listPage, fromDate, toDate, selectedClients, selectedStatuses]);
  useEffect(() => {
    const controller = new AbortController();
    void fetchOrdersByIds(billingOrderIds).then(rows => { if (!controller.signal.aborted) setSelectedOrders(rows); });
    return () => controller.abort();
  }, [billingOrderIds]);
  const filtered = orderPage.rows;
  const listPageCount = Math.max(1, Math.ceil(orderPage.total / listPageSize));
  const visibleFiltered = filtered;
  useEffect(() => setListPage(0), [fromDate, toDate, clientFilter, statusFilter]);
  useEffect(() => setListPage(current => Math.min(current, listPageCount - 1)), [listPageCount]);

  const billableInView = useMemo(() => visibleFiltered.filter(isBillable), [visibleFiltered]);
  const allBillableSelected = useMemo(
    () => billableInView.length > 0 && billableInView.every(o => selectedBillingIds.has(o.id)),
    [billableInView, selectedBillingIds],
  );
  const toggleAllBillable = () => {
    setBillingOrderIds(prev => {
      if (allBillableSelected) return prev.filter(id => !billableInView.some(o => o.id === id));
      return Array.from(new Set([...prev, ...billableInView.map(o => o.id)]));
    });
  };

  const selectedOrders = useMemo(() => [...selectedOrdersData].sort((a, b) => a.deliveryDate.localeCompare(b.deliveryDate)), [selectedOrdersData]);

  // Excel and CSV both treat a leading =, +, - or @ as a formula, so a product
  // named "=SUM(A1)" executes when the file is opened. Prefixing with an
  // apostrophe keeps the text and neutralises the trigger. The original version
  // only doubled quotes, which is not enough.
  const csvCell = (value: unknown) => {
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const downloadCsv = async () => {
    if (isAndroidWebView() && !hasNativeBridge()) {
      void dialog.alert(lang === "ja" ? "このAndroidアプリはまだCSVの保存に対応していません。同じ画面をChromeで開いて保存してください。" : "CSV download is not connected in this Android app yet. Open the same page in Chrome to download it.");
      return;
    }
    const headers = lang === "ja"
      ? ["受注ID", "取引先名", "製品番号", "数量", "単価", "合計金額", "納期", "取引状況"]
      : ["Order ID", "Client Name", "Product Number", "Quantity", "Unit Price", "Total Price", "Delivery Date", "Transaction Status"];
    const lines = [headers, ...selectedOrders.map(order => [
      order.id, order.client, productInfo(order)?.productNumber ?? "-", order.quantity,
      order.quantity > 0 ? Math.round(order.orderAmount / order.quantity) : 0,
      order.orderAmount, order.deliveryDate, lang === "ja" ? (PROGRESS_JA[order.progress] ?? order.progress) : order.progress,
    ])].map(row => row.map(csvCell).join(","));
    const fileName = `orders-${today}.csv`;
    if (hasNativeBridge()) {
      saveFileNative(fileName, "text/csv;charset=utf-8", new TextEncoder().encode("\uFEFF" + lines.join("\r\n")));
      void dialog.alert(lang === "ja" ? `CSVを保存しました: ${fileName}` : `CSV saved: ${fileName}`);
      return;
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `orders-${today}.csv`;
    document.body.appendChild(link);
    link.click(); link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    void dialog.alert(lang === "ja" ? `CSVのダウンロードを開始しました: ${link.download}` : `CSV download started: ${link.download}`);
  };

  const printPreparation = async () => {
    if (billingAction.isBusy()) return;
    const bridge = hasNativeBridge();
    if (!bridge && isAndroidWebView()) {
      await printBillingDocument(lang, message => dialog.alert(message));
      return;
    }
    const popup = bridge ? null : window.open("", "_blank", "width=960,height=720");
    if (!bridge && !popup) {
      dialog.alert(lang === "ja" ? "印刷画面がブロックされました。このアプリのポップアップを許可して、もう一度お試しください。" : "The print window was blocked. Allow pop-ups for this application and try again.");
      return;
    }
    await billingAction.run(async () => {
    if (popup) popup.opener = null;
    const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] ?? char));
    // Existing installations keep their current list until policy storage is deployed.
    const policy = await fetchWipValuationSettings().catch(() => null);
    const separatePages = policy?.clientDecisions.preparationLayout === "per_order";
    const includeBom = policy?.clientDecisions.preparationBom === "include";
    const includeOperatorLog = policy?.clientDecisions.preparationOperatorLog === "include";
    const materials = includeBom ? await fetchProductMaterialData() : null;
    const materialById = new Map(materials?.items.map(item => [item.id, item]) ?? []);
    const baseProducts = selectedOrders.map(productInfo);
    const missingTasks = [...new Set(baseProducts.filter((product): product is Product => Boolean(product && product.tasks.length === 0)).map(product => product.id))];
    const fetchedTasks = missingTasks.length ? await fetchProductTasksByIds(missingTasks) : new Map<string, ProductTask[]>();
    const details = baseProducts.map(product => product && product.tasks.length === 0
      ? { ...product, tasks: fetchedTasks.get(product.id) ?? [] }
      : product);
    const productByOrderId = new Map(selectedOrders.map((order, index) => [order.id, details[index]]));
    const labels = lang === "ja"
      ? { title: "事前準備リスト", id: "受注ID", client: "取引先名", product: "製品名", number: "製品番号", qty: "数量", tasks: "作業工程", status: "準備状況" }
      : { title: "Production Preparation List", id: "Order ID", client: "Client Name", product: "Product Name", number: "Product Number", qty: "Quantity", tasks: "Process List", status: "Preparation Status" };
    const rows = selectedOrders.map(order => {
      const product = productByOrderId.get(order.id);
      const tasks = product?.tasks.filter(task => task.content.trim()).map(task => `${task.content}${task.time === "" ? "" : ` (${task.time}${lang === "ja" ? "分" : " min"})`}`).join("、") || "-";
      const bomDetails = includeBom && product && materials ? buildBomTree(materials.bom, product.id).map(entry => {
        const item = materialById.get(entry.row.inventoryItemId);
        return `<div style="margin-left:${entry.depth * 10}px">${escape(item?.itemCode)} ${escape(item?.itemName)}: ${escape(entry.requiredQuantity * order.quantity)} ${escape(item?.unit)}</div>`;
      }).join("") : "";
      const operatorLog = includeOperatorLog ? (product?.tasks ?? []).filter(task => task.content.trim()).map(task => `<div>${escape(task.content)}<br>${lang === "ja" ? "担当 / 状態 / 実績分 / 数量" : "Operator / status / actual min / quantity"}: ____________________</div>`).join("") : "";
      return `<tr><td class="mono">${escape(order.orderNumber)}</td><td>${escape(order.client)}</td><td>${escape(order.productName)}${product?.internalCompanyName ? `<br>${escape(product.internalCompanyName)}` : ""}</td><td class="mono">${escape(product?.productNumber ?? "-")}</td><td class="num">${escape(order.quantity)}</td><td>${escape(tasks)}</td><td>${escape(lang === "ja" ? (PROGRESS_JA[order.progress] ?? order.progress) : order.progress)}</td>${includeBom ? `<td>${bomDetails || "-"}</td>` : ""}${includeOperatorLog ? `<td>${operatorLog || "-"}</td>` : ""}</tr>`;
    }).join("");
    const printHtml = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${escape(labels.title)}</title><style>body{font:14px "Noto Sans JP",Arial,sans-serif;color:#172033;padding:32px}h1{font-size:24px;margin:0 0 6px;color:#1a3458}p{color:#64748b;margin:0 0 24px}.meta{display:flex;justify-content:space-between;border-bottom:2px solid #1a3458;padding-bottom:12px;margin-bottom:20px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #9ebbd0;padding:9px 8px;text-align:left;vertical-align:top}th{background:#dbeef8;font-size:12px;color:#1a3458}.num{text-align:right}.mono{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}@media print{body{padding:0}thead{display:table-header-group}${separatePages ? "tbody tr{break-after:page;page-break-after:always}tbody tr:last-child{break-after:auto;page-break-after:auto}" : ""}}</style></head><body><div class="meta"><div><h1>${escape(labels.title)}</h1><p>${escape(fromDate)} ～ ${escape(toDate)} ・ ${selectedOrders.length}${lang === "ja" ? "件" : " order(s)"}</p></div><div>${escape(new Date().toLocaleDateString(lang === "ja" ? "ja-JP" : "en-US"))}</div></div><table><thead><tr><th>${escape(labels.id)}</th><th>${escape(labels.client)}</th><th>${escape(labels.product)}</th><th>${escape(labels.number)}</th><th class="num">${escape(labels.qty)}</th><th>${escape(labels.tasks)}</th><th>${escape(labels.status)}</th>${includeBom ? `<th>BOM</th>` : ""}${includeOperatorLog ? `<th>${lang === "ja" ? "作業記録" : "Operator log"}</th>` : ""}</tr></thead><tbody>${rows}</tbody></table><script>window.onload=()=>window.print()<\/script></body></html>`;
    if (bridge) {
      printNative(printHtml, labels.title);
    } else if (popup) {
      popup.document.write(printHtml);
      popup.document.close();
    }
    const printedAt = new Date().toISOString();
    let pendingPrintOrders = selectedOrders;
    while (pendingPrintOrders.length) {
    const results = await Promise.allSettled(pendingPrintOrders.map(order => markPreparationPrinted(order, printedAt)));
    const saved = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    // Keep successful updates even when one row conflicts; otherwise our own
    // successful writes leave stale versions and cause another false conflict.
    setOrders(previous => previous.map(order => saved.find(next => next.id === order.id) ?? order));
    const failures = results.flatMap((result, index) => result.status === "rejected" ? [{ order: pendingPrintOrders[index], error: result.reason }] : []);
    if (failures.length) {
        const details = failures.map(({order, error}) => error instanceof StaleOrderError
        ? `${order.orderNumber || order.id}: ${error.latestEditor
          ? (lang === "ja" ? `最終更新者: ${error.latestEditor}` : `Last changed by ${error.latestEditor}`)
          : (lang === "ja" ? "最終更新者の情報がありません" : "Latest editor username unavailable")}`
        : `${order.orderNumber || order.id}: ${userError(error, lang)}`).join("\n");
      if (!failures.some(({error}) => error instanceof StaleOrderError)) {
        if (failures.some(({error}) => error?.code === "42501")) {
          void dialog.alert((lang === "ja" ? "印刷記録の保存がデータベースの権限で拒否されました。他のユーザーによる変更ではありません。管理者に権限の確認を依頼してください。再読み込みでは解決しません。\n\n" : "Saving print status was denied by database permissions. This is not another user editing the order. Ask an administrator to check access; reloading will not fix it.\n\n") + details);
          return;
        }
        const retry = await dialog.confirm((lang === "ja" ? "印刷データは作成済みですが、記録の保存に失敗しました。保存のみ再試行できます。再印刷は行いません。\n\n" : "The print was created, but saving its status failed. Retry saving only; this will not print another copy.\n\n") + details,
          { confirmLabel: lang === "ja" ? "保存を再試行" : "Retry saving status", cancelLabel: lang === "ja" ? "後で" : "Later" });
        if (!retry) return;
        pendingPrintOrders = failures.map(({order}) => order);
        continue;
      }
      const reload = await dialog.confirm((lang === "ja"
        ? "印刷データは作成済みですが、一部の印刷記録を保存できませんでした。最新の受注を読み込み、変更内容を確認してから再度印刷してください。\n\n"
        : "The print was created, but some print statuses could not be saved. Load the latest orders, review their changes, then print again.\n\n") + details,
        { confirmLabel: lang === "ja" ? "最新の受注を読み込む" : "Load latest orders", cancelLabel: lang === "ja" ? "後で" : "Later" });
      if (reload) {
        try {
          const ids = selectedOrders.map(order => order.id);
          const latest = await fetchOrdersByIds(ids);
          const refreshedIds = new Set(ids);
          const latestById = new Map(latest.map(order => [order.id, order]));
          setOrders(previous => previous.flatMap(order => refreshedIds.has(order.id) ? (latestById.has(order.id) ? [latestById.get(order.id)!] : []) : [order]));
          setBillingOrderIds(previous => previous.filter(id => !refreshedIds.has(id) || latestById.has(id)));
          // Preserve unsaved form edits; the refreshed search rows show server
          // values and the next print uses those versions, without an app reload.
          void dialog.alert(lang === "ja" ? "最新の受注を読み込みました。変更内容を確認して、事前準備印刷をもう一度実行してください。" : "Latest orders loaded. Review the updated rows, then choose Preparation Print again.");
        } catch {
          void dialog.alert(lang === "ja" ? "受注を読み込めませんでした。接続を確認して再試行してください。" : "Could not load the latest orders. Check the connection and retry Preparation Print.");
        }
      }
    }
    break;
    }
    });
  };

  const productInfo = (o: OrderRecord) =>
    (o.productId ? products.find(product => product.id === o.productId) : productByKey.get(`${o.client}|${o.productName}`)) ?? null;

  return (
    <AppShell onNavigate={onNavigate} title={t("searchBilling", lang)} activePage="search-billing" showBack backTarget="home" backLabel={t("backButton", lang)} lang={lang} setLang={setLang}>
      <div className="route-content responsive-workspace flex flex-1 overflow-hidden">
        <aside ref={filterPanel.panelRef} className="responsive-panel responsive-panel-filter w-56 bg-white border-r-2 border-slate-200 overflow-y-auto shrink-0 flex flex-col">

          {/* Search Period */}
          <div className="px-3 pt-3 pb-3 border-b border-slate-200">
            <p className="text-xs font-700 text-white bg-[#1a3458] px-2 py-1 mb-2 rounded-sm">{t("searchPeriod", lang)}</p>

            <div className="grid grid-cols-2 gap-2 mb-3">
              <button onClick={() => { setFromDate(today); setToDate(today); }}
                className="px-2 py-1.5 text-sm font-600 text-[#1a3458] bg-white border-2 border-slate-300 rounded-sm hover:border-[#1a3458] hover:bg-blue-50 transition-colors cursor-pointer">
                {t("sameDay", lang)}
              </button>
              <button onClick={() => { setFromDate(monthAgo()); setToDate(today); }}
                className="px-2 py-1.5 text-sm font-600 text-[#1a3458] bg-white border-2 border-slate-300 rounded-sm hover:border-[#1a3458] hover:bg-blue-50 transition-colors cursor-pointer">
                {t("oneMonth", lang)}
              </button>
            </div>

            <label className="flex items-center gap-2 mb-3">
              <span className="w-6 text-xs font-700 text-slate-500 shrink-0">{t("fromLabel", lang)}</span>
              <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)}
                className="flex-1 min-w-0 px-2 py-1.5 text-sm border-2 border-slate-300 rounded-sm bg-white focus:outline-none focus:border-[#1a3458]" />
            </label>
            <label className="flex items-center gap-2">
              <span className="w-6 text-xs font-700 text-slate-500 shrink-0">{t("toLabel", lang)}</span>
              <input type="date" value={toDate} onChange={e => setToDate(e.target.value)}
                className="flex-1 min-w-0 px-2 py-1.5 text-sm border-2 border-slate-300 rounded-sm bg-white focus:outline-none focus:border-[#1a3458]" />
            </label>
          </div>

          {/* Client */}
          <div className="px-3 pt-3 pb-3 border-b border-slate-200">
            <p className="text-xs font-700 text-white bg-[#0d7377] px-2 py-1 mb-2 rounded-sm">{t("clientSection", lang)}</p>
            <div className="space-y-1">
              {clients.map(c => (
                <label key={c.id} className="flex items-center gap-2 text-sm cursor-pointer text-slate-700">
                  <input type="checkbox" checked={!!clientFilter[c.name]}
                    onChange={e => setClientFilter(prev => ({ ...prev, [c.name]: e.target.checked }))}
                    className="w-4 h-4 accent-[#1a3458] cursor-pointer shrink-0" />
                  <span className="truncate">{c.name.split(",")[0]}</span>
                </label>
              ))}
            </div>
          </div>

          {/* Status */}
          <div className="px-3 pt-3 pb-3">
            <p className="text-xs font-700 text-white bg-slate-600 px-2 py-1 mb-2 rounded-sm">{t("statusSection", lang)}</p>
            <div className="space-y-1.5">
              {PROGRESS_OPTIONS.map(p => (
                <label key={p} className="flex items-center gap-1.5 text-sm cursor-pointer text-slate-700">
                  <input type="checkbox" checked={!!statusFilter[p]}
                    onChange={e => setStatusFilter(prev => ({ ...prev, [p]: e.target.checked }))}
                    className="w-4 h-4 accent-[#1a3458] cursor-pointer shrink-0" />
                  <span className="truncate">{lang === "ja" ? PROGRESS_JA[p] : p}</span>
                </label>
              ))}
            </div>
            <p className="text-sm text-slate-600 font-600 mt-3 pt-2 border-t border-slate-100">
              <span className="text-lg font-700 text-[#1a3458]">{orderPage.total}</span>{lang === "ja" ? "件" : " items"}
            </p>
          </div>
        </aside>

        <ResizeHandle label={t("resizeFilter", lang)} {...filterPanel.handleProps} />

        <main aria-busy={orderPageLoading} className="responsive-main flex-1 overflow-y-auto">
          <div className="flex flex-col">
            {orderPageLoading && orderPage.rows.length === 0 && Array.from({ length: 6 }, (_, index) => (
              <div key={`loading-order-${index}`} aria-hidden="true" className="flex items-center gap-3 border-b border-slate-200 px-4 py-3">
                <div className="skeleton-block h-4 w-4 shrink-0 rounded-sm" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex gap-3"><div className="skeleton-block h-5 w-20" /><div className="skeleton-block h-4 w-28" /></div>
                  <div className="skeleton-block h-5 w-3/5" />
                  <div className="skeleton-block h-3 w-2/5" />
                </div>
                <div className="hidden shrink-0 space-y-2 sm:block"><div className="skeleton-block h-3 w-24" /><div className="skeleton-block h-5 w-28" /><div className="skeleton-block h-3 w-32" /></div>
              </div>
            ))}
            {visibleFiltered.map(o => {
              const prod = productInfo(o);
              const partNo = prod ? prod.productNumber : "-";
              const unitPrice = prod ? prod.unitPrice : (o.quantity > 0 ? Math.round(o.orderAmount / o.quantity) : 0);
              return (
                <div key={o.id} onClick={() => selectOrder(o)}
                  className={`flex items-center gap-3 px-4 py-3 border-b border-slate-200 hover:bg-slate-50 transition-colors cursor-pointer ${selectedId === o.id ? "bg-blue-50" : ""}`}>
                  <input
                    type="checkbox"
                    checked={selectedBillingIds.has(o.id)}
                    disabled={!isBillable(o)}
                    onClick={e => e.stopPropagation()}
                    onChange={() => toggleBillable(o)}
                    title={isBillable(o) ? (lang === "ja" ? "請求・出荷伝票に含める" : "Include in the invoice and delivery slip") : (lang === "ja" ? "キャンセル済みまたは金額が 0 の受注は選べません" : "Cancelled orders and zero-value orders cannot be billed")}
                    aria-label={o.orderNumber}
                    className="w-4 h-4 accent-[#1a3458] cursor-pointer shrink-0 disabled:cursor-not-allowed disabled:opacity-40"
                  />
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-center gap-3">
                      <StatusBadge status={o.progress} small lang={lang} />
                      <span className="text-sm font-mono text-slate-500 whitespace-nowrap">({t("dlvPrefix", lang)}) {o.deliveryDate}</span>
                    </div>
                    <p className="text-base font-600 text-slate-800 truncate">{o.productName}</p>
                    <p className="text-xs text-slate-500">
                      {t("orderNoPrefix", lang)}: <span className="font-mono">{o.orderNumber}</span>
                      <span className="mx-1.5 text-slate-300">|</span>
                      {t("partNoPrefix", lang)}: <span className="font-mono">{partNo}</span>
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <div className="text-right">
                      <span className="block text-xs font-700 text-slate-400">{t("taxExclAmount", lang)}</span>
                      <span className="block text-lg font-700 text-slate-900 font-mono leading-tight">¥{o.orderAmount.toLocaleString()}</span>
                    </div>
                    <span className="text-xs text-slate-500 whitespace-nowrap">
                      {t("unitPriceLabel", lang)} <span className="font-mono">¥{unitPrice.toLocaleString()}</span>
                      <span className="mx-1.5 text-slate-300">|</span>
                      {t("qtyLabel", lang)} <span className="font-mono">{lang === "ja" ? `${o.quantity}${t("qtyUnit", lang)}` : `${o.quantity} ${t("qtyUnit", lang)}`}</span>
                    </span>
                  </div>
                </div>
              );
            })}
            {!orderPageLoading && visibleFiltered.length === 0 && <p className="px-4 py-10 text-center text-sm text-slate-500">{lang === "ja" ? "条件に一致する受注がありません。" : "No matching orders."}</p>}
          </div>
          {orderPage.total > listPageSize && <nav aria-label={lang === "ja" ? "受注一覧のページ" : "Order list pages"} className="flex items-center justify-center gap-3 border-t border-slate-200 bg-white p-3 text-sm">
            <button type="button" disabled={listPage === 0} onClick={() => setListPage(current => Math.max(0, current - 1))} className="rounded border border-slate-300 px-3 py-2 disabled:opacity-40">{lang === "ja" ? "前へ" : "Previous"}</button>
            <span className="tabular-nums text-slate-600">{listPage + 1} / {listPageCount} · {orderPage.total} {lang === "ja" ? "件" : "orders"}</span>
            <button type="button" disabled={listPage >= listPageCount - 1} onClick={() => setListPage(current => Math.min(listPageCount - 1, current + 1))} className="rounded border border-slate-300 px-3 py-2 disabled:opacity-40">{lang === "ja" ? "次へ" : "Next"}</button>
          </nav>}
        </main>

        {/* Column 3: Right Edit Panel -- always visible, never overlays */}
        <ResizeHandle label={t("resizeDetail", lang)} {...detailPanel.handleProps} />
        <aside ref={detailPanel.panelRef} className="responsive-panel responsive-panel-detail w-80 bg-white border-l-2 border-slate-200 shrink-0 overflow-hidden flex flex-col">
          {selectedId === null ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="w-14 h-14 flex items-center justify-center rounded-full bg-slate-100 text-slate-300 shrink-0">
                <Icon name="file-text" size={26} />
              </div>
              <p className="text-sm text-slate-500">
                {lang === "ja" ? "一覧から注文を選択すると詳細を表示・編集できます。" : "Select an order from the list to view or edit details."}
              </p>
            </div>
          ) : (
            <div className="flex flex-col h-full min-h-0">
              <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 shrink-0">
                <span className="text-base font-700 text-slate-800">{lang === "ja" ? "受注詳細" : "Order Details"}</span>
                <button onClick={resetSelection} className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700 cursor-pointer transition-colors" aria-label={lang === "ja" ? "閉じる" : "Close"}>
                  <Icon name="close" size={17} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto min-h-0 p-4 space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <FieldBox label={t("orderDateLabel", lang)}>
                    <TextInput type="date" value={panelForm.orderDate} onChange={spf("orderDate")} />
                  </FieldBox>
                  <FieldBox label={t("deliveryDateLabel", lang)}>
                    <TextInput type="date" value={panelForm.deliveryDate} onChange={spf("deliveryDate")} />
                  </FieldBox>
                </div>
                <FieldBox label={t("client", lang)}>
                  <SelectInput value={panelForm.client} onChange={spf("client")}
                    options={["", ...clients.map(c => c.name)]} />
                </FieldBox>
                <FieldBox label={t("orderNumber", lang)}>
                  <TextInput value={panelForm.orderNumber} onChange={spf("orderNumber")} maxLength={50} />
                </FieldBox>
                <FieldBox label={t("productName", lang)}>
                  <SelectInput value={panelForm.productName} onChange={spf("productName")}
                    options={["", ...products.filter(p => !panelForm.client || p.clientName === panelForm.client).map(p => p.productName)]} />
                </FieldBox>
                <div className="grid grid-cols-2 gap-3">
                  <FieldBox label={t("quantity", lang)}>
                    <TextInput type="number" value={panelForm.quantity === 0 ? "" : panelForm.quantity} onChange={npf("quantity")} />
                  </FieldBox>
                  <FieldBox label={`${t("orderAmount", lang)} (${t("yenUnit", lang)})`}>
                    <TextInput type="number" value={panelForm.orderAmount === 0 ? "" : panelForm.orderAmount} onChange={npf("orderAmount")} />
                  </FieldBox>
                </div>
                <FieldBox label={t("progressStatus", lang)}>
                  <select value={panelForm.progress} onChange={e => {
                    const next = e.target.value;
                    const refusal = transitionRejection(panelForm.progress, next, !!panelForm.materialsIssued, lang);
                    if (refusal) { dialog.alert(refusal); return; }
                    setPanelForm(prev => ({ ...prev, progress: next }));
                  }}
                    className="w-full px-3 py-2 text-base border border-slate-300 rounded-sm bg-white focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:border-[#1a3458]/20 transition-colors">
                    {allowedTransitions(panelForm.progress, !!panelForm.materialsIssued).map(o => (
                      <option key={o} value={o}>{lang === "ja" ? (PROGRESS_JA[o] ?? o) : o}</option>
                    ))}
                  </select>
                </FieldBox>
                <FieldBox label={t("orderContact", lang)}>
                  <textarea value={panelForm.orderContact} rows={2}
                    onChange={e => setPanelForm(prev => ({ ...prev, orderContact: e.target.value }))}
                    className="w-full px-3 py-2 text-base border border-slate-300 rounded-sm resize-none focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:ring-[#1a3458]/20 transition-colors" />
                </FieldBox>
              </div>
              <div className="flex items-center gap-2 px-4 py-3 border-t border-slate-200 shrink-0">
                {deleteConfirm === panelForm.id ? (
                  <>
                    <button onClick={() => handleDelete(panelForm.id)}
                      className="px-3 py-2 text-sm bg-red-600 text-white rounded-sm font-600 hover:bg-red-700 cursor-pointer transition-colors">
                      {lang === "ja" ? "削除する" : "Confirm delete"}
                    </button>
                    <button onClick={() => setDeleteConfirm(null)}
                      className="px-3 py-2 text-sm bg-slate-100 text-slate-700 rounded-sm font-600 hover:bg-slate-200 cursor-pointer transition-colors">
                      {lang === "ja" ? "キャンセル" : "Cancel"}
                    </button>
                  </>
                ) : (
                  <button onClick={() => setDeleteConfirm(panelForm.id)} disabled={!canDelete} title={canDelete ? undefined : deleteHint(lang)}
                    className="flex items-center gap-1.5 px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-sm cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent">
                    <Icon name="trash" size={14} />{t("deleteButton", lang)}
                  </button>
                )}
                <div className="flex gap-2 ml-auto">
                  <button onClick={resetSelection}
                    className="px-4 py-2 text-sm bg-slate-100 text-slate-700 rounded-sm font-600 hover:bg-slate-200 cursor-pointer transition-colors">
                    {lang === "ja" ? "キャンセル" : "Cancel"}
                  </button>
                  <button onClick={() => void billingAction.run(handleSave)}
                    disabled={!panelForm.client || !panelForm.productName || !panelForm.deliveryDate}
                    className="px-4 py-2 text-sm bg-[#1a3458] text-white rounded-sm font-600 hover:bg-[#112240] cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                    {t("saveButton", lang)}
                  </button>
                </div>
              </div>
            </div>
          )}
        </aside>
      </div>

      <footer className="shrink-0 bg-[#1a3458] px-3 py-3 lg:px-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-white/15 pb-2">
          <span className="text-xs font-700 text-blue-100">{t("selectOrders", lang)}</span>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs text-blue-100 cursor-pointer whitespace-nowrap">
              <input type="checkbox" checked={allBillableSelected} onChange={toggleAllBillable}
                className="w-4 h-4 accent-[#0d7377] cursor-pointer" />
              {lang === "ja" ? "全選択" : "Select all"}
            </label>
            <span className="text-xs text-blue-200 font-mono whitespace-nowrap">
              {lang === "ja" ? `${billingOrderIds.length} 件選択` : `${billingOrderIds.length} selected`}
            </span>
            {billingOrderIds.length > 0 && (
              <button type="button" onClick={() => setBillingOrderIds([])}
                className="text-xs text-blue-200 underline hover:text-white cursor-pointer whitespace-nowrap">
                {lang === "ja" ? "クリア" : "Clear"}
              </button>
            )}
          </div>
        </div>
        <div className="billing-actions grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
          <Btn variant="ghost" size="md" className="min-w-0 w-full justify-center" disabled={billingOrderIds.length === 0 || billingAction.busy} onClick={printPreparation}><Icon name="printer" size={15} />{t("prePrepPrint", lang)}</Btn>
          <Btn variant="ghost" size="md" className="min-w-0 w-full justify-center" disabled={billingOrderIds.length === 0 || billingAction.busy} onClick={() => void billingAction.run(() => onNavigate("delivery-slip", "single"))}><Icon name="truck" size={15} />{t("singleSlipPrint", lang)}</Btn>
          <Btn variant="ghost" size="md" className="min-w-0 w-full justify-center" disabled={billingOrderIds.length === 0 || billingAction.busy} onClick={() => void billingAction.run(() => onNavigate("delivery-slip", "multiple"))}><Icon name="truck" size={15} />{t("multipleSlipPrint", lang)}</Btn>
          <Btn variant="action" size="md" className="min-w-0 w-full justify-center" disabled={billingOrderIds.length === 0 || billingAction.busy} onClick={() => void billingAction.run(() => onNavigate("invoice"))}><Icon name="file-invoice" size={15} />{t("invoicePrint", lang)}</Btn>
          <Btn variant="ghost" size="md" className="min-w-0 w-full justify-center" disabled={billingOrderIds.length === 0 || billingAction.busy} onClick={() => void billingAction.run(downloadCsv)}><Icon name="file-text" size={15} />{t("csvCreate", lang)}</Btn>
        </div>
      </footer>
    </AppShell>
  );
}

// ---- Page 3: Invoice ----

function InvoicePage({ orders, clients, orderIds, lang, setLang, onNavigate }: {
  orders: OrderRecord[]; clients: Client[]; orderIds: string[]; lang: Lang; setLang: (l: Lang) => void; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
}) {
  const [currentPage, setCurrentPage] = useState(1);
  const dialog = useDialog();
  const printAction = useBillingAction(() => { void dialog.alert(lang === "ja" ? "印刷を開始できませんでした。再試行してください。" : "Could not start printing. Please retry."); });
  const pageSize = 15;
  // The previous version pinned these to 2025-11-01 and 2025-12-01, so every
  // invoice printed carried a stale billing date and deadline. They start on the
  // real current day, and the deadline is a month out unless typed.
  const [billingDate, setBillingDate] = useState(todayJST());
  const [deadlineDate, setDeadlineDate] = useState(addDaysJST(todayJST(), 30));
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [invoiceTaxPercent, setInvoiceTaxPercent] = useState(10);
  const [invoiceNote, setInvoiceNote] = useDurableState("invoice-note", "");
  const [dateField, setDateField] = useState<"billing" | "deadline" | null>(null);
  const [calCursor, setCalCursor] = useState(() => {
    const d = dateFromISO(todayJST());
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });

  // Bills the orders ticked in the billing search, in the order they were
  // listed. The previous version took orders.slice(0, 3) and clients[0], so it
  // printed an invoice for whichever three rows happened to sort first and
  // billed them to whichever client was alphabetically first. Sending that to
  // a customer is worse than printing nothing.
  const items = useMemo(
    () => (orderIds.length > 0 ? orderIds.map(id => orders.find(o => o.id === id)).filter((o): o is OrderRecord => !!o) : []),
    [orderIds, orders],
  );
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const visiblePage = Math.min(currentPage, totalPages);
  const clientName = items[0]?.client ?? "";
  const client = clients.find(c => c.name === clientName);
  const mixedClients = new Set(items.map(o => o.client)).size > 1;
  const subtotal = items.reduce((s, o) => s + o.orderAmount, 0);
  const tax = Math.round(subtotal * invoiceTaxPercent / 100);
  const billed = subtotal + tax;

  const fmtDate = (iso: string) => {
    const d = dateFromISO(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return lang === "ja"
      ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
      : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  };
  const billMonth = dateFromISO(billingDate);
  const subject = lang === "ja"
    ? `${billMonth.getMonth() + 1}月請求分`
    : `${billMonth.toLocaleDateString("en-US", { month: "long" })} billing portion`;

  const openCalendar = (f: "billing" | "deadline") => {
    const base = dateFromISO(f === "billing" ? billingDate : deadlineDate);
    setDateField(f);
    if (!Number.isNaN(base.getTime())) setCalCursor(new Date(base.getFullYear(), base.getMonth(), 1));
  };

  const y = calCursor.getFullYear(), m = calCursor.getMonth();
  const firstDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const cells: (number | null)[] = [...Array(firstDow).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];
  const dayLabels = lang === "ja" ? ["日", "月", "火", "水", "木", "金", "土"] : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
  const calTitle = lang === "ja"
    ? `${y}年${m + 1}月`
    : calCursor.toLocaleDateString("en-US", { year: "numeric", month: "long" });

  const selectDay = (d: number) => {
    const iso = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (dateField === "billing") setBillingDate(iso); else setDeadlineDate(iso);
    setDateField(null);
  };

  return (
    <AppShell onNavigate={onNavigate} title={t("invoiceTitle", lang)} activePage="invoice" noPrint showBack backTarget="search-billing" backLabel={t("searchBilling", lang)} lang={lang} setLang={setLang}>
      <div className="print:hidden flex flex-wrap items-center gap-2 px-3 py-2.5 bg-[#f5f6f8] border-b border-slate-200 shrink-0 sm:gap-3 sm:px-4">
        <Btn variant="outline" size="sm" disabled={visiblePage <= 1} onClick={() => setCurrentPage(Math.max(1, visiblePage - 1))}><Icon name="chevron-left" size={14} />{t("prevPage", lang)}</Btn>
        <span className="text-sm text-slate-500 font-mono">{t("pageOf", lang).replace("{c}", String(visiblePage)).replace("{t}", String(totalPages))}</span>
        <Btn variant="outline" size="sm" disabled={visiblePage >= totalPages} onClick={() => setCurrentPage(Math.min(totalPages, visiblePage + 1))}>{t("nextPage", lang)}<Icon name="chevron-right" size={14} /></Btn>
        <div className="flex-1" />
        <Btn variant="primary" size="sm" onClick={() => void printAction.run(() => printBillingDocument(lang, message => dialog.alert(message)))} disabled={items.length === 0 || printAction.busy}><Icon name="printer" size={15} />{t("printButton", lang)}</Btn>
      </div>
      <div className="route-content billing-print-viewport flex-1 overflow-y-auto flex justify-center bg-slate-300 p-2 sm:p-8">
        <div className="billing-document w-full max-w-2xl overflow-x-auto bg-white p-4 shadow-md sm:p-10">
          <div className="text-center mb-8">
            <h2 className="text-3xl font-700 text-slate-800 inline-block pb-2 border-b-2 border-slate-800">{t("invoiceTitle", lang)}</h2>
          </div>

          {items.length === 0 ? (
            <div className="mb-8 rounded-sm border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              {lang === "ja"
                ? "請求書を作成する受注が選択されていません。請求検索で対象を選んでから印刷してください。"
                : "No orders are selected for this invoice. Tick the orders in the billing search, then print."}
            </div>
          ) : null}
          {mixedClients ? (
            <div className="mb-8 rounded-sm border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
              {lang === "ja"
                ? "選択された受注が複数の得意先を含みます。請求書は得意先ごとに作成してください。"
                : "The selection spans more than one client. An invoice must be issued per client."}
            </div>
          ) : null}

          <div className="mb-8 flex flex-col items-start justify-between gap-6 sm:flex-row">
            <div className="flex-1 min-w-0">
              <div className="border-2 border-slate-300 rounded-sm px-4 py-3">
                <p className="text-lg font-700 text-slate-800 leading-snug">{clientName}{lang === "ja" ? " 御中" : ""}</p>
                <p className="text-sm text-slate-500 mt-2 pt-2 border-t border-dashed border-slate-200">{client?.address}</p>
              </div>
              <div className="mt-4 bg-blue-50 border border-blue-100 rounded-sm px-4 py-2.5">
                <p className="text-base font-600 text-slate-800">{t("subjectPrefix", lang)} {subject}</p>
              </div>
            </div>

            <div className="invoice-sender w-full min-w-0 relative sm:w-[45%] sm:shrink-0">
              <div className="border border-slate-300 rounded-sm px-4 py-3 text-right">
                <p className="text-base font-700 text-[#1a3458] break-words leading-snug">{t("sendersCompany", lang)}</p>
                <p className="text-xs text-slate-600 mt-1 break-all leading-relaxed">kiyometaGoGo@kiyometa.onmicrosoft.com</p>
              </div>
              <div className="mt-3 space-y-2">
                <div>
                  <p className="text-xs font-600 text-slate-500 mb-1">{lang === "ja" ? "請求書番号" : "Invoice No."}</p>
                  <TextInput value={invoiceNumber || `INV-${billingDate.replace(/-/g, "")}-${clientName ? clientName.slice(0, 3).toUpperCase() : "000"}`} onChange={setInvoiceNumber} />
                </div>
                <div>
                  <p className="text-xs font-600 text-slate-500 mb-1">{t("billingDateLabel", lang)}</p>
                  <button type="button" onClick={() => openCalendar("billing")}
                    className="w-full flex items-center justify-between px-3 py-1.5 text-base bg-white border border-slate-300 rounded-sm cursor-pointer hover:border-[#1a3458] transition-colors">
                    <span className="font-mono text-sm">{fmtDate(billingDate)}</span>
                    <Icon name="calendar" size={15} className="text-slate-400" />
                  </button>
                </div>
                <div>
                  <p className="text-xs font-600 text-slate-500 mb-1">{t("paymentDeadline", lang)}</p>
                  <button type="button" onClick={() => openCalendar("deadline")}
                    className="w-full flex items-center justify-between px-3 py-1.5 text-base bg-white border border-slate-300 rounded-sm cursor-pointer hover:border-[#1a3458] transition-colors">
                    <span className="font-mono text-sm">{fmtDate(deadlineDate)}</span>
                    <Icon name="calendar" size={15} className="text-slate-400" />
                  </button>
                </div>
              </div>
              {dateField && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setDateField(null)} />
                  <div className="popup-panel absolute right-0 top-[150px] z-50 w-64 bg-white border border-slate-200 rounded-sm shadow-lg overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 bg-[#1a3458] text-white">
                      <button type="button" onClick={() => setCalCursor(c => new Date(c.getFullYear(), c.getMonth() - 1, 1))} className="p-1 rounded hover:bg-white/20 cursor-pointer transition-colors"><Icon name="chevron-left" size={14} /></button>
                      <span className="text-sm font-600">{calTitle}</span>
                      <button type="button" onClick={() => setCalCursor(c => new Date(c.getFullYear(), c.getMonth() + 1, 1))} className="p-1 rounded hover:bg-white/20 cursor-pointer transition-colors"><Icon name="chevron-right" size={14} /></button>
                    </div>
                    <div className="p-3 pb-2">
                      <div className="grid grid-cols-7 gap-1 mb-1">
                        {dayLabels.map(d => <span key={d} className="text-center text-xs font-600 text-slate-400">{d}</span>)}
                      </div>
                      <div className="grid grid-cols-7 gap-1">
                        {cells.map((d, i) => d === null
                          ? <span key={`e-${i}`} />
                          : <button key={`d-${i}`} type="button" onClick={() => selectDay(d)}
                              className="text-center text-sm py-1 rounded-sm hover:bg-blue-50 cursor-pointer transition-colors">{d}</button>)}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          <table className="w-full min-w-[540px] border-collapse">
            <thead>
              <tr className="bg-blue-50">
                <th className="text-left px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200">{t("totalAmount", lang)}</th>
                <th className="text-left px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200">{t("taxRate", lang)}</th>
                <th className="text-left px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200">{t("taxAmount", lang)}</th>
                <th className="text-left px-3 py-2.5 text-sm font-700 text-white bg-[#1a3458] border border-[#1a3458]">{t("billedAmount", lang)}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="px-3 py-2.5 font-mono font-600 text-slate-800 border border-slate-200">¥{subtotal.toLocaleString()}</td>
                <td className="px-2 py-1 border border-slate-200"><label className="inline-flex items-center gap-1"><input aria-label={t("taxRate", lang)} type="number" min="0" max="100" step="0.1" value={invoiceTaxPercent} onChange={event => setInvoiceTaxPercent(Math.max(0, Math.min(100, Number(event.target.value) || 0)))} className="w-16 rounded-sm border border-slate-300 px-1.5 py-1 text-right font-mono text-sm print:border-0 print:p-0" /><span>%</span></label></td>
                <td className="px-3 py-2.5 font-mono text-slate-700 border border-slate-200">¥{tax.toLocaleString()}</td>
                <td className="px-3 py-2.5 font-mono font-700 text-[#0d7377] border border-slate-200">¥{billed.toLocaleString()}</td>
              </tr>
            </tbody>
          </table>

          <table className="mt-6 w-full min-w-[540px] border-collapse text-base">
            <thead>
              <tr className="bg-blue-50">
                <th className="text-left px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200">{t("itemLabel", lang)}</th>
                <th className="text-right px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200 w-28">{t("unitPriceLabel", lang)}</th>
                <th className="text-right px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200 w-20">{t("qtyLabel", lang)}</th>
                <th className="text-right px-3 py-2.5 text-sm font-600 text-slate-600 border border-slate-200 w-32">{t("invoiceAmount", lang)}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((o, itemIndex) => (
                <tr key={o.id} className={`bg-white ${Math.floor(itemIndex / pageSize) + 1 !== visiblePage ? "hidden print:table-row" : ""}`}>
                  <td className="px-3 py-2.5 text-slate-800 border-b border-slate-100">
                    <span className="block">{o.productName}</span>
                    <span className="block font-mono text-xs text-slate-400">{o.orderNumber} / {o.client}</span>
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-sm text-slate-600 border-b border-slate-100">¥{(o.quantity > 0 ? o.orderAmount / o.quantity : 0).toLocaleString()}</td>
                  <td className="px-3 py-2.5 text-right text-slate-700 border-b border-slate-100">{o.quantity}</td>
                  <td className="px-3 py-2.5 text-right font-mono font-600 text-slate-800 border-b border-slate-100">¥{o.orderAmount.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <p className="text-center text-xs text-slate-300 mt-8">{t("pageOf", lang).replace("{c}", String(visiblePage)).replace("{t}", String(totalPages))}</p>
          <div className="mt-6 border-t border-slate-200 pt-3">
            <label className="text-xs font-600 text-slate-500">{lang === "ja" ? "請求書発行メモ" : "Invoice issue note"}</label>
            <textarea value={invoiceNote} onChange={event => setInvoiceNote(event.target.value)} rows={2} placeholder={lang === "ja" ? "備考を入力" : "Add a note"} className="mt-1 w-full resize-none rounded-sm border border-slate-300 px-3 py-2 text-sm" />
          </div>
        </div>
      </div>
    </AppShell>
  );
}

// ---- Page 4: Client master ----

function ClientMasterPage({ clients, setClients, products, scanRouting, advanceScan, initialSelection, browseGuided, lang, setLang, onNavigate }: {
  clients: Client[]; setClients: React.Dispatch<React.SetStateAction<Client[]>>;
  products: Product[];
  advanceScan: (route: ScanRouting) => boolean;
  lang: Lang; setLang: (l: Lang) => void;
  onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
} & GuidedPageProps<Client>) {
  const canDelete = useCanDelete();
  const dialog = useDialog();
  const isScanRouted = scanRouting.stage === "need-client" && scanRouting.data !== null;
  const sd = scanRouting.data;
  const scope = isScanRouted ? guidedDraftScope(scanRouting, "client") : "client";
  const saveLock = useRef(false);
  const [saving, setSaving] = useState(false);

  const blankForm = (): Client => ({ id: `c${Date.now()}`, name: sd && isScanRouted ? sd.client : "", phone: sd && isScanRouted ? sd.clientPhone : "", email: "", postalCode: sd && isScanRouted ? sd.clientPostalCode : "", address: sd && isScanRouted ? sd.clientAddress : "" });

  const [selectedId, setSelectedId] = useDurableState(`${scope}-selection`, initialSelection ? initialSelection.record?.id ?? "" : isScanRouted ? "" : clients[0]?.id ?? "", Boolean(initialSelection));
  const [form, setForm] = useDurableState<Client>(`${scope}-form`, () => initialSelection ? initialSelection.record ?? blankForm() : isScanRouted ? blankForm() : clients[0] ?? blankForm(), Boolean(initialSelection));
  const [isNew, setIsNew] = useDurableState(`${scope}-new`, initialSelection ? !initialSelection.record : isScanRouted, Boolean(initialSelection));
  const [dirty, setDirty] = useDurableState(`${scope}-dirty`, isScanRouted || Boolean(initialSelection && !initialSelection.record), Boolean(initialSelection));
  const [search, setSearch] = useState("");
  const [listPage, setListPage] = useState(0);
  const [clientPage, setClientPage] = useState({ rows: clients, total: clients.length });
  const [errors, setErrors] = useState<FormErrors>({});
  const listPanel = useResizablePanel({ initial: 240, min: 160, max: 460, storageKey: "kiyometa.clients.list" });

  useEffect(() => {
    if (initialSelection) { setForm(form); setSelectedId(selectedId); setIsNew(isNew); setDirty(dirty); }
  }, []); // Persist the explicit selection when a guided form is paused.

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchClientsPage({ page: listPage, pageSize: 50, search, signal: controller.signal })
        .then(({ rows, total }) => setClientPage({ rows, total }))
        .catch(error => { if (!controller.signal.aborted) reportConnectivityError(error); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [listPage, search]);
  useEffect(() => setListPage(0), [search]);
  const filteredClients = clientPage.rows;

  const sf = (v: keyof Client) => (e: string) => {
    setForm(prev => ({ ...prev, [v]: e }));
    setErrors(prev => ({ ...prev, [v]: "" }));
    setDirty(true);
  };

  const handleNew = () => {
    if (saveLock.current) return;
    if (isScanRouted) { browseGuided(null); return; }
    setForm({ id: `c${Date.now()}`, name: "", phone: "", email: "", postalCode: "", address: "" });
    setIsNew(true); setSelectedId(""); setErrors({}); setDirty(true);
  };

  const handleSave = async () => {
    if (saveLock.current) return false;
    saveLock.current = true;
    setSaving(true);
    try {
      const cleaned = cleanClient(form);
      setForm(cleaned);
      let validationClients = clients;
      try {
        validationClients = (await fetchClientsPage({ search: cleaned.name, pageSize: 100 })).rows;
      } catch (error) {
        dialog.alert(friendlyNetworkMessage(error, lang));
        return false;
      }
      const errs = validateClient(cleaned, validationClients, isNew, lang);
      if (Object.keys(errs).length > 0) { setErrors(errs); return false; }
      const candidate = isNew && !/^[0-9a-f-]{36}$/i.test(cleaned.id) ? { ...cleaned, id: genUUID() } : cleaned;
      setForm(candidate);
      let saved: Client;

      try {
        saved = await upsertClient(candidate);
      } catch (err) {
        const message = friendlyNetworkMessage(err, lang);
        dialog.alert(lang === "ja" ? `取引先の保存に失敗しました: ${message}` : `Failed to save client: ${message}`);
        return false;
      }

      setClients(prev => {
        const exists = prev.some(c => c.id === saved.id);
        return exists
          ? prev.map(c => c.id === saved.id ? saved : c)
          : [...prev, saved];
      });
      setClientPage(previous => ({ ...previous, rows: previous.rows.some(client => client.id === saved.id) ? previous.rows.map(client => client.id === saved.id ? saved : client) : [saved, ...previous.rows], total: previous.total + (previous.rows.some(client => client.id === saved.id) ? 0 : 1) }));
      setForm(saved);
      setSelectedId(saved.id);
      setIsNew(false);
      setErrors({});
      setDirty(false);

      // Continue scan routing
      if (isScanRouted && sd) {
        const product = findProductMatch(products, saved.name, sd.productName, sd.productNumber);
        const data = { ...sd, client: saved.name, productName: product?.productName ?? sd.productName };
        const advanced = advanceScan({ ...scanRouting, stage: product ? "filling" : "need-product", data });
        if (!advanced) setDirty(true);
        return advanced;
      }
      return true;
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  };

  useNavigationGuard({ dirty: isScanRouted || dirty, guided: isScanRouted, save: handleSave, discard: () => { setDirty(false); setErrors({}); } });

  const handlePostalSearch = () => {
    const e: FormErrors = {};
    if (!POSTAL_RE.test(form.postalCode)) {
      e.postalCode = "Format must be: 3 digits, hyphen, 4 digits (e.g. 393-0011).";
      setErrors(prev => ({ ...prev, ...e }));
      return;
    }
    // Mock API response
    setForm(prev => ({ ...prev, address: t("addressAutoFill", lang).replace("{postal}", prev.postalCode) }));
    setDirty(true);
  };

  const handleDelete = async () => {
    if (isNew || !(await dialog.confirm("Delete this client? You can recover it with Undo.", { tone: "danger" }))) return;
    const deletedId = form.id;
    try {
      await deleteClient(deletedId);
    } catch (err) {
      dialog.alert(lang === "ja" ? `取引先の削除に失敗しました: ${saveErrorMessage(err, lang)}` : `Failed to delete client: ${saveErrorMessage(err, lang)}`);
      return;
    }
    const rest = clients.filter(client => client.id !== deletedId);
    setClients(rest);
    setClientPage(previous => ({ rows: previous.rows.filter(client => client.id !== deletedId), total: Math.max(0, previous.total - 1) }));
    setDirty(false);
    if (rest[0]) {
      setForm(rest[0]);
      setSelectedId(rest[0].id);
      setIsNew(false);
    } else {
      handleNew();
    }
  };

  return (
    <AppShell onNavigate={onNavigate} title={t("clientMaster", lang)} activePage="client-master" showBack backTarget="home" backLabel={t("backButton", lang)} lang={lang} setLang={setLang}>
      {isScanRouted && (
        <ScanBanner message={lang === "ja" ? `取引先「${sd?.client}」が取引先マスタに見つかりませんでした。下の入力内容を確認のうえ保存してください。スキャン受注の取込を続行できます。` : `Client "${sd?.client}" was not found in the Client Master. Please review the pre-filled details below and click Save to continue the scanned order import.`} />
      )}
      <PageContainer className="route-content responsive-workspace flex flex-1 overflow-hidden">
        <aside ref={listPanel.panelRef} className="responsive-panel responsive-panel-list w-60 bg-white border-r border-slate-200 flex flex-col shrink-0 overflow-hidden">
          <div className="p-3 border-b border-slate-200 shrink-0">
            <div className="flex items-center gap-2 px-3.5 py-2.5 border-2 border-slate-300 rounded-sm bg-white transition-colors">
              <Icon name="search" size={15} className="text-slate-400 shrink-0" />
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t("searchClients", lang)}
                className="w-full bg-transparent text-base placeholder:text-slate-400 focus:outline-none" />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {filteredClients.length === 0 ? (
              <div className="px-4 py-6 text-sm text-slate-400 text-center">{t("noClientsFound", lang)}</div>
            ) : filteredClients.map(c => (
              <button key={c.id} disabled={saving} onClick={() => {
                if (isScanRouted) { browseGuided(c); return; }
                setForm(c); setSelectedId(c.id); setIsNew(false); setErrors({}); setDirty(false);
              }}
                className={`w-full text-left px-4 py-3.5 border-b border-slate-100 hover:bg-slate-50 cursor-pointer transition-colors ${selectedId === c.id ? "bg-blue-50 border-l-4 border-l-[#1a3458]" : "border-l-4 border-l-transparent"}`}>
                <div className="font-600 text-base text-slate-800 truncate">{c.name}</div>
                <div className="text-sm text-slate-400 mt-0.5 font-mono">〒 {c.postalCode}</div>
              </button>
            ))}
          </div>
          {clientPage.total > 50 && <div className="flex items-center justify-between border-t border-slate-200 p-2 text-xs">
            <button type="button" disabled={listPage === 0} onClick={() => setListPage(page => page - 1)} className="rounded border px-2 py-1 disabled:opacity-40">{lang === "ja" ? "前へ" : "Previous"}</button>
            <span>{listPage + 1} / {Math.ceil(clientPage.total / 50)}</span>
            <button type="button" disabled={(listPage + 1) * 50 >= clientPage.total} onClick={() => setListPage(page => page + 1)} className="rounded border px-2 py-1 disabled:opacity-40">{lang === "ja" ? "次へ" : "Next"}</button>
          </div>}
        </aside>

        <ResizeHandle label={t("resizeList", lang)} {...listPanel.handleProps} />

        <main className="page-enter responsive-main flex-1 overflow-y-auto p-4 sm:p-7">
          {Object.values(errors).some(v => v) && (
            <div className="flex items-start gap-3 px-4 py-3 mb-4 bg-red-50 border border-red-200 rounded-sm max-w-lg">
              <Icon name="alert-triangle" size={17} className="text-red-600 mt-0.5 shrink-0" />
              <div>
                <p className="text-sm text-red-700">{t("errorBanner", lang)}</p>
                <ul className="list-disc list-inside mt-1 space-y-0.5">
                  {Object.entries(errors).filter(([, v]) => v).map(([k, v]) => (
                    <li key={k} className="text-sm text-red-700">{v}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          <div className="max-w-lg">
            <div className="flex items-center gap-2 mb-5">
              <h2 className="text-lg font-700 text-slate-800">
                {isNew ? t("newClient", lang) : dirty ? `${t("editingPrefix", lang)}: ${form.name}` : t("clientDetails", lang)}
              </h2>
              {dirty && <span className="w-2.5 h-2.5 rounded-full bg-orange-500 animate-pulse shrink-0" />}
            </div>
            <fieldset disabled={saving} className="bg-white border border-slate-200 rounded-sm p-6 space-y-4">
              <FieldBox label={t("clientNameLabel", lang)} error={errors.name}>
                <TextInput value={form.name} onChange={sf("name")} hasError={!!errors.name} maxLength={100} />
                <p className="text-xs text-slate-400 mt-0.5 text-right">{form.name.length}/100</p>
              </FieldBox>
              <FieldBox label={t("phoneNumber", lang)} error={errors.phone}>
                <TextInput value={form.phone} onChange={sf("phone")} hasError={!!errors.phone} maxLength={20} placeholder={lang === "ja" ? "例: 0266-28-0105" : "e.g. 0266-28-0105"} />
                <p className="text-xs text-slate-400 mt-0.5">{lang === "ja" ? "数字とハイフンのみ、最大20文字" : "Digits and hyphens only, max 20 characters"}</p>
              </FieldBox>
              <FieldBox label={t("emailAddress", lang)}>
                <TextInput type="email" value={form.email} onChange={sf("email")} placeholder="info@example.com" />
              </FieldBox>
              <FieldBox label={t("postalCodeLabel", lang)} error={errors.postalCode}>
                <div className="flex gap-2">
                  <TextInput value={form.postalCode} onChange={sf("postalCode")} hasError={!!errors.postalCode} placeholder={lang === "ja" ? "例: 393-0011" : "e.g. 393-0011"} />
                  <Btn variant="outline" size="sm" onClick={handlePostalSearch} ariaLabel={lang === "ja" ? "郵便番号から住所を検索" : "Find address from postal code"}><Icon name="search" size={14} /></Btn>
                </div>
                <p className="text-xs text-slate-400 mt-0.5">{lang === "ja" ? "形式: 3桁-4桁" : "Format: 3 digits, hyphen, 4 digits"}</p>
              </FieldBox>
              <FieldBox label={t("addressLabel", lang)} error={errors.address}>
                <TextInput value={form.address} onChange={sf("address")} hasError={!!errors.address} maxLength={255} />
                <p className="text-xs text-slate-400 mt-0.5 text-right">{form.address.length}/255</p>
              </FieldBox>
            </fieldset>
          </div>
        </main>
      </PageContainer>

      <footer className="grid shrink-0 grid-cols-2 gap-2 bg-[#1a3458] px-3 py-3 min-[390px]:grid-cols-3 sm:flex sm:items-center sm:gap-3 sm:px-5">
        <Btn variant="ghost" size="lg" onClick={handleNew}><Icon name="plus" size={15} />{t("newButton", lang)}</Btn>
        <div className="hidden flex-1 sm:block" />
        <Btn variant="action" size="lg" onClick={handleSave} disabled={saving || !dirty || Object.values(errors).some(v => v)}><Icon name="save" size={15} />{isScanRouted ? t("saveAndContinue", lang) : t("saveButton", lang)}</Btn>
        <Btn variant="danger" size="lg" className="col-span-2 justify-center min-[390px]:col-span-1" disabled={isNew || !canDelete} title={canDelete ? undefined : deleteHint(lang)} onClick={() => void handleDelete()}>
          <Icon name="trash" size={15} />{t("deleteButton", lang)}
        </Btn>
      </footer>
    </AppShell>
  );
}

// ---- Page 5: Product master ----

function ProductMasterPage({ products, setProducts, clients, scanRouting, advanceScan, initialSelection, browseGuided, lang, setLang, onNavigate }: {
  products: Product[]; setProducts: React.Dispatch<React.SetStateAction<Product[]>>;
  clients: Client[];
  advanceScan: (route: ScanRouting) => boolean;
  lang: Lang; setLang: (l: Lang) => void;
  onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
} & GuidedPageProps<Product>) {
  const { profile } = useAuth();
  const canDelete = useCanDelete();
  const dialog = useDialog();
  const isScanRouted = scanRouting.stage === "need-product" && scanRouting.data !== null;
  const sd = scanRouting.data;
  const scope = isScanRouted ? guidedDraftScope(scanRouting, "product") : "product";

  const blankForm = (): Product => ({
    id: `p${Date.now()}`,
    clientName: sd && isScanRouted ? sd.client : "",
    productName: sd && isScanRouted ? sd.productName : "",
    productNumber: sd && isScanRouted ? sd.productNumber : "",
    internalCompanyName: "",
    unitPrice: sd && isScanRouted ? sd.unitPrice : "",
    tasks: makeTasks(54).map((task, i) => i === 0 && sd && isScanRouted && sd.processName ? { ...task, content: sd.processName } : task),
    drawings: makeDrawings(7),
    drawingPaths: makeDrawings(7),
  });

  const [selectedId, setSelectedId] = useDurableState(`${scope}-selection`, initialSelection ? initialSelection.record?.id ?? "" : isScanRouted ? "" : products[0]?.id ?? "", Boolean(initialSelection));
  const [form, setForm] = useDurableState<Product>(`${scope}-form`, () => initialSelection ? initialSelection.record ?? blankForm() : isScanRouted ? blankForm() : products[0] ?? blankForm(), Boolean(initialSelection));
  const [isNew, setIsNew] = useDurableState(`${scope}-new`, initialSelection ? !initialSelection.record : isScanRouted, Boolean(initialSelection));
  const isWide = useIsTabletOrWider();
  const [dirty, setDirty] = useDurableState(`${scope}-dirty`, isScanRouted || Boolean(initialSelection && !initialSelection.record), Boolean(initialSelection));
  const [errors, setErrors] = useState<FormErrors>({});
  const [search, setSearch] = useState("");
  const [listPage, setListPage] = useState(0);
  const [productPage, setProductPage] = useState({ rows: products, total: products.length });
  const drawingIndex = useRef<number | null>(null);
  const [readingDrawing, setReadingDrawing] = useState(false);
  const [loadingProduct, setLoadingProduct] = useState(false);
  const saveLock = useRef(false);
  const [savingProduct, setSavingProduct] = useState(false);
  const [focusedRow, setFocusedRow] = useState<number | null>(null);
  const [showCalcInfo, setShowCalcInfo] = useState(false);
  const [inventoryItems, setInventoryItems] = useState<InventoryItem[]>([]);
  const [allBom, setAllBom] = useState<BomItem[]>([]);
  const [operationCatalog, setOperationCatalog] = useState<ManufacturingOperation[]>([]);
  const [materialItemId, setMaterialItemId] = useDurableState("product-material-item", "");
  const [materialQty, setMaterialQty] = useDurableState("product-material-qty", 1);
  const [materialBusy, setMaterialBusy] = useState(false);
  const [materialError, setMaterialError] = useState("");
  const listPanel = useResizablePanel({ initial: 240, min: 160, max: 460, storageKey: "kiyometa.products.list" });
  const fileRef = useRef<HTMLInputElement>(null);
  // The product-drawings bucket is private, so display URLs are signed per
  // product on open rather than stored. signToken guards against a slow sign
  // for a product the user has already navigated away from landing on the form
  // they are now looking at.
  const signToken = useRef(0);
  const [drawingSigning, setDrawingSigning] = useState(false);
  const [drawingSignError, setDrawingSignError] = useState(false);
  const [drawingError, setDrawingError] = useState("");
  const [savedPreviews, setSavedPreviews] = useState<{ path: string; src: string }[]>([]);

  const loadDrawingUrls = async (product: Product, token: number) => {
    setDrawingSignError(false);
    const hasDrawings = product.drawingPaths.some(Boolean);
    setDrawingSigning(hasDrawings);
    if (!hasDrawings) return;
    try {
      const urls = await signProductDrawings(product.drawingPaths);
      if (token !== signToken.current) return;
      setForm(prev => prev.id === product.id ? {
        ...prev,
        drawings: prev.drawings.map((src, index) => {
          const path = product.drawingPaths[index];
          return path && prev.drawingPaths[index] === path ? urls[index] || src : src;
        }),
      } : prev);
    } catch {
      if (token === signToken.current) setDrawingSignError(true);
    } finally {
      if (token === signToken.current) setDrawingSigning(false);
    }
  };

  // The product list is loaded without the 54-row task schedule and the drawing
  // keys, so opening a product has to pull the full row before it can be shown.
  // Fetching per selection also keeps the list payload small on the 3s refresh.
  const openProduct = async (p: Product) => {
    if (saveLock.current) return;
    const token = ++signToken.current;
    setLoadingProduct(true);
    try {
      const full = await fetchProduct(p.id);
      if (token !== signToken.current) return;
      if (!full) throw new Error(lang === "ja" ? "製品が見つかりませんでした。" : "This product is no longer available.");
      setForm(full);
      setSelectedId(full.id);
      setIsNew(false);
      setErrors({});
      setDirty(false);
      setDrawingError("");
      setSavedPreviews([]);
      void loadDrawingUrls(full, token);
    } catch (err) {
      if (token === signToken.current) {
        void dialog.alert(friendlyNetworkMessage(err, lang));
        void loadDrawingUrls(form, token);
      }
    } finally {
      if (token === signToken.current) setLoadingProduct(false);
    }
  };

  // useState cannot await, so the product selected on first render is loaded
  // here instead.
  useEffect(() => {
    if (initialSelection) {
      if (initialSelection.record) void openProduct(initialSelection.record);
      else { setForm(form); setSelectedId(""); setIsNew(true); setDirty(true); }
      return;
    }
    if (isScanRouted || isNew) return;
    if (readRecovery<Product>(profile.id, "product-form")) {
      void loadDrawingUrls(form, ++signToken.current);
      return;
    }
    const initial = products[0];
    if (!initial) return;
    void openProduct(initial);
    // Intentionally mount-only: later selections go through openProduct.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const taskErrors = Object.entries(errors).filter(([k, v]) => k.startsWith("task_") && v);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchProductsPage({ page: listPage, pageSize: 50, search, signal: controller.signal })
        .then(({ rows, total }) => setProductPage({ rows, total }))
        .catch(error => { if (!controller.signal.aborted) reportConnectivityError(error); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [listPage, search]);
  useEffect(() => setListPage(0), [search]);
  const filtered = productPage.rows;
  const totalTime = form.tasks.reduce((s, t) => s + (t.time === "" ? 0 : Number(t.time)), 0);
  // These three were rebuilt from scratch on every render: productMaterials
  // scanned the whole BOM table, inventoryById ran a linear .find() per call
  // (once per material row), and the material picker ran a nested
  // inventory x BOM filter for every option. Same results, built once.
  const productMaterials = useMemo(() => allBom.filter(row => row.productId === form.id), [allBom, form.id]);
  const inventoryById = useMemo(() => {
    const byId = new Map(inventoryItems.map(item => [item.id, item]));
    return (id: string) => byId.get(id);
  }, [inventoryItems]);
  const availableMaterialItems = useMemo(() => {
    const used = new Set(productMaterials.map(row => row.inventoryItemId));
    return inventoryItems.filter(item => item.category !== "finished_good" && !used.has(item.id));
  }, [inventoryItems, productMaterials]);

  const reloadMaterials = async () => {
    const data = await fetchProductMaterialData();
    setInventoryItems(data.items);
    setAllBom(data.bom);
  };

  useEffect(() => {
    void reloadMaterials().catch(error => { if (isConnectivityError(error)) reportConnectivityError(error); else setMaterialError(friendlyNetworkMessage(error, lang)); });
  }, []); // Product/inventory data is refreshed again after every BOM write.

  useEffect(() => {
    const controller = new AbortController();
    void fetchManufacturingOperations(controller.signal).then(setOperationCatalog).catch(error => {
      if (!controller.signal.aborted) {
        if (isConnectivityError(error)) { reportConnectivityError(error); return; }
        if (isConnectivityError(error)) reportConnectivityError(error);
        else setMaterialError(friendlyNetworkMessage(error, lang));
      }
    });
    return () => controller.abort();
  }, []);

  const addMaterial = async () => {
    if (isNew) {
      setMaterialError("Save the product before adding materials.");
      return;
    }
    if (!materialItemId || materialQty <= 0) return;
    setMaterialBusy(true);
    setMaterialError("");
    try {
      await saveBomItem({
        id: genUUID(), bomNo: "", productId: form.id,
        inventoryItemId: materialItemId, componentProductId: "", parentBomNo: "", quantityPerUnit: materialQty, notes: "",
      });
      await reloadMaterials();
      setMaterialItemId("");
      setMaterialQty(1);
    } catch (error) {
      setMaterialError(friendlyNetworkMessage(error, lang));
    } finally {
      setMaterialBusy(false);
    }
  };

  const removeMaterial = async (row: BomItem) => {
    if (!(await dialog.confirm(`Remove ${row.bomNo} from this product? You can recover it with Undo.`, { tone: "danger" }))) return;
    setMaterialBusy(true);
    setMaterialError("");
    try {
      await deleteBomItem(row.id);
      await reloadMaterials();
    } catch (error) {
      setMaterialError(friendlyNetworkMessage(error, lang));
    } finally {
      setMaterialBusy(false);
    }
  };

  const sf = (v: keyof Product) => (e: string) => {
    setForm(prev => ({ ...prev, [v]: e }));
    setErrors(prev => ({ ...prev, [v]: "" }));
    setDirty(true);
  };

  const setTaskContent = (index: number, content: string) => {
    const operation = operationCatalog.find(candidate => candidate.operationName === content || candidate.operationNameJa === content);
    const tasks = form.tasks.map((task, taskIndex) => taskIndex === index ? {
      ...task,
      content,
      time: task.time === "" && operation?.defaultMinutes != null ? operation.defaultMinutes : task.time,
    } : task);
    setForm(previous => ({ ...previous, tasks }));
    setErrors(previous => ({ ...previous, [`task_content_${index}`]: "" }));
    setDirty(true);
  };

  const handleNew = () => {
    if (isScanRouted) { browseGuided(null); return; }
    ++signToken.current;
    setDrawingSigning(false);
    setDrawingSignError(false);
    setDrawingError("");
    setSavedPreviews([]);
    setForm({ id: `p${Date.now()}`, clientName: "", productName: "", productNumber: "", internalCompanyName: "", unitPrice: "", tasks: makeTasks(54), drawings: makeDrawings(7), drawingPaths: makeDrawings(7) });
    setIsNew(true); setSelectedId(""); setErrors({}); setDirty(true);
  };

  const handleDrawingClick = (i: number) => {
    drawingIndex.current = i;
    fileRef.current?.click();
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const index = drawingIndex.current;
    const productId = form.id;
    drawingIndex.current = null;
    if (file && index !== null) {
      // Checked before the read, so an oversized or unexpected file never
      // becomes a multi-megabyte data URL in component state. The signed URL
      // for a drawing is served from this project's own storage origin, so an
      // .svg or .html accepted here would be rendered as active content by
      // anyone who opened the link.
      const rejection = validateDrawingFile(file);
      if (rejection) {
        setDrawingError(rejection);
        e.target.value = "";
        return;
      }
      setDrawingError("");
      setReadingDrawing(true);
      const reader = new FileReader();
      reader.onload = () => {
        setForm(prev => {
          if (prev.id !== productId) return prev;
          const drawings = [...prev.drawings];
          drawings[index] = String(reader.result);
          // The slot now holds a new file, so the old Storage key is stale and
          // must go: leaving it would make the next save re-point the row at
          // the drawing that was just replaced.
          const drawingPaths = [...prev.drawingPaths];
          drawingPaths[index] = "";
          return { ...prev, drawings, drawingPaths };
        });
        setDirty(true);
      };
      reader.onerror = () => setDrawingError(lang === "ja" ? "ファイルを読み込めませんでした。" : "The selected file could not be read.");
      reader.onloadend = () => setReadingDrawing(false);
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  };

  const removeDrawing = (i: number) => {
    setForm(prev => {
      const drawings = [...prev.drawings];
      drawings[i] = "";
      const drawingPaths = [...prev.drawingPaths];
      drawingPaths[i] = "";
      return { ...prev, drawings, drawingPaths };
    });
    setDirty(true);
  };

  const addDrawingSlots = () => {
    setForm(prev => ({
      ...prev,
      drawings: [...prev.drawings, "", "", "", ""],
      drawingPaths: [...prev.drawingPaths, "", "", "", ""],
    }));
    setDirty(true);
  };

  const handleSave = async () => {
    if (saveLock.current || loadingProduct || readingDrawing) return false;
    saveLock.current = true;
    setSavingProduct(true);
    try {
      const cleaned = cleanProduct(form);
      const validationProducts = (await fetchProductsPage({ search: cleaned.productNumber || cleaned.productName, pageSize: 100 })).rows;
      const errs = validateProduct(cleaned, validationProducts, isNew, lang);
      if (Object.keys(errs).length > 0) { setErrors(errs); return false; }
      const record = isNew && !/^[0-9a-f-]{36}$/i.test(cleaned.id) ? { ...cleaned, id: genUUID() } : cleaned;
      setForm(record);

      const saved = await upsertProduct(record);
      const token = ++signToken.current;
      setProducts(prev => prev.some(p => p.id === saved.id)
        ? prev.map(p => p.id === saved.id ? saved : p)
        : [...prev, saved]);
      setProductPage(previous => {
        const exists = previous.rows.some(product => product.id === saved.id);
        return { rows: exists ? previous.rows.map(product => product.id === saved.id ? saved : product) : [saved, ...previous.rows].slice(0, 50), total: previous.total + (exists ? 0 : 1) };
      });
      setSavedPreviews(previous => saved.drawingPaths.map((path, index) => ({
        path,
        src: record.drawings[index]?.startsWith("data:") ? record.drawings[index]
          : previous[index]?.path === path ? previous[index].src : "",
      })));
      setForm({
        ...saved,
        drawings: saved.drawings.map((src, index) => saved.drawingPaths[index] === record.drawingPaths[index] ? record.drawings[index] || src : src),
      });
      void loadDrawingUrls(saved, token);
      setSelectedId(saved.id);
      setIsNew(false);
      setErrors({});
      setDirty(false);
      if (isScanRouted && sd) {
        const advanced = advanceScan({ ...scanRouting, stage: "filling", data: { ...sd, client: saved.clientName,
          productName: saved.productName, productNumber: saved.productNumber } });
        if (!advanced) setDirty(true);
        return advanced;
      }
      return true;
    } catch (err) {
      const message = err instanceof AppError && err.rc === "TXN-001" ? userError(err, lang)
        : lang === "ja" ? `製品の保存に失敗しました: ${saveErrorMessage(err, lang)}` : `Failed to save product: ${saveErrorMessage(err, lang)}`;
      void dialog.alert(message);
      return false;
    } finally {
      saveLock.current = false;
      setSavingProduct(false);
    }
  };

  useNavigationGuard({ dirty: isScanRouted || dirty, guided: isScanRouted, save: handleSave, discard: () => { setDirty(false); setErrors({}); } });

  const handleDelete = async () => {
    if (isNew || !(await dialog.confirm("Delete this product? You can recover it with Undo.", { tone: "danger" }))) return;
    const deletedId = form.id;
    try {
      await deleteProduct(deletedId);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      const message = code === "23503"
        ? lang === "ja"
          ? "この製品は受注またはBOMで使用中のため削除できません。先に参照先を変更または削除してください。"
          : "This product is still used by an order or BOM. Reassign or remove those references before deleting it."
        : saveErrorMessage(err, lang);
      dialog.alert(lang === "ja" ? `製品の削除に失敗しました: ${message}` : `Failed to delete product: ${message}`);
      return;
    }
    const rest = productPage.rows.filter(product => product.id !== deletedId);
    setProducts(previous => previous.filter(product => product.id !== deletedId));
    setProductPage(previous => ({ rows: previous.rows.filter(product => product.id !== deletedId), total: Math.max(0, previous.total - 1) }));
    setDirty(false);
    if (rest[0]) {
      void openProduct(rest[0]);
    } else {
      handleNew();
    }
  };

  return (
    <AppShell onNavigate={onNavigate} title={t("productMaster", lang)} activePage="product-master" showBack backTarget="home" backLabel={t("backButton", lang)} lang={lang} setLang={setLang}>
      {isScanRouted && (
        <ScanBanner message={lang === "ja" ? `製品「${sd?.productName}」(${sd?.productNumber}) が製品マスタに見つかりませんでした。下の入力内容を確認のうえ保存してください。スキャン受注の取込を続行できます。` : `Product "${sd?.productName}" (${sd?.productNumber}) was not found in the Product Master. Please review the pre-filled details below and click Save to continue the scanned order import.`} />
      )}
      <PageContainer className="route-content responsive-workspace flex flex-1 overflow-hidden">
        <aside ref={listPanel.panelRef} className="responsive-panel responsive-panel-list w-60 bg-white border-r border-slate-200 flex flex-col shrink-0 overflow-hidden">
          <div className="p-3 border-b border-slate-200 shrink-0">
            <div className="flex items-center gap-2 px-3.5 py-2.5 border-2 border-slate-300 rounded-sm bg-white transition-colors">
              <Icon name="search" size={15} className="text-slate-400 shrink-0" />
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t("searchItemPlaceholder", lang)}
                className="w-full bg-transparent text-base placeholder:text-slate-400 focus:outline-none" />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {filtered.length === 0 ? (
              <div className="px-4 py-6 text-sm text-slate-400 text-center">{t("noProductsFound", lang)}</div>
            ) : filtered.map(p => (
              <button key={p.id} disabled={savingProduct || readingDrawing} onClick={() => {
                if (isScanRouted) { browseGuided(p); return; }
                void openProduct(p);
              }}
                className={`w-full text-left px-4 py-3.5 border-b border-slate-100 hover:bg-slate-50 cursor-pointer transition-colors ${selectedId === p.id ? "bg-blue-50 border-l-4 border-l-[#1a3458]" : "border-l-4 border-l-transparent"}`}>
                <div className="font-600 text-base text-slate-800 truncate">{p.productName}</div>
                <div className="text-sm text-slate-400 font-mono truncate">{p.productNumber}</div>
                {p.internalCompanyName && <div className="truncate text-xs font-600 text-[#0d7377]">{p.internalCompanyName}</div>}
                <div className="text-sm text-[#0d7377] mt-0.5">{p.unitPrice === "" ? "-" : `¥${Number(p.unitPrice).toLocaleString()}`}</div>
              </button>
            ))}
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-200 p-2 text-xs text-slate-500">
            <button type="button" disabled={listPage === 0} onClick={() => setListPage(page => Math.max(0, page - 1))} className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40">{lang === "ja" ? "前へ" : "Previous"}</button>
            <span>{listPage + 1} / {Math.max(1, Math.ceil(productPage.total / 50))}</span>
            <button type="button" disabled={(listPage + 1) * 50 >= productPage.total} onClick={() => setListPage(page => page + 1)} className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40">{lang === "ja" ? "次へ" : "Next"}</button>
          </div>
        </aside>

        <ResizeHandle label={t("resizeList", lang)} {...listPanel.handleProps} />

        <main className="page-enter responsive-main flex-1 overflow-y-auto p-4 sm:p-5">
          <fieldset disabled={loadingProduct || savingProduct} className="min-w-0">
          {(Object.entries(errors).some(([k, v]) => v && !k.startsWith("task_")) || taskErrors.length > 0) && (
            <div className="flex items-start gap-3 px-4 py-3 mb-4 bg-red-50 border border-red-200 rounded-sm">
              <Icon name="alert-triangle" size={17} className="text-red-600 mt-0.5 shrink-0" />
              <div>
                <p className="text-sm text-red-700">{t("errorBanner", lang)}</p>
                <ul className="list-disc list-inside mt-1 space-y-0.5">
                  {Object.entries(errors).filter(([k, v]) => v && !k.startsWith("task_")).map(([k, v]) => (
                    <li key={k} className="text-sm text-red-700">{v}</li>
                  ))}
                  {taskErrors.map(([k, v]) => (
                    <li key={k} className="text-sm text-red-700">{v}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-sm p-5 space-y-5">
            <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleFileChange} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FieldBox label={t("clientNameLabel", lang)}>
                <SelectInput value={form.clientName} onChange={sf("clientName")} placeholder={t("selectPlaceholder", lang)} options={["", ...clients.map(c => c.name)]} />
              </FieldBox>
              <FieldBox label={t("productNameLabel", lang)} error={errors.productName}>
                <TextInput value={form.productName} onChange={sf("productName")} hasError={!!errors.productName} maxLength={100} />
                <p className="text-xs text-slate-400 mt-0.5 text-right">{form.productName.length}/100</p>
              </FieldBox>
              <FieldBox label={t("productNumberLabel", lang)} error={errors.productNumber}>
                <TextInput value={form.productNumber} onChange={sf("productNumber")} hasError={!!errors.productNumber} maxLength={50} placeholder={lang === "ja" ? "例: NHD-F1772-11" : "e.g. NHD-F1772-11"} />
                <p className="text-xs text-slate-400 mt-0.5">{lang === "ja" ? "英数字・取引先ごとに一意・最大50文字" : "Alphanumeric, unique per client, max 50 characters"}</p>
              </FieldBox>
              <FieldBox label={lang === "ja" ? "社内名称" : "Internal company name"}>
                <TextInput value={form.internalCompanyName ?? ""} onChange={sf("internalCompanyName")} maxLength={100} placeholder={lang === "ja" ? "社内で使う通称" : "Name commonly used inside the company"} />
                <p className="text-xs text-slate-400 mt-0.5">{lang === "ja" ? "製品名・図番と一緒に検索できます" : "Searchable together with the official name and drawing number"}</p>
              </FieldBox>
              <FieldBox label={t("unitPriceYen", lang)} error={errors.unitPrice}>
                <TextInput type="number" value={form.unitPrice === 0 ? "" : form.unitPrice} onChange={e => { const cleanVal = e.replace(/^0+(?=\d)/, ""); setForm(prev => ({ ...prev, unitPrice: cleanVal === "" ? 0 : parseInt(cleanVal, 10) })); setErrors(prev => ({ ...prev, unitPrice: "" })); setDirty(true); }} hasError={!!errors.unitPrice} />
                <p className="text-xs text-slate-400 mt-0.5">{lang === "ja" ? "整数 0〜99,999,999" : "Whole number, 0 to 99,999,999"}</p>
              </FieldBox>
            </div>

            <div>
              <p className="text-sm font-600 text-slate-500 mb-2">{t("drawings", lang).replace("{n}", String(form.drawings.length))}</p>
              {drawingError && (
                <div className="flex items-start gap-2 px-3 py-2 mb-3 bg-red-50 border border-red-200 rounded-sm">
                  <Icon name="alert-triangle" size={15} className="text-red-600 mt-0.5 shrink-0" />
                  <p className="text-xs text-red-800">{drawingError}</p>
                </div>
              )}
              {drawingSignError && (
                <div className="flex items-start gap-2 px-3 py-2 mb-3 bg-amber-50 border border-amber-200 rounded-sm">
                  <Icon name="alert-triangle" size={15} className="text-amber-600 mt-0.5 shrink-0" />
                  <p className="text-xs text-amber-800">
                    {t("drawingSignFailed", lang)}
                  </p>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {form.drawings.map((drawing, i) => {
                  const path = form.drawingPaths[i] ?? "";
                  const preview = savedPreviews[i];
                  const src = path && preview?.path === path && preview.src ? preview.src : drawing;
                  const label = `${t("drawingLabel", lang)} ${i + 1}`;
                  return src || path ? (
                    <DrawingPreview key={i} src={src} path={path} signing={drawingSigning} label={label}
                      loadingLabel={t("drawingLoading", lang)} errorLabel={t("drawingUnavailable", lang)}
                      removeLabel={t("deleteButton", lang)} onRemove={() => removeDrawing(i)} />
                  ) : (
                    <button key={i} type="button" disabled={readingDrawing} onClick={() => handleDrawingClick(i)}
                      className="aspect-video border-2 border-dashed border-slate-300 rounded-sm flex flex-col items-center justify-center gap-1 cursor-pointer hover:border-[#1a3458] hover:bg-[#f5f6f8] transition-colors">
                      <Icon name="image" size={22} className="text-slate-300" />
                      <span className="text-xs text-slate-400">{label}</span>
                      <span className="text-xs text-slate-400 text-center px-2 leading-snug">{t("addImage", lang)}</span>
                    </button>
                  );
                })}
              </div>
              <button onClick={addDrawingSlots} className="mt-3 flex items-center gap-1.5 text-sm text-[#0d7377] hover:text-[#1a3458] cursor-pointer transition-colors">
                <Icon name="plus" size={14} />{t("addDrawingSlots", lang)}
              </button>
            </div>

            <div className="relative flex flex-wrap items-center gap-3 px-4 py-3 bg-[#f5f6f8] border border-slate-200 rounded-sm">
              <span className="text-sm font-600 text-slate-600">{t("totalRequiredTime", lang)}</span>
              <button type="button" onClick={() => setShowCalcInfo(v => !v)}
                className="text-slate-400 hover:text-[#1a3458] cursor-pointer transition-colors shrink-0"
                aria-label={t("autoCalcInfo", lang)}>
                <Icon name="info" size={15} />
              </button>
              <span className="text-2xl font-700 text-[#1a3458] font-mono">{totalTime.toFixed(1)}</span>
              <span className="text-sm text-slate-400">({t("autoCalculated", lang)})</span>
              {showCalcInfo && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowCalcInfo(false)} />
                  <div className="popup-panel absolute left-3 top-full mt-2 z-50 w-72 bg-white border border-slate-200 rounded-sm shadow-lg px-4 py-3 text-sm text-slate-600">
                    {t("autoCalcInfo", lang)}
                  </div>
                </>
              )}
            </div>

            <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
              <div className="flex flex-col gap-3 border-b border-slate-200 bg-slate-50 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h3 className="font-700 text-[#1a3458]">{lang === "ja" ? "この製品の使用材料 (BOM)" : "Materials used by this product (BOM)"}</h3>
                  <p className="mt-0.5 text-sm text-slate-500">{lang === "ja" ? "受注が「製作中」に入ると、在庫が自動的に減算されます。" : "Stock is deducted automatically when an order enters In production."}</p>
                </div>
                <button type="button" onClick={() => onNavigate("inventory")} className="rounded border border-slate-300 bg-white px-3 py-2 text-sm font-700 text-slate-700 hover:bg-slate-100">{lang === "ja" ? "在庫管理を開く" : "Open inventory"}</button>
              </div>

              {materialError && <div className="border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{materialError}</div>}

              <div className="grid gap-3 border-b border-slate-200 p-4 md:grid-cols-[1fr_150px_auto]">
                <label className="block text-sm font-600 text-slate-600">
                  {lang === "ja" ? "在庫材料" : "Inventory material"}
                  <select value={materialItemId} disabled={isNew || materialBusy} onChange={event => setMaterialItemId(event.target.value)} className="mt-1 w-full rounded border border-slate-300 bg-white px-3 py-2.5 text-base disabled:bg-slate-100">
                    <option value="">{lang === "ja" ? "材料 / 部品を選択" : "Select material / component"}</option>
                    {availableMaterialItems.map(item => (
                      <option key={item.id} value={item.id}>{item.itemCode} · {item.itemName} · {lang === "ja" ? "在庫" : "stock"} {item.availableQty.toLocaleString()} {displayUnit(item.unit, lang)}</option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm font-600 text-slate-600">
                  {lang === "ja" ? "製品あたりの数量" : "Qty per product"}
                  <input type="number" min="0.001" step="0.001" value={materialQty} disabled={isNew || materialBusy} onChange={event => setMaterialQty(Math.max(0, Number(event.target.value)))} className="mt-1 w-full rounded border border-slate-300 px-3 py-2.5 text-base disabled:bg-slate-100" />
                </label>
                <button type="button" disabled={isNew || materialBusy || !materialItemId || materialQty <= 0} onClick={() => void addMaterial()} className="self-end rounded bg-[#1a3458] px-5 py-2.5 font-700 text-white disabled:cursor-not-allowed disabled:opacity-40">{materialBusy ? (lang === "ja" ? "保存中…" : "Saving…") : (lang === "ja" ? "材料を追加" : "Add material")}</button>
              </div>

              {isNew ? (
                <p className="p-4 text-sm text-amber-700">{lang === "ja" ? "先に製品を保存すると、必要材料を設定できます。" : "Save this product first, then its material requirements can be configured."}</p>
              ) : productMaterials.length === 0 ? (
                <p className="p-4 text-sm text-amber-700">{lang === "ja" ? "材料が登録されていません。BOMを追加するまで、この製品は製作工程に進めません。" : "No materials configured. This product cannot enter production until its BOM is added."}</p>
              ) : (
                <>
                  <div className="hidden border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-600 text-slate-500 md:grid md:grid-cols-[minmax(0,1fr)_7rem_8rem_8.5rem_7.5rem]">
                    <span>{lang === "ja" ? "材料 / 部品" : "Material"}</span>
                    <span className="border-l border-slate-200 pl-4">{lang === "ja" ? "製品あたり" : "Per unit"}</span>
                    <span className="border-l border-slate-200 pl-4">{lang === "ja" ? "在庫数" : "Available"}</span>
                    <span className="border-l border-slate-200 pl-4">{lang === "ja" ? "状態" : "Status"}</span>
                    <span className="border-l border-slate-200 pl-4 text-right">{lang === "ja" ? "操作" : "Action"}</span>
                  </div>
                  <div className="divide-y divide-slate-100">
                    {productMaterials.map(row => {
                      const item = inventoryById(row.inventoryItemId);
                      const empty = (item?.availableQty ?? 0) <= 0;
                      const low = !empty && Boolean(item?.needsReorder);
                      const cells = `md:border-l md:border-slate-200 md:px-4 md:py-2`;
                      return (
                        <div key={row.id} className={`grid min-h-[4.5rem] grid-cols-2 gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_7rem_8rem_8.5rem_7.5rem] md:items-center md:gap-0 ${empty ? "bg-red-50" : low ? "bg-amber-50" : ""}`}>
                          <div className="col-span-2 min-w-0 md:col-span-1">
                            <p className="font-700 text-slate-800">{item?.itemName ?? (lang === "ja" ? "不明な材料" : "Unknown material")}</p>
                            <p className="font-mono text-xs text-slate-500">{item?.itemCode ?? row.bomNo} · {row.bomNo}</p>
                          </div>
                          <div className={`${cells} md:py-1`}>
                            <p className="text-xs font-600 text-slate-400 md:hidden">{lang === "ja" ? "製品あたり" : "Per unit"}</p>
                            <p className="font-mono font-700">{row.quantityPerUnit.toLocaleString()} {item?.unit ?? ""}</p>
                          </div>
                          <div className={`${cells} md:py-1`}>
                            <p className="text-xs font-600 text-slate-400 md:hidden">{lang === "ja" ? "在庫数" : "Available"}</p>
                            <p className={`font-mono font-700 ${empty ? "text-red-700" : low ? "text-amber-700" : "text-emerald-700"}`}>{item?.availableQty.toLocaleString() ?? "0"} {item?.unit ?? ""}</p>
                          </div>
                          <div className={`${cells} md:py-1`}>
                            <span className={`rounded-full px-2.5 py-1 text-center text-xs font-700 ${empty ? "bg-red-200 text-red-800" : low ? "bg-amber-200 text-amber-800" : "bg-emerald-100 text-emerald-700"}`}>{empty ? (lang === "ja" ? "在庫切れ" : "Out of stock") : low ? (lang === "ja" ? "在庫わずか" : "Low stock") : (lang === "ja" ? "在庫あり" : "Ready")}</span>
                          </div>
                          <div className={`${cells} flex items-center md:justify-end md:py-1`}>
                            <button type="button" disabled={materialBusy} onClick={() => void removeMaterial(row)} className="rounded border border-red-200 px-3 py-2 text-sm font-700 text-red-600 hover:bg-red-50 disabled:opacity-40">{lang === "ja" ? "削除" : "Remove"}</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </section>

            <div>
              <p className="text-sm font-600 text-slate-500 mb-2">{t("manufacturingTasks", lang)}</p>
              <datalist id="manufacturing-operation-catalog">{operationCatalog.map(operation => <option key={operation.id} value={lang === "ja" && operation.operationNameJa ? operation.operationNameJa : operation.operationName}>{operation.defaultMinutes == null ? "" : `${operation.defaultMinutes} min/unit`}</option>)}</datalist>
              <div className="task-scroll border border-slate-200 rounded-sm max-h-[420px] overflow-y-scroll overscroll-contain">
                {!isWide && (
                <div className="divide-y divide-slate-100">
                  {form.tasks.map((task, i) => (
                    <div key={i} className={`row-culled ${focusedRow === i ? "space-y-3 bg-slate-50 p-3" : "space-y-3 p-3"}`}>
                      <p className="text-xs font-700 text-slate-400">{t("taskNoHeader", lang)} {i + 1}</p>
                      <label className="block"><span className="mb-1 block text-xs font-600 text-slate-500">{t("taskContent", lang)}</span><input list="manufacturing-operation-catalog" value={task.content} maxLength={100} onFocus={() => setFocusedRow(i)} onChange={e => setTaskContent(i, e.target.value)} className={`w-full rounded-sm border px-3 py-2 text-base focus:border-[#1a3458] focus:outline-none ${errors[`task_content_${i}`] ? "border-red-400" : "border-slate-200"}`} />{errors[`task_content_${i}`] && <p className="mt-1 text-xs text-red-600">{errors[`task_content_${i}`]}</p>}</label>
                      <label className="block"><span className="mb-1 block text-xs font-600 text-slate-500">{t("taskTime", lang)}</span><input type="number" step="0.1" min="0" max="999.9" value={task.time} onFocus={() => setFocusedRow(i)} onChange={e => { const raw = e.target.value.replace(/^0+(?=[1-9])/, ""); const parsed = raw === "" ? ("" as const) : parseFloat(raw); const tasks: ProductTask[] = form.tasks.map((x, j) => j === i ? { ...x, time: isNaN(parsed as number) ? 0 : parsed } : x); setForm(prev => ({ ...prev, tasks })); setErrors(prev => ({ ...prev, [`task_time_${i}`]: "" })); setDirty(true); }} className={`w-full rounded-sm border px-3 py-2 text-right font-mono text-base focus:border-[#1a3458] focus:outline-none ${errors[`task_time_${i}`] ? "border-red-400" : "border-slate-200"}`} />{errors[`task_time_${i}`] && <p className="mt-1 text-xs text-red-600">{errors[`task_time_${i}`]}</p>}</label>
                    </div>
                  ))}
                </div>
                )}
                {isWide && (
                <table className="w-full border-collapse text-base">
                  <thead className="bg-[#f5f6f8] sticky top-0 z-10">
                    <tr className="border-b border-slate-200">
                      <th className="text-center px-3 py-2 text-sm font-600 text-slate-400 w-14">{t("taskNoHeader", lang)}</th>
                      <th className="text-left px-3 py-2 text-sm font-600 text-slate-500">{t("taskContent", lang)}</th>
                      <th className="text-right px-3 py-2 text-sm font-600 text-slate-500 w-36">{t("taskTime", lang)}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {form.tasks.map((t, i) => (
                      <tr key={i} className={`border-b border-slate-100 last:border-0 transition-colors ${focusedRow === i ? "bg-slate-50" : ""}`}>
                        <td className="px-3 py-1.5 text-center text-sm text-slate-300 font-mono">{i + 1}</td>
                        <td className="px-3 py-1.5">
                          <input list="manufacturing-operation-catalog" value={t.content} maxLength={100}
                            onFocus={() => setFocusedRow(i)}
                            onChange={e => {
                              setTaskContent(i, e.target.value);
                            }}
                            className={`w-full px-2 py-1 text-base border rounded-sm focus:outline-none focus:border-[#1a3458] transition-colors ${errors[`task_content_${i}`] ? "border-red-400" : "border-slate-200"}`} />
                          {errors[`task_content_${i}`] && <p className="text-xs text-red-600 mt-1">{errors[`task_content_${i}`]}</p>}
                        </td>
                        <td className="px-3 py-1.5">
                          <input type="number" step="0.1" min="0" max="999.9" value={t.time}
                            onFocus={() => setFocusedRow(i)}
                            onChange={e => {
                              // Strip leading zeros before decimal (01.5 -> 1.5) but keep 0.5 valid
                              const raw = e.target.value.replace(/^0+(?=[1-9])/, "");
                              const parsed = raw === "" ? ("" as const) : parseFloat(raw);
                              const tasks: ProductTask[] = form.tasks.map((x, j) => j === i ? { ...x, time: isNaN(parsed as number) ? 0 : parsed } : x);
                              setForm(prev => ({ ...prev, tasks }));
                              setErrors(prev => ({ ...prev, [`task_time_${i}`]: "" }));
                              setDirty(true);
                            }}
                            className={`w-full px-2 py-1 text-base border rounded-sm text-right font-mono focus:outline-none focus:border-[#1a3458] transition-colors ${errors[`task_time_${i}`] ? "border-red-400" : "border-slate-200"}`} />
                          {errors[`task_time_${i}`] && <p className="text-xs text-red-600 mt-1">{errors[`task_time_${i}`]}</p>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                )}
              </div>
            </div>
          </div>
          </fieldset>
        </main>
      </PageContainer>

      <footer className="grid shrink-0 grid-cols-2 gap-2 bg-[#1a3458] px-3 py-3 min-[390px]:grid-cols-3 sm:flex sm:items-center sm:gap-3 sm:px-5">
        <Btn variant="ghost" size="lg" onClick={handleNew} disabled={loadingProduct || savingProduct || readingDrawing}><Icon name="plus" size={15} />{t("newButton", lang)}</Btn>
        <div className="hidden flex-1 sm:block" />
        <Btn variant="action" size="lg" onClick={handleSave} disabled={!dirty || loadingProduct || savingProduct || readingDrawing || Object.values(errors).some(v => v)}>
          <Icon name="save" size={15} />{savingProduct ? (lang === "ja" ? "保存中…" : "Saving…") : isScanRouted ? t("saveAndContinue", lang) : t("saveButton", lang)}
        </Btn>
        <Btn variant="danger" size="lg" className="col-span-2 justify-center min-[390px]:col-span-1" disabled={isNew || !canDelete || loadingProduct || savingProduct || readingDrawing} title={canDelete ? undefined : deleteHint(lang)} onClick={() => void handleDelete()}>
          <Icon name="trash" size={15} />{t("deleteButton", lang)}
        </Btn>
      </footer>
    </AppShell>
  );
}

// ---- Page 6: Delivery slip ----

function DeliverySlipPage({ mode, orders, clients, products, orderIds, lang, setLang, onNavigate }: {
  mode: DeliverySlipMode; orders: OrderRecord[]; clients: Client[]; products: Product[]; orderIds: string[]; lang: Lang; setLang: (l: Lang) => void; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void;
}) {
  const printDialog = useDialog();
  const printAction = useBillingAction(() => { void printDialog.alert(lang === "ja" ? "印刷を開始できませんでした。再試行してください。" : "Could not start printing. Please retry."); });
  const [inCharge, setInCharge] = useState("");
  const [conditions, setConditions] = useState("");
  const [paymentTerms, setPaymentTerms] = useState("");
  const [actualDeliveryDate, setActualDeliveryDate] = useState(todayJST());
  const [deliveryNumber, setDeliveryNumber] = useState("");

  // Same defect as the invoice: orders.slice(3, 4) / slice(3, 5) shipped a
  // fixed pair of rows regardless of what was actually ticked, so the slip
  // could describe goods nobody ordered. A single slip is one order; a multiple
  // slip is whatever the operator selected.
  const selected = useMemo(
    () => (orderIds.length > 0 ? orderIds.map(id => orders.find(o => o.id === id)).filter((o): o is OrderRecord => !!o) : []),
    [orderIds, orders],
  );
  const items = useMemo(
    () => (mode === "single" ? selected.slice(0, 1) : selected),
    [mode, selected],
  );
  const firstClient = clients.find(client => client.name === items[0]?.client);
  const productByKey = useMemo(() => new Map(products.map(product => [`${product.clientName}|${product.productName}`, product])), [products]);
  const deliveryNo = deliveryNumber || `${mode === "single" ? "納品" : "出荷バッチ"}-${todayJST().replace(/-/g, "")}-${items[0]?.orderNumber || "未採番"}`;
  const totalQuantity = items.reduce((sum, order) => sum + order.quantity, 0);
  const clientSummary = Array.from(new Set(items.map(order => order.client))).join("、") || "-";
  const productSummary = Array.from(new Set(items.map(order => order.productName))).join("、") || "-";
  const total = items.reduce((s, o) => s + o.orderAmount, 0);
  const tax = Math.round(total * TAX_RATE);
  // The delivery date is the day the document is printed, in office time, so
  // it follows the JST calendar day rather than the viewer's timezone.
  const ph = {
    inCharge: lang === "ja" ? "氏名" : "Name",
    conditions: lang === "ja" ? "条件" : "Conditions",
    terms: lang === "ja" ? "条件" : "Terms",
  };

  return (
    <AppShell onNavigate={onNavigate} title={t("deliverySlipTitle", lang)} activePage="delivery-slip" noPrint showBack backTarget="search-billing" backLabel={t("searchBilling", lang)} lang={lang} setLang={setLang}>
      <div className="print:hidden flex items-center justify-between px-4 py-2.5 bg-[#f5f6f8] border-b border-slate-200 shrink-0">
        <Btn variant="outline" size="sm" onClick={() => onNavigate("search-billing")}><Icon name="chevron-left" size={14} />{t("returnButton", lang)}</Btn>
        <div className="flex-1" />
        <Btn variant="primary" size="sm" onClick={() => void printAction.run(() => printBillingDocument(lang, message => printDialog.alert(message)))} disabled={items.length === 0 || printAction.busy}><Icon name="printer" size={15} />{t("printButton", lang)}</Btn>
      </div>
      <div className="route-content billing-print-viewport flex-1 overflow-y-auto flex justify-center bg-slate-300 p-2 sm:p-8">
        <div className="billing-document w-full max-w-2xl overflow-x-auto bg-white p-4 shadow-md sm:p-10">
          <h2 className="text-3xl font-700 text-slate-800 pb-2 border-b-2 border-slate-800 inline-block mb-2">{t("deliverySlipTitle", lang)}</h2>
          <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FieldBox label={lang === "ja" ? (mode === "single" ? "納品書番号" : "出荷バッチ番号") : (mode === "single" ? "Delivery Slip No." : "Shipment Batch No.")}><TextInput value={deliveryNo} onChange={setDeliveryNumber} /></FieldBox>
            <FieldBox label={lang === "ja" ? "実際の納品日" : "Actual delivery date"}><TextInput type="date" value={actualDeliveryDate} onChange={setActualDeliveryDate} /></FieldBox>
          </div>
          {mode === "single" ? (
            <div className="mb-6 grid grid-cols-1 gap-3 rounded-sm border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2">
              <div><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "取引先" : "Client"}</p><p className="font-700">{firstClient?.name || items[0]?.client || "-"}</p></div>
              <div><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "電話番号" : "Phone"}</p><p className="font-mono">{firstClient?.phone || "-"}</p></div>
              <div className="sm:col-span-2"><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "住所" : "Address"}</p><p>{firstClient?.address || "-"}</p></div>
            </div>
          ) : (
            <div className="mb-6 grid grid-cols-2 gap-3 rounded-sm border border-slate-200 bg-slate-50 p-3 text-sm sm:grid-cols-4">
              <div><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "取引先" : "Clients"}</p><p className="font-700">{clientSummary}</p></div>
              <div><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "製品概要" : "Products"}</p><p className="font-700">{productSummary}</p></div>
              <div><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "合計数量" : "Total quantity"}</p><p className="font-mono font-700">{totalQuantity}</p></div>
              <div><p className="text-xs font-600 text-slate-500">{lang === "ja" ? "納品先" : "Destinations"}</p><p>{Array.from(new Set(items.map(order => clients.find(client => client.name === order.client)?.address || "-"))).join(" / ")}</p></div>
            </div>
          )}
          {items.length === 0 ? (
            <div className="mb-6 rounded-sm border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              {lang === "ja"
                ? "出荷伝票を作成する受注が選択されていません。請求検索で対象を選んでから印刷してください。"
                : "No orders are selected. Tick the orders in the billing search, then print."}
            </div>
          ) : null}
          <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <FieldBox label={t("inCharge", lang)}><TextInput value={inCharge} placeholder={ph.inCharge} onChange={setInCharge} /></FieldBox>
            <FieldBox label={t("deliveryConditions", lang)}><TextInput value={conditions} placeholder={ph.conditions} onChange={setConditions} /></FieldBox>
            <FieldBox label={t("paymentTerms", lang)}><TextInput value={paymentTerms} placeholder={ph.terms} onChange={setPaymentTerms} /></FieldBox>
          </div>
          <table className="mb-6 w-full min-w-[560px] border-collapse text-base">
            <thead>
              <tr className="border-b-2 border-slate-200">
                <th className="px-3 py-2 text-sm font-600 text-slate-500 text-left">{t("orderNoLabel", lang)}</th>
                <th className="px-3 py-2 text-sm font-600 text-slate-500 text-left">{t("productNameLabel", lang)}</th>
                <th className="px-3 py-2 text-sm font-600 text-slate-500 text-left">{t("productNumberLabel", lang)}</th>
                <th className="px-3 py-2 text-sm font-600 text-slate-500 text-left">{t("deliveryLabel", lang)}</th>
                <th className="px-3 py-2 text-sm font-600 text-slate-500 text-right">{t("qtyLabel", lang)}</th>
                <th className="px-3 py-2 text-sm font-600 text-slate-500 text-left">{lang === "ja" ? "備考" : "Notes"}</th>
              </tr>
            </thead>
            <tbody>
              {items.map(o => (
                <tr key={o.id} className="border-b border-slate-100">
                  <td className="px-3 py-2.5 font-mono text-sm text-slate-600">{o.orderNumber}</td>
                  <td className="px-3 py-2.5 text-slate-800">{o.productName}</td>
                  <td className="px-3 py-2.5 font-mono text-sm text-slate-600">{productByKey.get(`${o.client}|${o.productName}`)?.productNumber || "-"}</td>
                  <td className="px-3 py-2.5 font-mono text-sm text-slate-600">{o.deliveryDate}</td>
                  <td className="px-3 py-2.5 text-right text-slate-700">{o.quantity}</td>
                  <td className="px-3 py-2.5 text-slate-600">{o.orderContact || o.contactContents || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-col items-end gap-1 text-base">
            <div className="flex gap-8"><span className="text-slate-500">{t("totalAmount", lang)}</span><span className="font-mono font-600 w-28 text-right">¥{total.toLocaleString()}</span></div>
            <div className="flex gap-8"><span className="text-slate-500">{t("taxRate", lang)}</span><span className="w-28 text-right">10%</span></div>
            <div className="flex gap-8"><span className="text-slate-500">{t("consumptionTax", lang)}</span><span className="font-mono w-28 text-right">¥{tax.toLocaleString()}</span></div>
            <div className="flex gap-8 border-t border-slate-200 pt-2 mt-1">
              <span className="font-700">{t("taxIncludedAmount", lang)}</span>
              <span className="font-mono font-700 text-[#1a3458] w-28 text-right">¥{(total + tax).toLocaleString()}</span>
            </div>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

// ---- Page 7: Schedule & capacity ----

// Stable empty result, so a day with no orders keeps its identity across renders.
const NO_ORDERS: OrderRecord[] = [];

function SchedulePage({ orders: _orders, setOrders, products, onNavigate, lang, setLang }: {
  orders: OrderRecord[]; setOrders: React.Dispatch<React.SetStateAction<OrderRecord[]>>;
  products: Product[]; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void; lang: Lang; setLang: (l: Lang) => void;
}) {
  const { profile } = useAuth();
  const dialog = useDialog();
  const [currentDate, setCurrentDate] = useState(() => dateFromISO(todayJST()));
  const [headcount, setHeadcount] = useState(3);
  const [selectedId, setSelectedId] = useDurableState<string | null>("schedule-selection", null);
  const [viewMode, setViewMode] = useState<"1W" | "2W" | "3W" | "6W">("6W");
  const [statusFilter, setStatusFilter] = useState<Record<string, boolean>>(
    Object.fromEntries(Object.keys(SCHEDULE_STATUS_COLORS).map(k => [k, true]))
  );
  const [panelForm, setPanelForm] = useDurableState<OrderRecord | null>("schedule-form", null);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useDurableState("schedule-dirty", false);
  const [calendarOrders, setCalendarOrders] = useState<OrderRecord[]>([]);
const [calendarLoading, setCalendarLoading] = useState(true);
  const filterPanel = useResizablePanel({ initial: 192, min: 150, max: 360, storageKey: "kiyometa.schedule.filter" });
  const detailPanel = useResizablePanel({ initial: 320, min: 220, max: 560, storageKey: "kiyometa.schedule.detail", edge: "left" });

  const productByKey = useMemo(() => {
    const m = new Map<string, Product>();
    products.forEach(p => m.set(`${p.clientName}|${p.productName}`, p));
    return m;
  }, [products]);

  useEffect(() => {
    const controller = new AbortController();
    const range = getScheduleCalendarRange(currentDate, viewMode);
    const statuses = Object.entries(statusFilter).filter(([, enabled]) => enabled).map(([status]) => status);
    setCalendarLoading(true);
    void fetchOrdersForRange({ fromDate: range.fromDate, toDate: range.toDate, statuses, signal: controller.signal })
      .then(rows => { setCalendarOrders(rows); setCalendarLoading(false); })
      .catch(error => { if (!controller.signal.aborted) { reportConnectivityError(error); setCalendarLoading(false); } });
    return () => controller.abort();
  }, [currentDate, viewMode, statusFilter]);

  // Each of the 42 day cells used to run orders.filter(...) for itself, so a
  // single render scanned the order table 42 times. One grouped pass instead;
  // insertion order keeps each cell's orders in their original sequence.
  const ordersByDay = useMemo(() => {
    const m = new Map<string, OrderRecord[]>();
    for (const o of calendarOrders) {
      if (!statusFilter[o.progress]) continue;
      const list = m.get(o.deliveryDate);
      if (list) list.push(o); else m.set(o.deliveryDate, [o]);
    }
    return m;
  }, [calendarOrders, statusFilter]);

  const clearSelection = () => { setSelectedId(null); setPanelForm(null); setSaved(false); setDirty(false); };

  const selectBlock = (o: OrderRecord) => { setSelectedId(o.id); setPanelForm({ ...o }); setSaved(false); setDirty(false); };

  const toggleStatus = (status: string) => {
    setStatusFilter(prev => ({ ...prev, [status]: !prev[status] }));
    clearSelection();
  };

  const changeCalendarRange = (delta: number) => {
    setCurrentDate(previous => {
      if (viewMode === "6W") return new Date(previous.getFullYear(), previous.getMonth() + delta, 1);
      const step = Number.parseInt(viewMode, 10) * 7;
      const next = new Date(previous);
      next.setDate(next.getDate() + delta * step);
      return next;
    });
    clearSelection();
  };

  const year = currentDate.getFullYear();
  const month = currentDate.getMonth();
  const visibleDays = getScheduleCalendarDays(currentDate, viewMode);
  const gridRows = visibleDays.length / 7;
  const weekdayLabels = lang === "ja" ? ["日", "月", "火", "水", "木", "金", "土"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const monthLabel = lang === "ja"
    ? `${year}年${String(month + 1).padStart(2, "0")}月`
    : currentDate.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const calendarRange = getScheduleCalendarRange(currentDate, viewMode);
  const calendarTitle = viewMode === "6W"
    ? monthLabel
    : [calendarRange.fromDate, calendarRange.toDate]
      .map(value => dateFromISO(value).toLocaleDateString(lang === "ja" ? "ja-JP" : "en-US", {
        year: "numeric", month: "short", day: "numeric",
      }))
      .join(" – ");
  const form = panelForm;
  const remainingMins = form ? (form.requiredManhours - form.workedManhours) : 0;
  const marginDays = form?.deliveryDate
    ? Math.round((new Date(form.deliveryDate + "T00:00:00").getTime() - Date.now()) / 86400000)
    : null;
  const prodInfo = form ? productByKey.get(`${form.client}|${form.productName}`) ?? null : null;

  const spf = (k: keyof OrderRecord) => (e: string) => { setPanelForm(prev => prev ? { ...prev, [k]: e } : prev); setDirty(true); };
  const npf = (k: "requiredManhours" | "workedManhours") => (e: string) => {
    const clean = e.replace(/^0+(?=\d)/, "");
    const val = clean === "" ? 0 : parseInt(clean, 10);
    setPanelForm(prev => prev ? { ...prev, [k]: val } : prev);
    setDirty(true);
  };

  const handleSave = async () => {
    if (!form || !dirty) return;
    try {
      const persisted = await saveOrderDurably(form, profile.id);
      setOrders(prev => prev.map(o => o.id === persisted.id ? persisted : o));
      setPanelForm(current => current?.id === persisted.id ? { ...current, version: persisted.version } : current);
      setDirty(false);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      if (err instanceof QueuedOrderError) { setDirty(false); return; }
      void dialog.alert(saveErrorMessage(err, lang));
    }
  };

  return (
    <AppShell onNavigate={onNavigate} title={t("scheduleTitle", lang)} activePage="schedule" showBack backTarget="home" backLabel={t("backButton", lang)} lang={lang} setLang={setLang}>
      <div className="route-content responsive-workspace schedule-workspace flex flex-1 overflow-hidden min-h-0 bg-[#f5f6f8]">
        <aside ref={filterPanel.panelRef} className="responsive-panel responsive-panel-filter w-48 flex flex-col bg-[#1a3458] border-r border-slate-200 shrink-0 p-2 gap-2 overflow-y-auto min-h-0">
          <p className="mt-1 px-2 text-xs font-700 text-white/60 shrink-0">{t("scheduleFilter", lang)}</p>
          <div className="flex flex-col gap-1.5">
            {Object.entries(SCHEDULE_STATUS_COLORS).map(([status, colorClass]) => {
              const active = statusFilter[status];
              return (
                <button key={status} type="button" onClick={() => toggleStatus(status)}
                  className={`px-2 py-2 text-xs font-600 text-center rounded-sm transition-opacity border cursor-pointer ${colorClass} ${active ? "opacity-100" : "opacity-40"}`}>
                  {lang === "ja" ? PROGRESS_JA[status] ?? status : status}
                </button>
              );
            })}
          </div>
        </aside>

        <ResizeHandle label={t("resizeFilter", lang)} {...filterPanel.handleProps} />

        <main className="page-enter responsive-calendar flex-1 flex flex-col min-h-0 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-[#f0f4f8] px-2 py-2 shrink-0 sm:flex-nowrap sm:px-4">
            <div className="flex items-center gap-1 sm:gap-4">
              <div className="flex items-center gap-2 bg-slate-800 text-white px-3 py-1 rounded-sm text-sm">
                <span className="font-600 whitespace-nowrap">{t("remainingHeads", lang)}</span>
                <input type="number" min={0} value={headcount} onChange={e => setHeadcount(Number(e.target.value))}
                  className="w-12 px-1 text-black bg-white rounded-sm text-center focus:outline-none focus:ring-2 focus:ring-[#1a3458]" />
                <span className="whitespace-nowrap">{t("headsUnit", lang)}</span>
              </div>
            </div>
            <div className="flex items-center gap-4">
              <button type="button" onClick={() => changeCalendarRange(-1)} aria-label={lang === "ja" ? (viewMode === "6W" ? "前月" : "前の期間") : (viewMode === "6W" ? "Previous month" : "Previous period")}
                className="p-1 rounded-sm hover:bg-slate-200 cursor-pointer transition-colors"><Icon name="chevron-left" size={20} /></button>
              <h2 title={calendarTitle} className="min-w-32 max-w-[58vw] truncate whitespace-nowrap text-center text-base font-700 text-slate-800 sm:min-w-44 sm:max-w-none sm:text-xl">{calendarTitle}</h2>
              <button type="button" onClick={() => changeCalendarRange(1)} aria-label={lang === "ja" ? (viewMode === "6W" ? "翌月" : "次の期間") : (viewMode === "6W" ? "Next month" : "Next period")}
                className="p-1 rounded-sm hover:bg-slate-200 cursor-pointer transition-colors"><Icon name="chevron-right" size={20} /></button>
            </div>
            <div className="ml-auto flex w-full overflow-hidden rounded-sm bg-[#1a3458] text-white sm:ml-0 sm:w-auto">
              {(["1W", "2W", "3W", "6W"] as const).map(mode => (
                <button key={mode} type="button" onClick={() => setViewMode(mode)}
                  className={`flex-1 px-3 py-1 text-sm font-600 border-r border-white/20 last:border-0 cursor-pointer transition-colors sm:flex-none ${viewMode === mode ? "bg-blue-600" : "hover:bg-blue-900"}`}>
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-7 border-b-2 border-slate-200 shrink-0">
            {weekdayLabels.map((day, i) => (
              <div key={day} className={`text-center py-1.5 text-sm font-600 text-white ${i === 0 ? "bg-red-600" : i === 6 ? "bg-blue-600" : "bg-slate-700"} border-r border-white/20 last:border-0`}>
                {day}
              </div>
            ))}
          </div>

          <div className="flex-1 grid grid-cols-7 overflow-y-auto min-h-0"
            style={{ gridTemplateRows: `repeat(${gridRows}, auto)` }}>
            {visibleDays.map((calDay, i) => {
              const dayOrders = ordersByDay.get(calDay.dateStr) ?? NO_ORDERS;
              return (
                <div key={i} className={`flex flex-col gap-1 border-r border-b border-slate-200 p-1.5 ${calDay.isCurrentMonth ? "bg-white" : "bg-slate-50"} min-h-[4.5rem]`}>
                  <span className={`text-xs font-700 leading-none ${!calDay.isCurrentMonth ? "text-slate-400" : i % 7 === 0 ? "text-red-600" : i % 7 === 6 ? "text-blue-600" : "text-slate-700"}`}>
                    {calDay.day}
                  </span>
                  <div className="flex flex-col gap-1">
                    {calendarLoading && calendarOrders.length === 0 && i % 4 === 0 && <div aria-hidden="true" className="space-y-1"><div className="skeleton-block h-5 w-full" /><div className="skeleton-block h-5 w-4/5" /></div>}
                    {dayOrders.map(o => {
                      const bg = SCHEDULE_STATUS_COLORS[o.progress] || "bg-slate-200 text-slate-800 border-slate-300";
                      const isSelected = selectedId === o.id;
                      return (
                        <div key={o.id} onClick={() => selectBlock(o)}
                          className={`text-[10px] leading-tight p-1 rounded-sm border cursor-pointer truncate select-none ${bg} ${isSelected ? "ring-2 ring-slate-900" : ""}`}
                          title={`${o.productName} - ${o.client} · ${lang === "ja" ? PROGRESS_JA[o.progress] ?? o.progress : o.progress}`}>
                          <span className="font-700">{o.requiredManhours}{t("minUnit", lang)}</span> {o.productName}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </main>

        <ResizeHandle label={t("resizeDetail", lang)} {...detailPanel.handleProps} />

        <aside ref={detailPanel.panelRef} className="responsive-panel responsive-panel-detail w-80 bg-white border-l-2 border-slate-200 shrink-0 overflow-hidden flex flex-col min-h-0">
          <div className="px-4 py-3 bg-[#f5f6f8] border-b border-slate-200 shrink-0 flex items-center justify-between">
            <span className="flex items-center gap-2">
              <span className="text-base font-700 text-slate-800">{t("orderDetailsHeader", lang)}</span>
              {dirty && <span className="w-2.5 h-2.5 rounded-full bg-orange-500 animate-pulse shrink-0" role="status" />}
            </span>
            {form && (
              <button type="button" onClick={clearSelection} aria-label={lang === "ja" ? "閉じる" : "Close"} className="p-1.5 rounded-sm hover:bg-slate-200 text-slate-400 hover:text-slate-700 cursor-pointer transition-colors">
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
          {!form ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="w-14 h-14 flex items-center justify-center rounded-full bg-slate-100 text-slate-300 shrink-0">
                <Icon name="calendar" size={26} />
              </div>
              <p className="text-sm text-slate-500">{t("selectBlockHint", lang)}</p>
            </div>
          ) : (
            <>
              <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-sm">
                <div className="grid grid-cols-2 gap-3">
                  <FieldBox label={t("orderDateLabel", lang)}>
                    <TextInput type="date" value={form.orderDate} onChange={spf("orderDate")} />
                  </FieldBox>
                  <FieldBox label={t("deliveryDateLabel", lang)}>
                    <TextInput type="date" value={form.deliveryDate} onChange={spf("deliveryDate")} />
                  </FieldBox>
                </div>
                <FieldBox label={t("client", lang)}>
                  <TextInput value={form.client} readOnly />
                </FieldBox>
                <div className="grid grid-cols-2 gap-3">
                  <FieldBox label={t("orderNumber", lang)}>
                    <TextInput value={form.orderNumber} onChange={spf("orderNumber")} maxLength={50} />
                  </FieldBox>
                  <FieldBox label={t("productNumberLabel", lang)}>
                    <TextInput value={prodInfo?.productNumber ?? "-"} readOnly className="font-mono" />
                  </FieldBox>
                </div>
                <FieldBox label={t("productNameLabel", lang)}>
                  <TextInput value={form.productName} readOnly />
                </FieldBox>
                <div className="flex items-center justify-between border-y border-slate-200 py-2">
                  <span className="text-sm font-700 text-slate-600">{t("statusSection", lang)}</span>
                  <StatusBadge status={form.progress} lang={lang} />
                </div>

                <div className="p-3 bg-blue-50 border border-blue-200 rounded-sm space-y-2">
                  <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-end">
                    <div>
                      <span className="block text-[10px] font-600 text-slate-500 mb-0.5">{t("requiredManhours", lang)} ({t("minUnit", lang)})</span>
                      <input type="number" value={form.requiredManhours === 0 ? "" : form.requiredManhours} onChange={e => npf("requiredManhours")(e.target.value)}
                        className="w-full px-1 py-1.5 text-sm text-right font-mono bg-white border border-slate-300 rounded-sm focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:ring-[#1a3458]/20" />
                    </div>
                    <span className="text-2xl font-900 text-[#1a3458] select-none leading-none pb-1">-</span>
                    <div>
                      <span className="block text-[10px] font-600 text-slate-500 mb-0.5">{t("workedManhours", lang)} ({t("minUnit", lang)})</span>
                      <input type="number" value={form.workedManhours === 0 ? "" : form.workedManhours} onChange={e => npf("workedManhours")(e.target.value)}
                        className="w-full px-1 py-1.5 text-sm text-right font-mono bg-white border border-slate-300 rounded-sm focus:outline-none focus:border-[#1a3458] focus:ring-2 focus:ring-[#1a3458]/20" />
                    </div>
                  </div>
                  <div className="flex items-center justify-between pt-2 border-t border-blue-200">
                    <span className="text-xs font-700 text-slate-700">{t("remainingManhours", lang)}</span>
                    <span className="font-mono font-700 text-lg leading-none text-[#1a3458]">{remainingMins} <span className="text-sm font-600">{t("minUnit", lang)}</span></span>
                  </div>
                </div>

                <FieldBox label={t("deliveryMargin", lang)}>
                  <TextInput value={marginDays === null ? "-" : `${marginDays} ${t("dayUnit", lang)}`} readOnly />
                </FieldBox>
              </div>
              <div className="px-4 py-3 border-t border-slate-200 shrink-0 flex items-center gap-2">
                {saved && (
                  <span className="flex items-center gap-1 text-sm font-600 text-emerald-700">
                    <Icon name="check" size={14} />{t("saved", lang)}
                  </span>
                )}
                <div className="flex-1" />
                <Btn variant="primary" size="md" className="w-40 justify-center" onClick={handleSave} disabled={!dirty}>
                  <Icon name="save" size={15} />{t("saveButton", lang)}
                </Btn>
              </div>
            </>
          )}
        </aside>
      </div>
    </AppShell>
  );
}

// ---- Page 8: Task checklist ----

function ChecklistPage({ orderId, orders, setOrders, products, onNavigate, lang }: {
  orderId: string | null; orders: OrderRecord[]; setOrders: React.Dispatch<React.SetStateAction<OrderRecord[]>>;
  products: Product[]; onNavigate: (p: Page, mode?: DeliverySlipMode, orderId?: string) => void; lang: Lang;
}) {
  const { profile } = useAuth();
  const dialog = useDialog();
  const printAction = useBillingAction(() => { void dialog.alert(lang === "ja" ? "印刷を開始できませんでした。再試行してください。" : "Could not start printing. Please retry."); });
  const serverOrder = orders.find(o => o.id === orderId);
  const [draft, setDraft] = useDurableState<OrderRecord | null>(`checklist-form-${orderId}`, () => serverOrder ?? null);
  const order = draft ?? serverOrder;
  const product = products.find(p => p.clientName === order?.client && p.productName === order?.productName);

  if (!order) {
    return (
      <div className="flex flex-col items-center justify-center h-full bg-[#f5f6f8]">
        <p className="mb-4 text-slate-500">{t("orderNotFound", lang)}</p>
        <Btn variant="primary" onClick={() => onNavigate("order-entry")}>{t("returnButton", lang)}</Btn>
      </div>
    );
  }

  const tasks = product?.tasks.filter(task => task.content.trim()) || [];
  const completed = order.completedTasks || [];

  const toggleTask = async (index: number) => {
    const newCompleted = [...completed];
    newCompleted[index] = !newCompleted[index];
    const updated = { ...order, completedTasks: newCompleted };
    setDraft(updated);
    try {
      const persisted = await saveOrderDurably(updated, profile.id, "progress");
      setOrders(prev => prev.map(o => o.id === order.id ? persisted : o));
      setDraft(current => current?.id === persisted.id ? { ...current, version: persisted.version } : current);
    } catch (err) {
      if (!(err instanceof QueuedOrderError)) void dialog.alert(saveErrorMessage(err, lang));
    }
  };

  const handleSaveAndReturn = async () => {
    try {
      if (JSON.stringify(order.completedTasks) !== JSON.stringify(serverOrder?.completedTasks)) {
        const persisted = await saveOrderDurably(order, profile.id, "progress");
        setOrders(previous => previous.map(row => row.id === persisted.id ? persisted : row));
      }
      onNavigate("order-entry");
    } catch (error) {
      if (error instanceof QueuedOrderError) onNavigate("order-entry");
      else void dialog.alert(saveErrorMessage(error, lang));
    }
  };

  const productNumber = product?.productNumber || "-";

  return (
    <div className="print-document-shell flex flex-col h-full bg-white overflow-hidden" style={{ fontFamily: "'Work Sans', system-ui, sans-serif" }}>
      <header className="print:hidden flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[#1a3458] shrink-0 sm:px-4">
        <div className="flex flex-wrap gap-2">
          <button onClick={() => onNavigate("order-entry")} className="px-4 py-1.5 bg-[#e0f0ff] text-slate-800 text-sm font-600 border border-slate-300 rounded-sm hover:bg-white cursor-pointer">{t("returnButton", lang)}</button>
          <button onClick={handleSaveAndReturn} className="px-4 py-1.5 bg-[#e0f0ff] text-slate-800 text-sm font-600 border border-slate-300 rounded-sm hover:bg-white cursor-pointer">{t("saveAndReturn", lang)}</button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded bg-emerald-100 px-3 py-1.5 text-xs font-700 text-emerald-700">{JSON.stringify(order.completedTasks) === JSON.stringify(serverOrder?.completedTasks) ? (lang === "ja" ? "同期済み" : "Synced") : (lang === "ja" ? "端末に保存済み · 未同期" : "Saved on device · not synced")}</span>
          <button disabled={printAction.busy} onClick={() => void printAction.run(() => printBillingDocument(lang, message => dialog.alert(message)))} className="px-4 py-1.5 bg-[#e0f0ff] text-slate-800 text-sm font-600 border border-slate-300 rounded-sm hover:bg-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">{t("printButton", lang)}</button>
        </div>
      </header>

      <div className="route-content checklist-print-content flex-1 overflow-y-auto p-3 pt-4 sm:p-4 sm:pt-5">
        <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="border border-slate-400 rounded-sm flex flex-col h-full">
            <div className="flex border-b border-slate-400">
              <div className="w-24 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("client", lang)}</div>
              <div className="px-2 py-1 text-sm">{order.client}</div>
            </div>
            <div className="flex flex-1">
              <div className="w-24 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("productName", lang)}</div>
              <div className="px-2 py-1 text-sm">{order.productName}</div>
            </div>
          </div>
          <div className="border border-slate-400 rounded-sm flex flex-col h-full">
            <div className="flex border-b border-slate-400">
              <div className="w-24 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("orderDateLabel", lang)}</div>
              <div className="px-2 py-1 text-sm">{order.orderDate.replace(/-/g, "/")}</div>
            </div>
            <div className="flex border-b border-slate-400">
              <div className="w-24 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("orderNumber", lang)}</div>
              <div className="px-2 py-1 text-sm">{order.orderNumber}</div>
            </div>
            <div className="flex flex-1">
              <div className="w-24 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("productNumber", lang)}</div>
              <div className="px-2 py-1 text-sm">{productNumber}</div>
            </div>
          </div>
          <div className="border border-slate-400 rounded-sm flex flex-col h-full">
            <div className="flex border-b border-slate-400">
              <div className="w-20 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("deliveryDateLabel", lang)}</div>
              <div className="px-2 py-1 text-sm flex-1 text-center">{order.deliveryDate.replace(/-/g, "/")}</div>
            </div>
            <div className="flex flex-1">
              <div className="w-20 bg-slate-100 px-2 py-1 text-sm font-600 border-r border-slate-400 flex items-center">{t("quantity", lang)}</div>
              <div className="px-2 py-1 text-sm flex-1 text-center">{order.quantity}</div>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
          {tasks.map((task, i) => (
            <label key={i} className="flex items-start gap-3 py-1 cursor-pointer hover:bg-slate-50">
              <span className="w-16 text-sm text-slate-700 shrink-0">{t("taskLabelPrefix", lang)}{i + 1}</span>
              <input type="checkbox" checked={!!completed[i]} onChange={() => toggleTask(i)} className="w-5 h-5 accent-[#1a3458] cursor-pointer shrink-0 border-slate-400 mt-0.5" />
              <span className="text-sm text-slate-800">{task.content}</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---- Root ----

function sameRows<T extends object>(previous: T[], next: T[]): boolean {
  return previous.length === next.length && previous.every((row, index) => {
    const fresh = next[index];
    return Object.keys(row).every(key => {
      const oldValue = row[key as keyof T];
      const newValue = fresh[key as keyof T];
      return Array.isArray(oldValue) && Array.isArray(newValue)
        ? oldValue.length === newValue.length && oldValue.every((value, i) => value === newValue[i])
        : oldValue === newValue;
    });
  });
}

export default function App({ lang, setLang }: { lang: Lang; setLang: (lang: Lang) => void }) {
  const { profile, signOut } = useAuth();
  const dialog = useDialog();
  const [page, setPage] = useDurableState<Page>("page", "home");
  const [managementInitialTab, setManagementInitialTab] = useState<"users" | "audit">("users");
  // Screens the operator has left, newest last. Back walks this so returning
  // from a submenu lands on the menu they actually came from, not always Home.
  const [navHistory, setNavHistory] = useState<Page[]>([]);
  const pageRef = useRef(page);
  pageRef.current = page;
  const [deliveryMode, setDeliveryMode] = useDurableState<DeliverySlipMode>("delivery-mode", "single");
  const cached = useMemo(() => readRecovery<{clients: Client[]; products: Product[]; orders: OrderRecord[]}>(profile.id, "data-cache"), [profile.id]);
  const [clients, setClients] = useState<Client[]>(cached?.clients ?? []);
  const [products, setProducts] = useState<Product[]>(cached?.products ?? []);
  const [orders, setOrders] = useState<OrderRecord[]>(cached?.orders ?? []);
  const [dataState, setDataState] = useState<"loading" | "ready" | "error">(cached ? "ready" : "loading");
  const [dataError, setDataError] = useState("");
  const [storedScan, setStoredScan] = useState<ScanRouting>(() => readRecovery<ScanRouting>(profile.id, "scan-routing") ?? emptyScanRouting);
  const [legacyOrderId] = useState(genUUID);
  const scanRouting = storedScan.stage !== "idle" && !storedScan.orderId ? { ...storedScan, orderId: legacyOrderId } : storedScan;
  useEffect(() => {
    if (storedScan.stage !== "idle" && !storedScan.orderId) {
      const migrated = { ...storedScan, orderId: legacyOrderId };
      try { writeRecovery(profile.id, "scan-routing", migrated); setStoredScan(migrated); }
      catch { /* Storage errors are reported by the recovery banner. */ }
    }
  }, [storedScan, legacyOrderId, profile.id]);
  const [guidedBrowse, setGuidedBrowse] = useState<GuidedBrowse | null>(null);
  const activeScan = guidedBrowse ? emptyScanRouting : scanRouting;
  const [scanOpen, setScanOpen] = useState(() => storedScan.stage === "idle" && !!getOcrRecovery(profile.id));
  const [checklistOrderId, setChecklistOrderId] = useDurableState<string | null>("checklist-order", null);
  const [progressProductId, setProgressProductId] = useState<string | null>(null);
  // Orders ticked for the invoice and delivery slip. Held at the top level
  // because the print pages are reached by navigation, not by props from the
  // search page, and they need to know exactly which rows were selected.
  const [billingOrderIds, setBillingOrderIds] = useDurableState<string[]>("billing-selection", []);
  const [isPending, startTransition] = useTransition();
  const [routePreparing, setRoutePreparing] = useState(false);
  const [routeDirection, setRouteDirection] = useState<"forward" | "back">("forward");
  const navigationGuardRef = useRef<NavigationGuard | null>(null);
  const navigationRequest = useRef(0);
  const [moduleAttempt, setModuleAttempt] = useState(0);
  // React.lazy retains a rejected import. An explicit retry needs a fresh lazy
  // instance; successful module imports still use the browser's module cache.
  const { InventoryPage, ManagementPage, ProfilePage, ProgressBoard } = useMemo(() => ({
    InventoryPage: lazy(pageLoaders.inventory),
    ManagementPage: lazy(pageLoaders.management),
    ProfilePage: lazy(pageLoaders.profile),
    ProgressBoard: lazy(pageLoaders.productionProgress),
  }), [moduleAttempt]);
  // While a route transition is in flight (chunk still downloading), drive the
  // shared global popup so the user sees progress over the page they stay on.
  useLoadingScope(isPending || routePreparing);

  // Warm the lazy module chunks once the app is idle. After the first visit the
  // chunks are cached, so navigation no longer suspends and feels instant.
  useEffect(() => {
    if (dataState !== "ready") return;
    const prefetch = () => {
      for (const load of Object.values(pageLoaders)) {
        void load().catch(error => console.warn("Kiyometa module prefetch failed", error));
      }
    };
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(prefetch);
      return () => window.cancelIdleCallback(handle);
    }
    const timer = window.setTimeout(prefetch, 1200);
    return () => window.clearTimeout(timer);
  }, [dataState]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let requestInFlight = false;
    let refreshQueued = false;
    let initialLoadComplete = !!cached;

    const refreshData = async () => {
      if (cancelled || (!navigator.onLine && cached)) return;
      if (requestInFlight) { refreshQueued = true; return; }
      requestInFlight = true;

      try {
        do {
          refreshQueued = false;
          const pages = await fetchMasterPage({ pageSize: 100, signal: controller.signal });
          const data = { clients: pages.clients.rows, products: pages.products.rows, orders: pages.orders.rows };
          if (cancelled) return;
          // A realtime event arrived during this read. Discard this snapshot and
          // read again so a slower response cannot replace newer data.
          if (refreshQueued) continue;
          try { writeRecovery(profile.id, "data-cache", data); } catch { /* recovery status warns */ }
          setClients(previous => sameRows(previous, data.clients) ? previous : data.clients);
          setProducts(previous => sameRows(previous, data.products) ? previous : data.products);
          setOrders(previous => sameRows(previous, data.orders) ? previous : data.orders);
          setDataState("ready");
          setDataError("");
          reportConnectivityRestored();
          initialLoadComplete = true;
        } while (refreshQueued && !cancelled);
      } catch (err) {
        if (!cancelled) {
          reportConnectivityError(err);
          setDataError(friendlyNetworkMessage(err, lang));
          if (!initialLoadComplete) setDataState("error");
        }
      } finally {
        requestInFlight = false;
      }
    };

    void refreshData();
    // The interval used to refetch every table twenty times a minute and
    // replace all three arrays each time, so a dashboard left open behind an
    // edit re-rendered the whole app forever and held twenty open connections
    // per session. It now runs at 60s and stops while the tab is hidden, which
    // is where the refresh was actually needed least. Focus and visibility
    // still refresh immediately, so returning to the tab is never stale.
    const refreshTimer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void refreshData();
    }, 60000);
    let realtimeTimer: number | undefined;
    const scheduleRealtimeRefresh = () => {
      window.clearTimeout(realtimeTimer);
      realtimeTimer = window.setTimeout(() => void refreshData(), 150);
    };
    const realtime = supabase.channel("core-data-refresh");
    for (const table of ["clients", "products", "orders"] as const) {
      realtime.on("postgres_changes", { event: "*", schema: "public", table }, scheduleRealtimeRefresh);
    }
    subscribeRealtime(realtime, "core-data-refresh");
    const refreshOnFocus = () => void refreshData();
    const refreshOnVisibility = () => {
      if (document.visibilityState === "visible") void refreshData();
    };
    const refreshOnAppResume = () => void refreshData();
    const refreshOnRetry = () => void refreshData();

    window.addEventListener("focus", refreshOnFocus);
    document.addEventListener("visibilitychange", refreshOnVisibility);
    window.addEventListener("kiyometa-resume", refreshOnAppResume);
    window.addEventListener("online", refreshOnAppResume);
    window.addEventListener("kiyometa-retry-reads", refreshOnRetry);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(refreshTimer);
      window.clearTimeout(realtimeTimer);
      void supabase.removeChannel(realtime);
      window.removeEventListener("focus", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnVisibility);
      window.removeEventListener("kiyometa-resume", refreshOnAppResume);
      window.removeEventListener("online", refreshOnAppResume);
      window.removeEventListener("kiyometa-retry-reads", refreshOnRetry);
    };
  }, []);

  function persistScan(route: ScanRouting) {
    try {
      writeRecovery(profile.id, "scan-routing", route);
    } catch (error) {
      void dialog.alert(saveErrorMessage(error, lang));
      return false;
    }
    setStoredScan(route);
    return true;
  }

  useEffect(() => {
    const saved = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.owner !== profile.id) return;
      const merge = (previous: OrderRecord[]) => previous.some(order => order.id === detail.saved.id)
        ? previous.map(order => order.id === detail.saved.id ? detail.saved : order) : [detail.saved, ...previous];
      setOrders(merge);
      if (isGuidedOrderSaved(scanRouting, detail.saved.id) && readRecovery<ScanRouting>(profile.id, "scan-routing")?.stage === "idle") {
        setStoredScan(emptyScanRouting);
        if (!guidedBrowse && pageRef.current === "order-entry") setGuidedBrowse({ page: "order-entry", record: detail.saved });
      }
      const snapshot = readRecovery<{ clients: Client[]; products: Product[]; orders: OrderRecord[] }>(profile.id, "data-cache");
      if (snapshot) {
        try { writeRecovery(profile.id, "data-cache", { ...snapshot, orders: merge(snapshot.orders) }); } catch { /* recovery status warns */ }
      }
    };
    window.addEventListener("kiyometa-order-saved", saved);
    return () => window.removeEventListener("kiyometa-order-saved", saved);
  }, [profile.id, scanRouting, guidedBrowse]);

  const confirmNavigation = async () => {
    const guard = navigationGuardRef.current;
    if (!guard?.dirty) return true;
    let leave = false;
    const request = navigationRequest.current;
    const save = await dialog.confirm(
      lang === "ja" ? "保存されていない変更があります。移動する前にどうしますか？" : "You have unsaved changes. What would you like to do before leaving?",
      {
        title: lang === "ja" ? "未保存の変更" : "Unsaved changes",
        headerTone: "navy",
        confirmLabel: guard.guided ? (lang === "ja" ? "保存して続行" : "Save & continue") : (lang === "ja" ? "変更を保存" : "Save changes"),
        cancelLabel: lang === "ja" ? "ここに留まる" : "Stay",
        secondaryActionLabel: guard.guided ? (lang === "ja" ? "下書きを残して移動" : "Keep draft and leave") : (lang === "ja" ? "変更を破棄" : "Discard changes"),
        secondaryActionTone: guard.guided ? "default" : "danger",
        secondaryActionPosition: "actions",
        onSecondaryAction: () => { leave = true; if (!guard.guided) guard.discard(); },
        actionsAlign: "start",
      },
    );
    if (save) return (await guard.save()) && request === navigationRequest.current;
    return leave;
  };

  const navigate = async (p: Page, mode?: DeliverySlipMode, orderId?: string) => {
    if (!await confirmNavigation()) return;
    const request = ++navigationRequest.current;
    if (p !== "production-progress") setProgressProductId(null);
    if (mode) setDeliveryMode(mode);
    if (orderId) setChecklistOrderId(orderId);
    const commit = () => {
      if (request !== navigationRequest.current) return;
      setRoutePreparing(false);
      const previous = pageRef.current;
      if (p !== previous) setNavHistory(history => [...history.slice(-19), previous]);
      setRouteDirection("forward");
      startTransition(() => {
        if (p !== "management") setManagementInitialTab("users");
        setGuidedBrowse(null);
        setPage(p);
      });
    };
    const preparation = preparePage(p);
    if (!preparation) {
      commit();
      return;
    }
    setRoutePreparing(true);
    // Keep the current page intact while the target chunk and its first data
    // snapshot load. The upper limit still lets an offline user open the page.
    void waitAtMost(preparation, 8000).then(commit);
  };

  useEffect(() => {
    const openActivityAudit = () => {
      setManagementInitialTab("audit");
      navigate("management");
    };
    window.addEventListener("kiyometa-open-activity-audit", openActivityAudit);
    return () => window.removeEventListener("kiyometa-open-activity-audit", openActivityAudit);
  }, [navigate]);

  // Back returns to the last screen opened; with nothing on the stack it falls
  // back to Home, which is what the arrow used to do unconditionally.
  const goBack = async () => {
    if (!await confirmNavigation()) return;
    const target = navHistory.length ? navHistory[navHistory.length - 1] : "home";
    const request = ++navigationRequest.current;
    setNavHistory(history => history.slice(0, -1));
    const commit = () => {
      if (request !== navigationRequest.current) return;
      setRoutePreparing(false);
      setRouteDirection("back");
      startTransition(() => { setGuidedBrowse(null); setPage(target); });
    };
    const preparation = preparePage(target);
    if (!preparation) { commit(); return; }
    setRoutePreparing(true);
    void waitAtMost(preparation, 8000).then(commit);
  };

  const resumeScan = () => {
    if (scanRouting.stage === "idle") return;
    const target = guidedPages[scanRouting.stage];
    if (page !== target || guidedBrowse) void navigate(target);
  };

  const openScan = () => {
    if (scanRouting.stage === "idle") setScanOpen(true);
    else resumeScan();
  };

  const pauseGuided = async (selection: GuidedBrowse) => {
    if (await dialog.confirm(lang === "ja" ? "登録途中の下書きを残して、別のレコードを表示しますか？" : "Keep the unfinished import on this device and open another record?", {
      confirmLabel: lang === "ja" ? "下書きを残して移動" : "Keep draft and browse",
      cancelLabel: lang === "ja" ? "ここに留まる" : "Stay",
    })) setGuidedBrowse(selection);
  };

  const discardScan = async () => {
    if (await dialog.confirm(lang === "ja" ? "このインポートの下書きを破棄しますか？登録済みのデータと送信待ちの注文は保持されます。" : "Discard this import draft? Saved records and orders already submitted for sync will be kept.", {
      tone: "danger", confirmLabel: lang === "ja" ? "インポートを破棄" : "Discard import",
    })) {
      try {
        clearGuidedImport(profile.id, scanRouting);
        setStoredScan(emptyScanRouting);
      } catch (error) {
        void dialog.alert(saveErrorMessage(error, lang));
      }
    }
  };

  const advanceScan = (route: ScanRouting) => {
    if (route.stage === "idle") return false;
    if (scanRouting.stage !== "idle") {
      const current = readRecovery<ScanRouting>(profile.id, "scan-routing");
      if (!current || current.stage !== scanRouting.stage || current.orderId !== route.orderId) return false;
    }
    if (!persistScan(route)) return false;
    const target = guidedPages[route.stage];
    const previous = pageRef.current;
    ++navigationRequest.current;
    setRoutePreparing(false);
    if (target !== previous) setNavHistory(history => [...history.slice(-19), previous]);
    setRouteDirection("forward");
    setGuidedBrowse(null);
    setPage(target);
    return true;
  };

  const handleScanApply = async (data: ScanFillData) => {
    let matchedClients: Client[];
    let matchedProducts: Product[];
    try {
      [matchedClients, matchedProducts] = await Promise.all([
        fetchClientsPage({ search: data.client, pageSize: 100 }).then(result => result.rows),
        fetchProductsPage({ search: data.productNumber || data.productName, pageSize: 100 }).then(result => result.rows),
      ]);
    } catch (error) {
      reportConnectivityError(error);
      void dialog.alert(friendlyNetworkMessage(error, lang));
      return;
    }
    if (!await confirmNavigation()) return;
    // Use the exact master names so the order always links to existing records
    // when corporate abbreviations or department suffixes differ.
    const matchedClient = findClientMatch(matchedClients, data.client);
    const client = matchedClient?.name ?? data.client;
    const clientExists = Boolean(matchedClient);
    const masterProduct = findProductMatch(matchedProducts, client, data.productName, data.productNumber);
    if (advanceScan({
      stage: !clientExists ? "need-client" : masterProduct ? "filling" : "need-product",
      orderId: genUUID(),
      data: { ...data, client, productName: masterProduct?.productName ?? data.productName },
    })) {
      setScanOpen(false);
      clearOcrRecovery(profile.id);
    }
  };

  // Deduplicate by id to guard against React Strict Mode double-updater runs
  const dedupedOrders = useMemo(() => {
    const seen = new Set<string>();
    return orders.filter(o => { if (seen.has(o.id)) return false; seen.add(o.id); return true; });
  }, [orders]);

  if (dataState === "loading") {
    return <AppShell onNavigate={navigate} title={t("appTitle", lang)} activePage={page} lang={lang} setLang={setLang}><PageLoading page={page} lang={lang} showHeader={false} /></AppShell>;
  }

  if (dataState === "error") {
    return (
      <AppShell onNavigate={navigate} title={t("appTitle", lang)} activePage={page} lang={lang} setLang={setLang}>
      <div className="route-content flex flex-1 items-center justify-center bg-[#f5f6f8] p-8" style={{ fontFamily: "'Work Sans', system-ui, sans-serif" }}>
        <div className="w-full max-w-lg rounded-lg border border-red-200 bg-white p-6 shadow-sm">
          <div className="flex items-start gap-3">
            <Icon name="alert-triangle" size={20} className="mt-0.5 shrink-0 text-red-600" />
            <div>
              <h1 className="font-700 text-slate-800">{lang === "ja" ? "データを読み込めませんでした" : "Data could not be loaded"}</h1>
              <p className="mt-1 text-sm leading-6 text-red-700">{dataError || (lang === "ja" ? "データを読み込めません。接続を確認して再試行してください。" : "The data could not be loaded. Check your connection and try again.")}</p>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button onClick={() => void signOut()} className="rounded border border-slate-300 px-4 py-2 text-sm font-700 text-slate-700 hover:bg-slate-50">{lang === "ja" ? "ログアウト" : "Sign out"}</button>
            <button onClick={() => window.location.reload()} className="rounded bg-[#1a3458] px-4 py-2 text-sm font-700 text-white">{lang === "ja" ? "再試行" : "Retry"}</button>
          </div>
        </div>
      </div>
      </AppShell>
    );
  }

  return (
    <div className="app-route-frame flex h-full flex-col overflow-hidden" style={{ fontFamily: "'Work Sans', system-ui, sans-serif", fontSize: "16px" }}>
      <div className="app-notices shrink-0 print:hidden">
        <RecoveryStatus lang={lang} onOpenScan={openScan} scanOpen={scanOpen} onOpenProgress={orderId => void navigate("production-progress", undefined, orderId)} />
        <NetworkStatusBanner lang={lang} />
        {scanRouting.stage !== "idle" && (
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-blue-200 bg-blue-50 px-3 py-1.5 text-sm text-[#1a3458] print:hidden">
            <span role="status" className="min-w-0 flex-1">
              <strong>{lang === "ja" ? "OCRインポート未完了" : "Unfinished OCR import"}</strong>
              {" · "}{scanRouting.data.orderNumber || scanRouting.data.client}
              {" · "}{scanRouting.stage === "need-client" ? (lang === "ja" ? "取引先登録" : "Register client") : scanRouting.stage === "need-product" ? (lang === "ja" ? "製品登録" : "Register product") : (lang === "ja" ? "受注登録" : "Save order")}
            </span>
            <button className="rounded border border-blue-300 bg-white px-3 py-1 font-700" onClick={resumeScan}>{lang === "ja" ? "インポートを続行" : "Continue import"}</button>
            <button className="px-2 py-1 underline" onClick={() => void discardScan()}>{lang === "ja" ? "インポートを破棄" : "Discard import"}</button>
          </div>
        )}
      </div>
      {/* One stable boundary around every page. Because it is always mounted,
          a transition into a still-downloading module keeps the previous page
          visible instead of revealing the fallback; the fallback only appears
          if there is genuinely no page to preserve. */}
      <NavigationGuardContext.Provider value={guard => { navigationGuardRef.current = guard; }}>
      <BackNavContext.Provider value={goBack}>
      <ModuleErrorBoundary resetKey={page} onRetry={() => setModuleAttempt(attempt => attempt + 1)}
        fallback={(_error, retry) => (
          <AppShell onNavigate={navigate} title={t("appTitle", lang)} activePage={page} lang={lang} setLang={setLang}>
            <div className="route-content flex flex-1 items-center justify-center overflow-y-auto p-5">
              <section role="alert" className="w-full max-w-lg rounded-sm border border-red-200 bg-white p-6">
                <h1 className="text-lg font-700 text-slate-800">{lang === "ja" ? "画面を表示できませんでした" : "This module could not be displayed"}</h1>
                <p className="mt-2 text-sm text-slate-600">{lang === "ja" ? "通信状態を確認して再試行するか、メニューから別の画面を開いてください。" : "Check your connection and retry, or open another module from the menu."}</p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Btn variant="primary" onClick={retry}>{lang === "ja" ? "再試行" : "Retry module"}</Btn>
                  <Btn variant="outline" onClick={() => navigate("home")}>{lang === "ja" ? "ホーム" : "Home"}</Btn>
                </div>
              </section>
            </div>
          </AppShell>
        )}>
      <Suspense fallback={<AppShell onNavigate={navigate} title={t("appTitle", lang)} activePage={page} lang={lang} setLang={setLang}><PageLoading page={page} lang={lang} showHeader={false} /></AppShell>}>
      <div key={page} className={`route-stage flex-1 min-h-0 overflow-hidden ${routeDirection === "back" ? "route-back" : "route-forward"}`}>
        {page === "home"           && <HomePage orders={dedupedOrders} onNavigate={navigate} onOpenScan={openScan} lang={lang} setLang={setLang} />}
        {page === "order-entry"    && <OrderEntryPage
          key={activeScan.stage === "filling" ? activeScan.orderId : "manual"}
          scanRouting={activeScan}
          initialSelection={guidedBrowse?.page === "order-entry" ? guidedBrowse : undefined}
          browseGuided={record => void pauseGuided({ page: "order-entry", record })}
          orders={dedupedOrders} setOrders={setOrders} clients={clients} products={products} onNavigate={navigate} onOpenScan={openScan} lang={lang} setLang={setLang}
        />}
        {page === "search-billing" && <SearchBillingPage orders={dedupedOrders} setOrders={setOrders} clients={clients} products={products} onNavigate={navigate} billingOrderIds={billingOrderIds} setBillingOrderIds={setBillingOrderIds} lang={lang} setLang={setLang} />}
        {page === "invoice"        && <InvoicePage orders={dedupedOrders} clients={clients} orderIds={billingOrderIds} lang={lang} setLang={setLang} onNavigate={navigate} />}
        {page === "client-master"  && <ClientMasterPage
          key={activeScan.stage === "need-client" ? activeScan.orderId : "manual"}
          scanRouting={activeScan}
          initialSelection={guidedBrowse?.page === "client-master" ? guidedBrowse : undefined}
          browseGuided={record => void pauseGuided({ page: "client-master", record })}
          clients={clients} setClients={setClients} products={products} lang={lang} setLang={setLang} onNavigate={navigate} advanceScan={advanceScan}
        />}
        {page === "product-master" && <ProductMasterPage
          key={activeScan.stage === "need-product" ? activeScan.orderId : "manual"}
          scanRouting={activeScan}
          initialSelection={guidedBrowse?.page === "product-master" ? guidedBrowse : undefined}
          browseGuided={record => void pauseGuided({ page: "product-master", record })}
          products={products} setProducts={setProducts} clients={clients} lang={lang} setLang={setLang} onNavigate={navigate} advanceScan={advanceScan}
        />}
        {page === "delivery-slip"  && <DeliverySlipPage mode={deliveryMode} orders={dedupedOrders} clients={clients} products={products} orderIds={billingOrderIds} lang={lang} setLang={setLang} onNavigate={navigate} />}
        {page === "schedule"       && <SchedulePage orders={dedupedOrders} setOrders={setOrders} products={products} onNavigate={navigate} lang={lang} setLang={setLang} />}
        {page === "production-progress" && <ProgressBoard orders={dedupedOrders} products={products} onNavigate={navigate} lang={lang} setLang={setLang} focusOrderId={checklistOrderId ?? undefined} focusProductId={progressProductId ?? undefined} />}
        {page === "checklist"      && <ChecklistPage key={checklistOrderId} orderId={checklistOrderId} onNavigate={navigate} orders={dedupedOrders} products={products} lang={lang} setOrders={setOrders} />}
        {page === "inventory"       && <InventoryPage products={products} onNavigate={navigate} lang={lang} setLang={setLang} />}
        {page === "management" && profile.role === "administrator" && <ManagementPage key={managementInitialTab} initialTab={managementInitialTab} onNavigate={navigate} lang={lang} setLang={setLang} />}
        {page === "management" && profile.role !== "administrator" && <ProfilePage onNavigate={navigate} lang={lang} setLang={setLang} />}
        {page === "profile"        && <ProfilePage onNavigate={navigate} lang={lang} setLang={setLang} />}
      </div>
      </Suspense>
      </ModuleErrorBoundary>
      </BackNavContext.Provider>
      </NavigationGuardContext.Provider>

      {scanOpen && <ScanModal clients={clients} products={products} onClose={() => setScanOpen(false)} onApply={handleScanApply} lang={lang} />}
    </div>
  );
}
