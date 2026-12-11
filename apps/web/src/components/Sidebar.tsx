import { SidebarHeading } from "./SidebarChrome";
import { ChevronDown, ChevronRight, RotateCcw, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, useEffect, useState } from "react";
import { type Exchange, asked, dayLabel, laneCopy, laneOf, viewedExchange } from "../lib/model";
import { type AppState, store } from "../lib/store";
import { laneTone } from "../lib/terminals";
import type { ClosedLane, Lane } from "../lib/types";

/**
 * Flow's sidebar (architecture/web.md, "Sidebar"). With no lanes it lists the
 * main conversation's questions by day. With lanes open or recently closed,
 * today is grouped by conversation: Main, then each open lane, each group
 * foldable, then the closed lanes (folded), which can be read or opened again;
 * earlier days stay one flat list of main's questions.
 */
export function Sidebar({ app, open, conversation, selected, onClose, onOpen }: {
  app: AppState;
  open: boolean;
  conversation: string;
  selected: string | null;
  onClose: () => void;
  /** Show a conversation: its newest question (key null) or a chosen one. */
  onOpen: (conversation: string, key: string | null) => void;
}) {
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open, onClose]);
  const [folded, setFolded] = useState<Record<string, boolean>>({ closed: true });
  const fold = (id: string) => setFolded((f) => ({ ...f, [id]: !f[id] }));

  const lanes = app.model.live?.lanes ?? app.status?.lanes ?? [];
  const closed = (app.model.live?.closedLanes ?? app.status?.closedLanes ?? []).filter((c) => !lanes.some((l) => l.id === c.id));
  const grouped = lanes.length > 0 || closed.length > 0;
  const main = app.model.conversations.main ?? [];
  // Today's handed questions belong to their lane's group, or its closed lane's row; one whose lane shows neither stays in Main.
  // Earlier days keep main's whole list, each handed question marked with its lane.
  const inItsLane = (e: Exchange): boolean => {
    const went = laneOf(e);
    if (!went) return false;
    if (closed.some((c) => c.number === went.number)) return true;
    const open = lanes.find((l) => l.number === went.number);
    return !!open && !!laneCopy(app.model.conversations[open.id] ?? [], e);
  };
  const mainToday = main.filter((e) => dayLabel(e.at) === TODAY && !inItsLane(e));
  const earlier = grouped ? main.filter((e) => dayLabel(e.at) !== TODAY) : main;
  const questions = (conv: string, list: Exchange[]) => {
    const latest = latestOf(app, conv);
    return <Questions items={list} current={conversation === conv ? selected ?? latest : null} latest={latest} onChoose={(key) => onOpen(conv, key)} />;
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="sidebar-scrim" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <motion.nav id="flow-sidebar" className="sidebar app-sidebar" aria-label="Conversation" initial={{ x: -24, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: -24, opacity: 0 }} transition={{ duration: 0.22, ease: "easeOut" }}>
            <SidebarHeading sidebarId="flow-sidebar" onClose={onClose} />
            {grouped && (
              <section className="sidebar-section sidebar-questions" aria-label="Today, by conversation">
                <p className="sidebar-label">Today</p>
                <Group id="main" title="Main" folded={!!folded.main} onFold={() => fold("main")} current={conversation === "main"} onOpen={() => onOpen("main", null)}
                  mark={<span className="lane-dot" data-running={app.model.live?.busy ?? false} />} detail={app.model.live?.busy ? "working" : null}>
                  {mainToday.length ? questions("main", [...mainToday].reverse()) : <p className="sidebar-empty">Nothing asked here today.</p>}
                </Group>
                {lanes.map((lane) => {
                  const list = app.model.conversations[lane.id] ?? [];
                  return (
                    <Group key={lane.id} id={lane.id} title={`Lane ${lane.number}`} folded={!!folded[lane.id]} onFold={() => fold(lane.id)} current={conversation === lane.id} onOpen={() => onOpen(lane.id, null)}
                      mark={<LaneMark lane={lane} />} detail={laneState(lane)}
                      action={!lane.running && <button type="button" className="icon-button" aria-label={`Close lane ${lane.number}`} title="Close this lane (it moves to Closed lanes)" onClick={() => store.closeLane(lane.id)}><X aria-hidden /></button>}>
                      {list.length ? questions(lane.id, [...list].reverse()) : <p className="sidebar-empty">Nothing asked here yet.</p>}
                    </Group>
                  );
                })}
                {closed.length > 0 && (
                  <div className="sidebar-group sidebar-closed">
                    <button type="button" className="sidebar-closed-toggle" aria-expanded={!folded.closed} onClick={() => fold("closed")}>
                      {folded.closed ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />} Closed lanes ({closed.length})
                    </button>
                    {!folded.closed && closed.map((c) => <ClosedRow key={c.id} lane={c} current={conversation === c.id} onOpen={() => onOpen(c.id, null)} />)}
                  </div>
                )}
              </section>
            )}
            <section className="sidebar-section sidebar-questions" aria-label={grouped ? "Earlier" : "Questions"}>
              <p className="sidebar-label">{grouped ? "Earlier" : "Questions"}</p>
              {!earlier.length && !app.older.main && <p className="sidebar-empty">{grouped ? "Nothing from earlier days." : "Nothing asked here yet."}</p>}
              {byDay([...earlier].reverse()).map((g) => (
                <div key={g.day}>
                  <p className="sidebar-day">{g.day}</p>
                  {questions("main", g.items)}
                </div>
              ))}
              {app.older.main ? <button type="button" className="quiet-button" onClick={() => void store.loadOlder("main")}>Load earlier</button> : null}
            </section>
          </motion.nav>
        </>
      )}
    </AnimatePresence>
  );
}

const TODAY = "Today";

/** The question a conversation shows when none is chosen: main skips one handed whole to a lane. */
function latestOf(app: AppState, conversation: string): string | null {
  return viewedExchange(app.model.conversations[conversation] ?? [], null)?.key ?? null;
}

function laneState(lane: Lane): string {
  return lane.waitingForApproval ? "waiting for you" : lane.running ? "working" : "idle";
}

/** A lane's square in its tone, the one its chip and terminals share. */
export function LaneMark({ lane }: { lane: { number: number; running?: boolean; waitingForApproval?: boolean } }) {
  return <span className="lane-square" data-tone={laneTone(lane.number)} data-running={lane.running ?? false} data-waiting={lane.waitingForApproval ?? false} aria-hidden />;
}

/** One conversation's group: a fold, its name (which opens its newest question), its state, and its questions. */
function Group({ id, title, mark, detail, action, folded, current, onFold, onOpen, children }: {
  id: string; title: string; mark: ReactNode; detail: string | null; action?: ReactNode; folded: boolean; current: boolean; onFold: () => void; onOpen: () => void; children: ReactNode;
}) {
  return (
    <div className="sidebar-group" data-conversation={id}>
      <div className="sidebar-group-head" data-current={current}>
        <button type="button" className="icon-button sidebar-group-fold" aria-expanded={!folded} aria-label={`${folded ? "Show" : "Hide"} the questions of ${title}`} onClick={onFold}>
          {folded ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
        </button>
        <button type="button" className="sidebar-group-name" onClick={onOpen} title={`Open ${title}`}>
          {mark}<span>{title}</span>{detail && <small>{detail}</small>}
        </button>
        {action}
      </div>
      {!folded && <div className="sidebar-group-items">{children}</div>}
    </div>
  );
}

function ClosedRow({ lane, current, onOpen }: { lane: ClosedLane; current: boolean; onOpen: () => void }) {
  return (
    <div className="sidebar-lane sidebar-closed-lane">
      <button type="button" className="sidebar-item" data-current={current} onClick={onOpen} title={`Read lane ${lane.number}`}>
        <LaneMark lane={lane} /> Lane {lane.number}
        <small>{lane.task ?? "closed"}</small>
      </button>
      <button type="button" className="icon-button" aria-label={`Reopen lane ${lane.number}`} title="Open this lane again" onClick={() => { store.reopenLane(lane.id); onOpen(); }}><RotateCcw aria-hidden /></button>
    </div>
  );
}

function Questions({ items, current, latest, onChoose }: { items: Exchange[]; current: string | null; latest: string | null; onChoose: (key: string | null) => void }) {
  return (
    <>
      {items.map((e) => {
        // A question that went to a lane says so: choosing it opens it in that lane.
        const went = laneOf(e);
        return (
        <button key={e.key} type="button" className="sidebar-item question-item" data-current={current === e.key} onClick={() => onChoose(e.key === latest ? null : e.key)} title={went ? `Asked in Main, answered in lane ${went.number}` : undefined}>
          <span className="question-item-text">{e.message.trim() || imagesOnly(e.attachments.length)}</span>
          <span className="question-item-foot">
            <small>{went && <span className="question-item-lane"><LaneMark lane={{ number: went.number }} /> Lane {went.number}{e.route ? " · " : ""}</span>}{e.route ? e.route.task.title : e.question ? "question" : ""}{e.state === "working" || e.state === "sending" ? " · working" : e.state === "stopped" ? " · stopped" : ""}</small>
            <time dateTime={e.at}>{asked(e.at)}</time>
          </span>
        </button>
        );
      })}
    </>
  );
}

function byDay(exchanges: Exchange[]): { day: string; items: Exchange[] }[] {
  const groups: { day: string; items: Exchange[] }[] = [];
  for (const e of exchanges) {
    const d = dayLabel(e.at);
    if (groups.at(-1)?.day !== d) groups.push({ day: d, items: [] });
    groups.at(-1)!.items.push(e);
  }
  return groups;
}

/** How a message that is only images is listed. */
function imagesOnly(count: number): string {
  return count === 1 ? "An image" : `${count} images`;
}
