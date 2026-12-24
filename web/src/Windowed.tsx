import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

/** Shorter lists are drawn whole, so that searching in the page finds everything in them. */
const WHOLE = 200;
/** Pixels drawn above and below the screen, so that scrolling does not run into empty space. */
const MARGIN = 600;
/** Lines are added and removed in batches, which saves most redraws while scrolling. */
const BATCH = 4;

interface View {
  from: number;
  to: number;
  columns: number;
  /** Width of a column and distance from one to the next; unused with a single column. */
  width: number;
  stride: number;
  /** Distance from one line to the next. Zero until the first item has been measured. */
  pitch: number;
  gap: number;
}

/** How many columns the style sheet gives a grid at its current width; 1 for anything else. */
export const columnsOf = (el: Element) => getComputedStyle(el).gridTemplateColumns.split(' ').length;

/**
 * Draws only the items near the screen. All items must be equally high. The columns come from the style sheet, so a long
 * grid looks the same as a short one.
 */
export function Windowed<T extends { id: string }>(p: {
  items: T[];
  className?: string;
  as?: 'div' | 'ul';
  /** Stays drawn wherever it is, because it has the focus or is being dragged. */
  keep?: string | null;
  render: (item: T, index: number, style?: CSSProperties) => ReactNode;
}) {
  const Box = p.as ?? 'div';
  if (p.items.length > WHOLE) return <Part {...p} />;
  return <Box className={p.className}>{p.items.map((item, i) => p.render(item, i))}</Box>;
}

function Part<T extends { id: string }>({ items, className = '', as: Box = 'div', keep, render }: Parameters<typeof Windowed<T>>[0]) {
  const box = useRef<HTMLDivElement & HTMLUListElement>(null);
  const [view, setView] = useState<View>({ from: 0, to: 1, columns: 1, width: 0, stride: 0, pitch: 0, gap: 0 });

  /** Compares the screen with what is drawn. Returns the new view, or nothing when the current one will do. */
  const look = (): View | undefined => {
    const el = box.current;
    const height = el?.firstElementChild?.getBoundingClientRect().height;
    if (!el || !height) return;
    const style = getComputedStyle(el);
    const columns = columnsOf(el);
    const gap = parseFloat(style.rowGap) || 0;
    const width = columns > 1 ? parseFloat(style.gridTemplateColumns) : 0;
    // Rounding makes the measured height differ slightly from item to item.
    const pitch = Math.abs(height + gap - view.pitch) < 0.5 ? view.pitch : height + gap;
    const lines = Math.ceil(items.length / columns);
    const top = -el.getBoundingClientRect().top;
    const from = Math.floor((top - MARGIN) / pitch / BATCH) * BATCH;
    const to = Math.ceil((top + innerHeight + MARGIN) / pitch / BATCH) * BATCH;
    // One line is always there to be measured.
    const first = Math.max(0, Math.min(from, lines - 1));
    const next = { from: first, to: Math.max(first + 1, Math.min(to, lines)), columns, width, stride: width + (parseFloat(style.columnGap) || 0), pitch, gap };
    return (Object.keys(next) as (keyof View)[]).some((k) => next[k] !== view[k]) ? next : undefined;
  };
  const latest = useRef(look);
  latest.current = look;

  useLayoutEffect(() => {
    const next = look();
    if (next) setView(next);
  });
  useEffect(() => {
    const update = () => {
      const next = latest.current();
      if (next) setView(next);
    };
    // Drawing within the scroll event puts the new items on screen in the same frame.
    const scrolled = () => {
      const next = latest.current();
      if (next) flushSync(() => setView(next));
    };
    // Whichever element scrolls, its event passes the window on the way down.
    addEventListener('scroll', scrolled, { capture: true, passive: true });
    addEventListener('resize', update);
    const sizes = new ResizeObserver(update);
    sizes.observe(box.current!);
    // Something above this list may grow and push it down.
    const list = box.current!.closest('[role=listbox]');
    if (list) sizes.observe(list);
    return () => {
      removeEventListener('scroll', scrolled, { capture: true });
      removeEventListener('resize', update);
      sizes.disconnect();
    };
  }, []);

  const { from, to, columns, pitch, gap } = view;
  const [start, end] = [from * columns, Math.min(to * columns, items.length)];
  const drawn = Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
  const kept = keep ? items.findIndex((i) => i.id === keep) : -1;
  // In its proper place, so that Tab and screen readers meet the items in order.
  if (kept >= 0 && kept < start) drawn.unshift(kept);
  else if (kept >= end) drawn.push(kept);
  return (
    <Box ref={box} className={`${className} windowed`} style={{ height: Math.ceil(items.length / columns) * pitch - gap }}>
      {drawn.map((i) =>
        render(items[i], i, {
          top: Math.floor(i / columns) * pitch,
          ...(columns > 1 ? { left: (i % columns) * view.stride, width: view.width } : { left: 0, right: 0 }),
        }),
      )}
    </Box>
  );
}
