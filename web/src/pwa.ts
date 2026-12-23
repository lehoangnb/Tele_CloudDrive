import { useSyncExternalStore } from 'react';

interface InstallPrompt extends Event {
  prompt(): Promise<unknown>;
}

const listeners = new Set<() => void>();
let pending: InstallPrompt | null = null;

function setPending(e: InstallPrompt | null) {
  pending = e;
  listeners.forEach((l) => l());
}

// Browsers offer this once, possibly before the app has rendered, so it is kept for the menu entry.
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  setPending(e as InstallPrompt);
});
addEventListener('appinstalled', () => setPending(null));

// Service workers need HTTPS (or localhost); over plain HTTP the app works as before, just not offline.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

/** Opens the browser's install dialog, or null when it cannot be installed or already is. */
export function useInstall(): (() => void) | null {
  const e = useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => pending,
  );
  return e && (() => {
    setPending(null); // each prompt works only once
    void e.prompt();
  });
}
