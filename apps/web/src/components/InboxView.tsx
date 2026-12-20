import { useRef, useState, type ReactNode } from "react";
import "../styles/inbox.css";

/** Only presentation is shared. Each client supplies its own data and permitted actions. */
export interface InboxRow {
  key: string;
  title: string;
  context: string;
  status: string;
  tone: "ready" | "attention" | "blocked" | "quiet";
  at?: number;
  testId?: string;
}
interface InboxFilter<T> { label: string; matches: (row: T) => boolean }

const pageSize = 24;
const date = (at: number) => new Date(at).toLocaleString();
function age(at: number) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 0) return date(at);
  if (minutes < 1) return "Now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function InboxView<T extends InboxRow>({ description, items, filters, tools, detail, empty, children }: {
  description: ReactNode;
  items: T[];
  filters: InboxFilter<T>[];
  tools?: ReactNode;
  detail: (item: T, follow: () => void) => ReactNode;
  empty: ReactNode;
  children?: ReactNode;
}) {
  const [filter, setFilter] = useState(0);
  const [selected, select] = useState<string>();
  const [limit, setLimit] = useState(pageSize);
  const panel = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const choices = [{ label: "All", matches: () => true }, ...filters];
  const visible = items.filter(choices[filter]!.matches);
  // A click pins one identity. Never keep the previous detail or silently substitute
  // another action after a filter change, expiry, dismissal or revision.
  const current = selected ? visible.find(item => item.key === selected) : visible[0];
  const count = Math.max(limit, current ? visible.indexOf(current) + 1 : 0);
  function chooseFilter(index: number) {
    setFilter(index);
    select(undefined);
    setLimit(pageSize);
  }
  return <div className="inbox-view">
    <div className="iq-heading">
      <div><h1>Inbox</h1><p>{description}</p></div>
      <div className="iq-filters" role="group" aria-label="Filter inbox">
        {choices.map(({ label, matches }, index) =>
          <button type="button" key={label} aria-pressed={index === filter} onClick={() => chooseFilter(index)}>
            {label} ({items.filter(matches).length})
          </button>)}
      </div>
    </div>
    {tools}
    {visible.length > 0 ? <div className="iq-grid">
      <div className="iq-list" ref={list} role="group" aria-label="Inbox items">
        {visible.slice(0, count).map(item =>
          <button key={item.key} type="button" className="iq-item" data-tone={item.tone} data-testid={item.testId}
            aria-pressed={item === current} aria-controls="inbox-detail" onClick={() => {
              select(item.key);
              requestAnimationFrame(() => {
                panel.current?.focus({ preventScroll: true });
                panel.current?.scrollIntoView({ block: "nearest" });
              });
            }}>
            <span className="iq-item-title"><strong>{item.title}</strong>
              {item.at !== undefined && <time title={date(item.at)} aria-label={date(item.at)}>{age(item.at)}</time>}
            </span>
            <span className="iq-context">{item.context}</span>
            <span className="iq-status">{item.status}</span>
          </button>)}
        {visible.length > count && <button className="iq-more" type="button" onClick={() => setLimit(count + pageSize)}>
          Show more ({visible.length - count} left)
        </button>}
      </div>
      <section id="inbox-detail" className="iq-detail" tabIndex={-1} ref={panel} aria-label="Selected item">
        <button type="button" className="iq-back" onClick={() => {
          const buttons = list.current?.querySelectorAll<HTMLButtonElement>(".iq-item");
          buttons?.[current ? visible.indexOf(current) : 0]?.focus();
        }}>↑ Back to list</button>
        {current ? <div key={current.key} className="iq-content" data-tone={current.tone}>
          <div className="iq-summary">
            <span className="iq-status">{current.status}</span>
            <h2>{current.title}</h2>
            <p>{current.context}</p>
          </div>
          {detail(current, () => {
            // A stored delivery leaves Needs action as soon as verification starts.
            // Pin it in All so progress and the permitted save controls stay visible.
            chooseFilter(0);
            select(current.key);
          })}
        </div> : <p role="status">This item is no longer in this view. Select another item.</p>}
      </section>
    </div> : <div className="iq-empty">
      {filter === 0 ? empty : <>
        <p role="status">No items match this filter.</p>
        <button type="button" className="iq-more" onClick={() => chooseFilter(0)}>Show all items</button>
      </>}
    </div>}
    {children}
  </div>;
}

export function InboxFacts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="iq-facts">{rows.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function InboxSteps({ steps }: { steps: [string, string][] }) {
  return <ol aria-label="Progress" className="iq-steps">{steps.map(([step, state], i) =>
    <li key={step}><strong>{i + 1}. {step}</strong><span>{state}</span></li>)}</ol>;
}
