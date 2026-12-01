import { Children, isValidElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";

/** What `onChange` receives: shaped like a native change event, so `e.target.value` keeps working. */
export interface SelectChange {
  target: { value: string };
}

interface Props {
  value: string | number;
  onChange: (e: SelectChange) => void;
  /** `<option value>label</option>` elements, as with a native `<select>` (arrays and fragments are fine). */
  children: ReactNode;
  className?: string;
  title?: string;
  disabled?: boolean;
  "aria-label"?: string;
}

interface Opt {
  value: string;
  label: ReactNode;
  text: string;
  disabled: boolean;
}

/** Flattens `<option>`s out of arrays and fragments. */
function options(children: ReactNode): Opt[] {
  const out: Opt[] = [];
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const el = c as ReactElement<{ value?: string | number; children?: ReactNode; disabled?: boolean }>;
    if (el.type === "option") {
      const label = el.props.children;
      const text = Children.toArray(label).filter((x) => typeof x === "string" || typeof x === "number").join("");
      out.push({ value: String(el.props.value ?? text), label, text, disabled: !!el.props.disabled });
    } else out.push(...options(el.props.children));
  });
  return out;
}

/**
 * Klipno's own dropdown: a drop-in for `<select>` (same `value` / `onChange` / `<option>` children).
 * The list floats in a portal so panels that clip their contents can't cut it off, opens upward when
 * there's no room below, and works from the keyboard (arrows, Enter, Escape, Home/End, type a letter).
 */
export function Select({ value, onChange, children, className = "", title, disabled, "aria-label": ariaLabel }: Props) {
  const opts = options(children);
  const current = opts.find((o) => o.value === String(value)) ?? opts[0];
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; up: boolean; maxH: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const show = () => {
    if (disabled || !opts.length) return;
    setActive(Math.max(0, opts.indexOf(current)));
    setOpen(true);
  };
  const close = (focus = true) => {
    setOpen(false);
    if (focus) btn.current?.focus();
  };
  const pick = (o: Opt | undefined) => {
    if (!o || o.disabled) return;
    if (o.value !== String(value)) onChange({ target: { value: o.value } });
    close();
  };

  // Place the list under the button (or above it, when the window ends first).
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 8;
    const above = r.top - 8;
    const up = below < 220 && above > below;
    setPos({ left: r.left, top: up ? r.top - 4 : r.bottom + 4, width: r.width, up, maxH: Math.min(320, Math.max(120, up ? above : below)) });
  }, [open]);

  // Close on a click outside, on scroll (the list would drift from its button) or resize.
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!btn.current?.contains(t) && !list.current?.contains(t)) close(false);
    };
    const away = (e: Event) => {
      if (!list.current?.contains(e.target as Node)) close(false);
    };
    window.addEventListener("mousedown", outside);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  }, [open]);

  // Keep the highlighted option in view.
  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const step = (from: number, dir: 1 | -1) => {
    for (let i = from + dir; i >= 0 && i < opts.length; i += dir) if (!opts[i].disabled) return i;
    return from;
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        show();
      }
      return;
    }
    const keys: Record<string, () => void> = {
      ArrowDown: () => setActive((a) => step(a, 1)),
      ArrowUp: () => setActive((a) => step(a, -1)),
      Home: () => setActive(step(-1, 1)),
      End: () => setActive(step(opts.length, -1)),
      Enter: () => pick(opts[active]),
      " ": () => pick(opts[active]),
      Escape: () => close(),
      Tab: () => close(false),
    };
    if (keys[e.key]) {
      if (e.key !== "Tab") e.preventDefault();
      e.stopPropagation(); // Escape here mustn't also close a dialog or the editor
      keys[e.key]();
    } else if (e.key.length === 1) {
      // Type-ahead: jump to the next option starting with that letter.
      const k = e.key.toLowerCase();
      const n = opts.length;
      for (let i = 1; i <= n; i++) {
        const j = (active + i) % n;
        if (!opts[j].disabled && opts[j].text.trim().toLowerCase().startsWith(k)) return setActive(j);
      }
    }
  };

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`select-btn ${open ? "open" : ""} ${className}`}
        title={title}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? close() : show())}
        onKeyDown={onKey}
      >
        <span className="select-value">{current?.label}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={list}
            className={`select-list ${pos.up ? "up" : ""}`}
            role="listbox"
            style={{ left: pos.left, minWidth: pos.width, maxHeight: pos.maxH, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
            onKeyDown={onKey}
          >
            {opts.map((o, i) => (
              <div
                key={o.value + i}
                role="option"
                aria-selected={o === current}
                aria-disabled={o.disabled}
                className={`select-opt ${o === current ? "on" : ""} ${i === active ? "active" : ""} ${o.disabled ? "disabled" : ""}`}
                onMouseEnter={() => !o.disabled && setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(o)}
              >
                <span>{o.label}</span>
                {o === current && <Icon name="check" size={14} />}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
