export type ScheduleViewMode = "1W" | "2W" | "3W" | "6W";

export type ScheduleCalendarDay = {
  day: number;
  isCurrentMonth: boolean;
  dateStr: string;
};

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function getScheduleCalendarDays(anchor: Date, viewMode: ScheduleViewMode): ScheduleCalendarDay[] {
  const isMonthView = viewMode === "6W";
  const firstVisible = new Date(
    anchor.getFullYear(),
    anchor.getMonth(),
    isMonthView ? 1 : anchor.getDate(),
  );
  firstVisible.setDate(firstVisible.getDate() - firstVisible.getDay());

  const dayCount = isMonthView ? 42 : Number.parseInt(viewMode, 10) * 7;
  return Array.from({ length: dayCount }, (_, index) => {
    const date = new Date(firstVisible);
    date.setDate(firstVisible.getDate() + index);
    return {
      day: date.getDate(),
      isCurrentMonth: date.getFullYear() === anchor.getFullYear() && date.getMonth() === anchor.getMonth(),
      dateStr: localDateKey(date),
    };
  });
}

export function getScheduleCalendarRange(anchor: Date, viewMode: ScheduleViewMode) {
  const days = getScheduleCalendarDays(anchor, viewMode);
  return {
    fromDate: days[0].dateStr,
    toDate: days[days.length - 1].dateStr,
    days: days.length,
  };
}
