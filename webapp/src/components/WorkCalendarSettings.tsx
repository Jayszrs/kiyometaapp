import { useState } from "react";
import type { WorkCalendar } from "../lib/calendarCapacity";

export default function WorkCalendarSettings({ calendar, onChange, lang }: { calendar: WorkCalendar; onChange: (calendar: WorkCalendar) => void; lang: "ja" | "en" }) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("");
  const text = (ja: string, en: string) => lang === "ja" ? ja : en;
  const days = lang === "ja" ? ["日", "月", "火", "水", "木", "金", "土"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return <div className="border-b border-slate-200 bg-white px-3 print:hidden">
    <button type="button" className="min-h-11 text-sm font-600 text-[#1a3458]" aria-expanded={open} onClick={() => setOpen(value => !value)}>{text("稼働日・休日", "Working days & holidays")} · {calendar.hoursPerDay}{text("時間/日", "h/day")}</button>
    {open && <div className="space-y-3 pb-3 text-sm">
      <p className="text-xs text-slate-500">{text("この端末の設定", "Settings for this device")}</p>
      <div className="flex flex-wrap items-center gap-2">
        {days.map((label, day) => <label key={day} className="flex min-h-11 items-center gap-2 rounded border border-slate-200 px-2"><input type="checkbox" checked={calendar.workingWeekdays.includes(day)} onChange={event => onChange({ ...calendar, workingWeekdays: event.target.checked ? [...calendar.workingWeekdays, day].sort() : calendar.workingWeekdays.filter(value => value !== day) })} />{label}</label>)}
        <label className="flex min-h-11 items-center gap-2">{text("時間/日", "Hours/day")}<input className="min-h-11 w-20 rounded border border-slate-300 px-2" type="number" min="1" max="24" step="0.5" value={calendar.hoursPerDay} onChange={event => { const value = Number(event.target.value); if (value >= 1 && value <= 24) onChange({ ...calendar, hoursPerDay: value }); }} /></label>
      </div>
      <div className="flex flex-wrap items-center gap-2"><label>{text("休日", "Holiday")} <input className="min-h-11 rounded border border-slate-300 px-2" type="date" value={date} onChange={event => setDate(event.target.value)} /></label><button type="button" disabled={!date} className="min-h-11 rounded bg-slate-100 px-4 disabled:opacity-40" onClick={() => { if (date) onChange({ ...calendar, holidays: [...new Set([...calendar.holidays, date])].sort() }); setDate(""); }}>{text("追加", "Add holiday")}</button></div>
      <div className="flex flex-wrap gap-2">{calendar.holidays.map(holiday => <button key={holiday} className="min-h-11 rounded border border-slate-300 px-3" onClick={() => onChange({ ...calendar, holidays: calendar.holidays.filter(value => value !== holiday) })} aria-label={`${text("休日を削除", "Remove holiday")} ${holiday}`}>{holiday} ×</button>)}</div>
    </div>}
  </div>;
}
