import { useEffect, useRef, useState } from "react";

/**
 * Shows a long list a page at a time: `step` items, then more each time the sentinel (put
 * after the list) scrolls near view. Big libraries stay fast because only what you scroll to is
 * drawn. Changing `resetKey` (a filter, a search) starts again from the first page.
 */
export function usePaged<T>(items: T[], step: number, resetKey: unknown) {
  const [n, setN] = useState(step);
  useEffect(() => setN(step), [resetKey, step]);
  const sentinel = useRef<HTMLDivElement>(null);
  const more = n < items.length;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !more) return;
    // Re-created after each page, so it keeps loading while the end is still in view.
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setN((v) => v + step), { rootMargin: "1000px" });
    io.observe(el);
    return () => io.disconnect();
  }, [n, more, step]);
  return { shown: more ? items.slice(0, n) : items, more, sentinel };
}
