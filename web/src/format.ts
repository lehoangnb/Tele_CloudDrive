import { locale } from './i18n';

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1023.95 && i < units.length - 1);
  return `${n.toLocaleString(locale(), { maximumFractionDigits: n < 10 ? 1 : 0 })} ${units[i]}`;
}

export const perSecond = (n: number) => `${bytes(Math.round(n))}/s`;

/** Zero stands for an unknown time. */
export function when(ms: number): string {
  if (!ms) return '–';
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString(locale(), {
    day: 'numeric',
    month: 'short',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

export const whenFull = (ms: number) => (!ms ? '' : new Date(ms).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }));
