const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](\d{2}):(\d{2}))$/;

export function parseRfc3339(value: unknown, label: string): number {
  if (typeof value !== 'string') throw new Error(`${label} must be RFC3339`);
  const match = RFC3339.exec(value);
  if (!match) throw new Error(`${label} must be RFC3339 with timezone`);
  const parts = match.slice(1).map(Number);
  const year = parts[0]!;
  const month = parts[1]!;
  const day = parts[2]!;
  const hour = parts[3]!;
  const minute = parts[4]!;
  const second = parts[5]!;
  const offsetHour = parts[6] ?? 0;
  const offsetMinute = parts[7] ?? 0;
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
    || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    throw new Error(`${label} must be RFC3339`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be RFC3339`);
  return parsed;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return leapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function leapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
