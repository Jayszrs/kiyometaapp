import type { WorkCalendar } from "../lib/calendarCapacity";
import { deadlineCapacity } from "../lib/calendarCapacity";

export default function CapacityMatrix({ today, target, minutes, calendar, lang, title }: {
  today: string; target: string; minutes: number; calendar: WorkCalendar; lang: "ja" | "en"; title: string;
}) {
  const values = target ? deadlineCapacity(today, target, minutes, calendar) : null;
  const format = (value: number) => new Intl.NumberFormat(lang === "ja" ? "ja-JP" : "en-US", { maximumFractionDigits: 1 }).format(value);
  return <section className={`capacity-matrix rounded border p-2 ${values && values.margin[2] < 0 ? "border-red-200 bg-red-50" : "border-blue-200 bg-blue-50"}`}>
    <h3 className="mb-2 text-sm font-700">{title}</h3>
    <table className="w-full table-fixed text-right text-xs"><thead><tr><th className="w-9" /><th>{lang === "ja" ? "残り時間" : "Available"}</th><th>{lang === "ja" ? "必要工数" : "Required"}</th><th>{lang === "ja" ? "余裕時間" : "Margin"}</th></tr></thead>
      <tbody>{(lang === "ja" ? ["日", "時間", "分"] : ["Days", "Hours", "Min"]).map((unit, index) => <tr key={unit}>
        <th className="py-1 text-left font-500">{unit}</th>
        {(["available", "required", "margin"] as const).map(key => <td key={key} className={`py-1 font-mono ${key === "margin" && values && values.margin[2] < 0 ? "font-700 text-red-700" : ""}`}>{values ? format(values[key][index]) : "—"}</td>)}
      </tr>)}</tbody>
    </table>
  </section>;
}
