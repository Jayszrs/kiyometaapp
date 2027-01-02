export interface WorkInstructionData {
  client: string;
  productName: string;
  productNumber: string;
  orderNumber: string;
  orderDate: string;
  deliveryDate: string;
  quantity: number;
  tasks: { content: string; completed: boolean }[];
}

export const workInstructionStyles = `
.work-instruction,.work-instruction *{box-sizing:border-box}
.work-instruction{max-width:1100px;margin:0 auto;padding:24px;color:#172033;background:white;font:14px/1.5 Arial,"Noto Sans JP",sans-serif}
.work-instruction h1{margin:0 0 20px;font-size:24px;color:#1a3458}
.wi-details{width:100%;table-layout:fixed;border-collapse:collapse;margin-bottom:18px;font-size:13px}
.wi-details col.wi-label-col{width:16%}.wi-details col.wi-value-col{width:34%}
.wi-details th,.wi-details td{border:1px solid #94a3b8;padding:8px 10px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
.wi-details th{background:#edf2f7;font-weight:600}.wi-details td{background:white;font-weight:400}
.wi-task-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 14px}
.wi-task{display:grid;grid-template-columns:54px 24px minmax(0,1fr);align-items:start;gap:8px;min-height:44px;padding:8px 0;border-bottom:1px solid #e2e8f0;break-inside:avoid;overflow-wrap:anywhere}
label.wi-task{cursor:pointer;border-radius:3px}label.wi-task:active{background:#e2e8f0}
.wi-step{white-space:nowrap;color:#475569;font-size:12px;padding-top:3px}
.wi-task input{width:24px;height:24px;flex-shrink:0;accent-color:#1a3458;margin:0}
.wi-check{display:flex;align-items:center;justify-content:center;width:22px;height:22px;flex-shrink:0;border:1.5px solid #1a3458;font-size:19px;line-height:1;color:#1a3458}
.wi-print-only{display:none}
.wi-empty{border:1px solid #cbd5e1;padding:16px;color:#475569}
@media(max-width:760px){.work-instruction{padding:16px}.wi-details{font-size:12px}.wi-details th,.wi-details td{padding:7px}.wi-task-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:480px){.wi-task-grid{grid-template-columns:1fr}}
@media print{.wi-screen-check{display:none!important}.wi-print-only{display:flex}.work-instruction{max-width:none;padding:0;font-size:11px}.work-instruction h1{font-size:18px;margin-bottom:14px}.wi-details{break-inside:avoid;font-size:11px}.wi-details th,.wi-details td{padding:5px 7px}.wi-task-grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:0 12px}.wi-task{grid-template-columns:42px 18px minmax(0,1fr);gap:6px;min-height:30px;padding:5px 0;border-bottom:0}.wi-step{font-size:10px}.wi-check{width:18px;height:18px;font-size:16px}}
`;

export default function WorkInstructionDocument({ data, lang, disabled = false, onToggle }: {
  data: WorkInstructionData;
  lang: "en" | "ja";
  disabled?: boolean;
  onToggle?: (index: number) => void;
}) {
  const text = (en: string, ja: string) => lang === "ja" ? ja : en;
  const value = (field: string | number) => field || (field === 0 ? 0 : "—");
  return <article className="work-instruction">
    <style>{workInstructionStyles}</style>
    <h1>{text("Work Instructions", "作業指示書")}</h1>
    <table className="wi-details" aria-label={text("Order details", "受注情報")}>
      <colgroup><col className="wi-label-col" /><col className="wi-value-col" /><col className="wi-label-col" /><col className="wi-value-col" /></colgroup>
      <tbody>
        <tr><th scope="row">{text("Client", "取引先")}</th><td>{value(data.client)}</td><th scope="row">{text("Order number", "注文番号")}</th><td>{value(data.orderNumber)}</td></tr>
        <tr><th scope="row">{text("Product", "製品名")}</th><td>{value(data.productName)}</td><th scope="row">{text("Product number", "製品番号")}</th><td>{value(data.productNumber)}</td></tr>
        <tr><th scope="row">{text("Order date", "受注日")}</th><td>{value(data.orderDate)}</td><th scope="row">{text("Delivery date", "納期")}</th><td>{value(data.deliveryDate)}</td></tr>
        <tr><th scope="row">{text("Quantity", "数量")}</th><td colSpan={3}>{data.quantity}</td></tr>
      </tbody>
    </table>
    {data.tasks.length ? <div className="wi-task-grid">{data.tasks.map((task, index) => onToggle
      ? <label key={index} className="wi-task"><span className="wi-step">{text("Task", "作業")} {index + 1}</span><input className="wi-screen-check" type="checkbox" checked={task.completed} disabled={disabled} onChange={() => onToggle(index)} aria-label={`${text("Task", "作業")} ${index + 1}: ${task.content}`} /><span aria-hidden="true" className="wi-check wi-print-only">{task.completed ? "✓" : ""}</span><span>{task.content}</span></label>
      : <div key={index} className="wi-task"><span className="wi-step">{text("Task", "作業")} {index + 1}</span><span className="wi-check" role="checkbox" aria-checked={task.completed}>{task.completed ? "✓" : ""}</span><span>{task.content}</span></div>
    )}</div> : <p className="wi-empty">{text("No processes registered for this product.", "この製品には作業が登録されていません。")}</p>}
  </article>;
}
