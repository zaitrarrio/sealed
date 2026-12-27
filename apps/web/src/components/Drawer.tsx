import { useId, useLayoutEffect, useRef, type ReactNode } from "react";

/** The modal dialog makes the underlying workspace inert, including for keyboard navigation. */
export function Drawer({ title, onClose, onBack, children }: {
  title: string; onClose: () => void; onBack?: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const trigger = document.activeElement;
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    heading.current?.focus();
    ref.current?.scrollTo(0, 0);
  }, [title]);
  return <dialog className="signal-drawer" ref={ref} aria-labelledby={id}
    onCancel={event => { event.preventDefault(); (onBack ?? onClose)(); }}
    onClick={event => { if (event.clientX < event.currentTarget.getBoundingClientRect().left && event.target === event.currentTarget) onClose(); }}>
    <header>
      {onBack && <button className="btn ghost" type="button" aria-label="Back" onClick={onBack}>←</button>}
      <h2 tabIndex={-1} id={id} ref={heading}>{title}</h2>
      <button type="button" className="btn ghost" aria-label="Close" onClick={onClose}>×</button>
    </header>
    <div className="stack-lg">{children}</div>
  </dialog>;
}
