/**
 * The full web path of a notification (PLT-04): a company-relative path gets the company code in
 * lower case (`/df/approvals/<id>`); an account-level path is used as it is (`/account/...`).
 */
export function notificationUrl(company: { readonly code: string } | null, path: string): string {
  if (company === null) {
    return path.startsWith('/') ? path : `/${path}`;
  }
  const relative = path.replace(/^\/+/, '');
  return relative === ''
    ? `/${company.code.toLowerCase()}`
    : `/${company.code.toLowerCase()}/${relative}`;
}

/** "10–12 Des 2026", "10 Des 2026" or "28 Des 2026 – 2 Jan 2027" for local dates. */
export function formatDateRange(from: string, to: string, locale: 'id' | 'en'): string {
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
  const [toYear, toMonth, toDay] = to.split('-').map(Number);
  const months = MONTHS[locale];
  const month = (value: number | undefined) => months[(value ?? 1) - 1] ?? '';
  if (from === to) {
    return `${fromDay} ${month(fromMonth)} ${fromYear}`;
  }
  if (fromYear === toYear && fromMonth === toMonth) {
    return `${fromDay}–${toDay} ${month(toMonth)} ${toYear}`;
  }
  if (fromYear === toYear) {
    return `${fromDay} ${month(fromMonth)} – ${toDay} ${month(toMonth)} ${toYear}`;
  }
  return `${fromDay} ${month(fromMonth)} ${fromYear} – ${toDay} ${month(toMonth)} ${toYear}`;
}

/** One local date: "3 Des 2026". */
export function formatDate(date: string, locale: 'id' | 'en'): string {
  return formatDateRange(date, date, locale);
}

const MONTHS = {
  id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
} as const;
