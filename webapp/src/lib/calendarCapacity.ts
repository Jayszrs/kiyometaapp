import type { OrderRecord } from "../App";

export type WorkCalendar = { hoursPerDay: number; workingWeekdays: number[]; holidays: string[] };
export const defaultWorkCalendar: WorkCalendar = { hoursPerDay: 8, workingWeekdays: [1, 2, 3, 4, 5, 6], holidays: [] };
const DAY = 86400000;
const dayValue = (value: string) => Date.parse(`${value}T00:00:00Z`);
export function isWorkingDate(date: string, calendar: WorkCalendar): boolean {
  const time = dayValue(date);
  return Number.isFinite(time) && calendar.workingWeekdays.includes(new Date(time).getUTCDay()) && !calendar.holidays.includes(date);
}

// Legacy figures use an eight-hour workday, with zero capacity on today.
// Count (today, target] and preserve negative values for overdue deadlines.
export function availableWorkMinutes(today: string, target: string, calendar: WorkCalendar): number {
  const a = dayValue(today), b = dayValue(target);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(calendar.hoursPerDay)) return 0;
  const sign = b >= a ? 1 : -1;
  const start = Math.min(a, b), end = Math.max(a, b);
  const fullWeeks = Math.floor((end - start) / (7 * DAY));
  const weekdays = new Set(calendar.workingWeekdays);
  let days = fullWeeks * weekdays.size;
  for (let time = start + fullWeeks * 7 * DAY + DAY; time <= end; time += DAY) {
    if (weekdays.has(new Date(time).getUTCDay())) days += 1;
  }
  for (const holiday of new Set(calendar.holidays)) {
    const time = dayValue(holiday);
    if (time > start && time <= end && weekdays.has(new Date(time).getUTCDay())) days -= 1;
  }
  return sign * days * calendar.hoursPerDay * 60;
}

export function outstandingMinutes(order: Pick<OrderRecord, "progress" | "requiredManhours" | "workedManhours">): number {
  if (["Completed", "Complete", "Shipped", "Cancelled"].includes(order.progress)) return 0;
  return Math.max(0, (Number(order.requiredManhours) || 0) - (Number(order.workedManhours) || 0));
}

export function capacityByDate(orders: OrderRecord[], dates: string[], today: string, people: number, calendar: WorkCalendar) {
  const sorted = [...orders].sort((a, b) => a.deliveryDate.localeCompare(b.deliveryDate));
  let cursor = 0, minutes = 0;
  const result = new Map<string, { availableHours: number; workloadHoursPerPerson: number | null; overloaded: boolean }>();
  for (const date of [...new Set(dates)].sort()) {
    while (cursor < sorted.length && sorted[cursor].deliveryDate <= date) minutes += outstandingMinutes(sorted[cursor++]);
    const availableHours = availableWorkMinutes(today, date, calendar) / 60;
    const workloadHoursPerPerson = people > 0 && Number.isFinite(people) ? minutes / 60 / people : null;
    result.set(date, { availableHours, workloadHoursPerPerson, overloaded: workloadHoursPerPerson !== null && workloadHoursPerPerson > Math.max(0, availableHours) });
  }
  return result;
}

export function deadlineCapacity(today: string, target: string, remainingMinutes: number, calendar: WorkCalendar) {
  const available = availableWorkMinutes(today, target, calendar);
  const needed = Math.max(0, remainingMinutes);
  const perDay = calendar.hoursPerDay * 60;
  const units = (minutes: number) => [perDay > 0 ? minutes / perDay : 0, minutes / 60, minutes];
  return { available: units(available), required: units(needed), margin: units(available - needed) };
}
