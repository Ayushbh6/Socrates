import { ChevronDown, SquareTerminal, X } from "lucide-react";
import { type CSSProperties, type RefObject, useEffect, useRef, useState } from "react";
import { type Strand, strandTerminals, strands } from "../lib/strands";
import { type AppState, store } from "../lib/store";
import { Popover } from "./Popover";

/**
 * The board (architecture/web.md, "Strands"): one row under the header with
 * every strand of work beside the main conversation, each with its state, its
 * task and its latest step. Choosing one brings its question onto the canvas.
 * The row is empty, and not drawn, while main works alone. Main's chip stays
 * put at the start; lanes scroll beside it, and when they do not all fit, an
 * "All" menu at the end lists every strand, as the sidebar groups them.
 */
export function Strands({ app, conversation, onOpen, onTerminal }: { app: AppState; conversation: string; onOpen: (conversation: string) => void; /** Show a terminal in the panel. */ onTerminal?: (id: string) => void }) {
  const now = useClock(10_000);
  // General's chips are named by their question: its day task is the same for every one.
  const list = strands(app.model, now, (n) => app.goals.some((g) => g.number === n && g.general));
  const main = list.find((s) => s.conversation === "main") ?? null;
  const lanes = list.filter((s) => s !== main);
  const row = useRef<HTMLElement>(null);
  const edges = useOverflow(row, lanes.length, conversation);
  const [menu, setMenu] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  if (!list.length) return null;
  const chip = (s: Strand) => (
    <div key={s.conversation} className="strand" data-current={s.conversation === conversation} data-status={s.status} data-tone={s.tone}>
      <button type="button" className="strand-open" onClick={() => onOpen(s.conversation)} title={`${s.label}: ${s.message.trim() || s.title || ""}\n${line(s, now)}`}>
        <span className="lane-dot" data-running={s.running} data-waiting={s.waitingForApproval} />
        <span className="strand-body">
          <span className="strand-title">{s.title ?? (s.message.trim() || s.label)}</span>
          <small className="strand-step">{line(s, now)}</small>
        </span>
      </button>
      {onTerminal && <StrandTerminals strand={s} app={app} onTerminal={onTerminal} />}
      {s.closable && (
        <button type="button" className="icon-button strand-close" aria-label={`Close ${s.label}`} title="Close this lane" onClick={() => store.closeLane(s.conversation)}><X aria-hidden /></button>
      )}
    </div>
  );
  const hidden = edges.left || edges.right;
  return (
    <div className="strands-bar" data-crowded={list.length > CROWDED}>
      {main && <div className="strands-main">{chip(main)}</div>}
      {lanes.length > 0 && (
        <nav ref={row} className="strands" aria-label="Lanes at work" data-more-left={edges.left} data-more-right={edges.right}>
          {lanes.map(chip)}
        </nav>
      )}
      {hidden && (
        <button ref={more} type="button" className="strands-more" aria-expanded={menu} aria-label={`All ${list.length} conversations`} title="Every conversation at work" onClick={() => setMenu(!menu)}>
          All {list.length} <ChevronDown aria-hidden />
        </button>
      )}
      {hidden && menu && (
        <Popover onClose={() => setMenu(false)} className="strands-menu" align="right" anchor={more.current} style={menuPlace(more.current)} label="Every conversation at work">
          {list.map((s) => (
            <button key={s.conversation} type="button" className="menu-item strands-menu-item" role="menuitem" data-tone={s.tone} data-current={s.conversation === conversation} onClick={() => { setMenu(false); onOpen(s.conversation); }}>
              {s.tone === "main" ? <span className="lane-dot" data-running={s.running} data-waiting={s.waitingForApproval} /> : <span className="lane-square" data-running={s.running} aria-hidden />}
              <span className="menu-text"><strong>{s.label}{(s.title ?? s.message.trim()) ? ` · ${s.title ?? s.message.trim()}` : ""}</strong><small>{line(s, now)}</small></span>
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}

/** Under the "All" button, its right edge on the button's. */
function menuPlace(anchor: HTMLElement | null): CSSProperties {
  const box = anchor?.getBoundingClientRect();
  return box ? { position: "fixed", top: box.bottom + 6, right: Math.max(8, window.innerWidth - box.right), zIndex: 80 } : {};
}

/** Past this many chips the row is crowded: each chip shows its task only, with its step in its tooltip. */
const CROWDED = 3;

/**
 * Keeps every chip reachable when the row is wider than the header: a wheel
 * scrolls it sideways, the chip being viewed is scrolled into sight, and the
 * row says on which side more chips are hidden (drawn as a fade).
 */
function useOverflow(row: RefObject<HTMLElement | null>, count: number, current: string): { left: boolean; right: boolean } {
  const [edges, setEdges] = useState({ left: false, right: false });
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const measure = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    };
    const wheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    el.addEventListener("scroll", measure, { passive: true });
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize.disconnect();
      el.removeEventListener("scroll", measure);
      el.removeEventListener("wheel", wheel);
    };
  }, [row, count]);
  useEffect(() => {
    const chip = row.current?.querySelector<HTMLElement>('.strand[data-current="true"]');
    chip?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [row, current, count]);
  return edges;
}

/** How many terminals the strand has running, in its colour; it opens the first in the panel. */
function StrandTerminals({ strand, app, onTerminal }: { strand: Strand; app: AppState; onTerminal: (id: string) => void }) {
  const mine = strandTerminals(strand, app.terminals ?? []);
  if (!mine.length) return null;
  const label = `${mine.length} terminal${mine.length === 1 ? "" : "s"} running from ${strand.label === "Main" ? "the main conversation" : strand.label.toLowerCase()}: ${mine.map((t) => t.name).join(", ")}`;
  return (
    <button type="button" className="strand-terminals" onClick={() => onTerminal(mine[0]!.id)} aria-label={`${label}. Show in the terminal panel`} title={label}>
      <SquareTerminal aria-hidden />{mine.length}
    </button>
  );
}

/** "Reading hero.css · 2m", "Waiting for your approval", "Done 3m ago", "Stopped". */
export function line(s: Strand, now: number): string {
  const age = elapsed(now - Date.parse(s.at));
  if (s.status === "waiting") return s.step ? `Waiting for your approval · ${s.step}` : "Waiting for your approval";
  if (s.status === "working") return `${s.step ?? "Working"}${age ? ` · ${age}` : ""}`;
  if (s.status === "done") return age ? `Done ${age} ago` : "Done";
  return age ? `Stopped ${age} ago` : "Stopped";
}

function elapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 5_000) return "";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.floor(ms / 1000)}s`;
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function useClock(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
