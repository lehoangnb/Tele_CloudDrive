import { createStore } from './ui';

const shown = createStore(localStorage.getItem('cd-hidden') === 'true');

/** Names that start with a dot are hidden, as on Linux and macOS. */
export const isHidden = (item: { name: string }) => item.name.startsWith('.');

/** Whether hidden items are on screen; remembered in this browser. */
export const useShowHidden = shown.use;

export function toggleHidden() {
  shown.set(!shown.get());
  localStorage.setItem('cd-hidden', String(shown.get()));
}
