import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const PAGE = 50;
const EXTRA_ROWS = 8;

interface Page<T> {
  readonly items: readonly T[];
  readonly version: number | string;
}

/**
 * Shows a list of any length by drawing only the rows near the screen. Rows are
 * all one height, and pages of them are fetched as they come into view.
 */
export function LongList<T>({ drawRow, keyOf, label, load, resetKey, rowHeight, total, version }: {
  readonly drawRow: (item: T) => ReactNode;
  readonly keyOf: (item: T) => string;
  readonly label: string;
  readonly load: (offset: number, limit: number, signal: AbortSignal) => Promise<readonly T[]>;
  /** A different list. Everything fetched so far is dropped. */
  readonly resetKey: string;
  readonly rowHeight: number;
  readonly total: number;
  /** A newer version of the same list. Rows stay on screen while they're fetched again. */
  readonly version: number | string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<readonly [number, number]>([0, PAGE]);
  const [pages, setPages] = useState<{ readonly items: ReadonlyMap<number, Page<T>>; readonly key: string }>({ items: new Map(), key: resetKey });
  const loading = useRef(new Set<string>());
  const latest = useRef(load);
  latest.current = load;

  const measure = useCallback(() => {
    const top = box.current?.getBoundingClientRect().top ?? 0;
    const first = Math.max(0, Math.floor(-top / rowHeight) - EXTRA_ROWS);
    const last = Math.min(total, Math.ceil((innerHeight - top) / rowHeight) + EXTRA_ROWS);
    setRange((now) => (now[0] === first && now[1] === last ? now : [first, Math.max(first, last)]));
  }, [rowHeight, total]);
  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(document.body);
    return () => observer.disconnect();
  }, [measure, resetKey]);
  useEffect(() => {
    addEventListener("scroll", measure, { passive: true });
    addEventListener("resize", measure);
    return () => {
      removeEventListener("scroll", measure);
      removeEventListener("resize", measure);
    };
  }, [measure]);

  const items = pages.key === resetKey ? pages.items : new Map<number, Page<T>>();
  const [first, last] = range;
  const stop = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    stop.current = controller;
    const mine = loading.current;
    return () => {
      controller.abort();
      mine.clear();
    };
  }, [resetKey]);
  useEffect(() => {
    const { signal } = stop.current ?? new AbortController();
    const mine = loading.current;
    for (let page = Math.floor(first / PAGE); page * PAGE < last; page += 1) {
      const id = `${resetKey}:${page}:${version}`;
      if (mine.has(id) || (pages.key === resetKey && pages.items.get(page)?.version === version)) continue;
      mine.add(id);
      latest.current(page * PAGE, PAGE, signal).then((found) => {
        mine.delete(id);
        if (signal.aborted) return;
        setPages((now) => ({
          items: new Map(now.key === resetKey ? now.items : []).set(page, { items: found, version }),
          key: resetKey,
        }));
      }, () => mine.delete(id));
    }
  }, [first, last, resetKey, pages, version]);

  const rows: ReactNode[] = [];
  for (let index = first; index < Math.min(last, total); index += 1) {
    const item = items.get(Math.floor(index / PAGE))?.items[index % PAGE];
    rows.push(
      <div
        aria-posinset={index + 1}
        aria-setsize={total}
        className="long-row"
        key={item ? keyOf(item) : `waiting-${index}`}
        role="listitem"
        style={{ height: rowHeight, transform: `translateY(${index * rowHeight}px)` }}
      >
        {item ? drawRow(item) : <div aria-hidden="true" className="row waiting"><i /><i /></div>}
      </div>
    );
  }
  return (
    <div aria-label={label} className="long-list" ref={box} role="list" style={{ height: total * rowHeight }}>
      {rows}
    </div>
  );
}
