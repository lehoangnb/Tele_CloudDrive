import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark' | 'system';
const media = matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
const read = () => (localStorage.getItem('cd-theme') as Theme | null) ?? 'system';
let theme = read();

function apply() {
  const dark = theme === 'dark' || (theme === 'system' && media.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
media.addEventListener('change', apply);
apply();

export function setTheme(next: Theme) {
  theme = next;
  localStorage.setItem('cd-theme', next);
  apply();
  listeners.forEach((l) => l());
}

export const useTheme = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => theme,
  );
