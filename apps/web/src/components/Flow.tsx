import { SessionContinuation } from "./SessionContinuation";
import { X } from "lucide-react";
import { LayoutGroup } from "motion/react";
import { type CSSProperties, type PointerEvent, type Dispatch, type SetStateAction, useEffect, useMemo, useRef, useState } from "react";
import { CONTINUE_MESSAGE, continueKeep, currentRoute, laneCopy, laneOf, orbDocked, orbState, viewedExchange } from "../lib/model";
import { useFollow } from "../lib/follow";
import { type AppState, store } from "../lib/store";
import type { Dock } from "../lib/terminals";
import type { KeepChoice } from "../lib/types";
import { AppHeader } from "./AppHeader";
import { AnswerView } from "./AnswerView";
import { redoOffer } from "./RedoMenu";
import { Composer } from "./Composer";
import { type Mode } from "./ModeSwitch";
import { Notices } from "./Notices";
import { Orb } from "./Orb";
import { QuestionCard } from "./QuestionCard";
import { Sidebar } from "./Sidebar";
import { StickyNotes } from "./StickyNotes";
import { Strands } from "./Strands";
import { strands } from "../lib/strands";
import { TerminalDock } from "./TerminalDock";

/**
 * Flow mode (architecture/web.md, "Flow mode"): one question and its answer on
 * an open canvas, the orb in the middle until the answer starts, the task and
 * goal notes beside it, and earlier questions in the sidebar.
 */
export interface FlowView {
  conversation: string;
  selected: string | null | undefined;
  following: string | null;
  sent: string | null;
  focused: number | null;
  /** A closed lane opened from the sidebar, kept so it still reads as closed once it leaves the recent closed lanes. */
  reading?: { id: string; number: number } | null;
}
export const emptyFlowView = (): FlowView => ({ conversation: "main", selected: undefined, following: null, sent: null, focused: null, reading: null });

export function Flow({ app, mode, dock, onMode, onSettings, view, setView }: { app: AppState; mode: Mode; dock: Dock; onMode: (mode: Mode) => void; onSettings: () => void; view: FlowView; setView: Dispatch<SetStateAction<FlowView>> }) {
  const { conversation, selected, following, sent } = view;
  const setConversation = (conversation: string) => setView(v => ({ ...v, conversation }));
  const setSelected = (selected: string | null) => setView(v => ({ ...v, selected }));
  const setFollowing = (following: string | null) => setView(v => ({ ...v, following }));
  const setSent = (sent: string | null) => setView(v => ({ ...v, sent }));
  const [sidebar, setSidebar] = useState(false);
  // "Keep my next message in this task", for the main conversation's next message only.
  const [keep, setKeep] = useState<KeepChoice | null>(null);
  useEffect(() => setKeep(null), [conversation]);
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);

  const lanes = app.model.live?.lanes ?? app.status?.lanes ?? [];
  const lane = lanes.find((l) => l.id === conversation) ?? null;
  const closedLanes = app.model.live?.closedLanes ?? app.status?.closedLanes ?? [];
  // A closed lane opened from the sidebar is read, not written to: messages go to main (web.md, "Sidebar").
  // One older than the recent closed lanes, or pushed out of them, is still closed, by the number it was opened with.
  const closedLane = lane ? null : closedLanes.find((l) => l.id === conversation) ?? (view.reading?.id === conversation ? view.reading : null);
  const board = strands(app.model).length > 0;
  // A lane that closed takes the canvas back to main. A lane the page follows into can be named by
  // its first activity before the live state lists it, so only a lane once listed and now gone counts as closed.
  const listed = useRef(new Set<string>());
  for (const l of lanes) listed.current.add(l.id);
  useEffect(() => {
    if (conversation !== "main" && app.model.live && !lane && listed.current.has(conversation)) setConversation("main");
  }, [conversation, lane, app.model.live]);
  // A message sent to a new lane, or sent while main worked, brings the lane it lands in onto the canvas once the server names it;
  // one that stays in main (its work begins there) is simply followed there.
  useEffect(() => {
    if (!following) return;
    const found = Object.entries(app.model.conversations).find(([id, list]) => id !== "main" && list.some((e) => e.sendId === following));
    if (found) {
      setConversation(found[0]);
      setSelected(null);
      setFollowing(null);
      return;
    }
    const inMain = (app.model.conversations.main ?? []).find((e) => e.sendId === following);
    if (inMain && (inMain.steps.length > 0 || inMain.answers.length > 0 || inMain.state === "done" || inMain.state === "failed")) setFollowing(null);
  }, [following, app.model.conversations]);

  useEffect(() => {
    if (!app.focusedRequest || app.focusedRequest.request === view.focused) return;
    const focus = app.focusedRequest;
    setView(v => ({ ...v, conversation: focus.conversation, selected: focus.key, sent: null, following: null, focused: focus.request }));
  }, [app.focusedRequest]);

  const list = app.model.conversations[conversation] ?? [];
  const pendingLane = following ? app.model.pending.find((e) => e.sendId === following) ?? null : null;
  // Keep the question just sent on the canvas while earlier queued work is saved and run.
  const waiting = sent ? list.find((e) => e.sendId === sent && !e.route && (e.state === "working" || e.state === "sending")) ?? null : null;
  // A question main handed to a lane, chosen from main's list, is shown in its lane: the lane's copy, or main's
  // (which carries the lane's answer) while the lane's history does not hold it.
  const asked = conversation !== "main" && selected ? (app.model.conversations.main ?? []).find((e) => e.key === selected) ?? null : null;
  const handed = asked && laneOf(asked)?.number === (lane ?? closedLane)?.number ? laneCopy(list, asked) ?? asked : null;
  const exchange = handed ?? viewedExchange(list, selected, pendingLane ?? waiting);
  const wentTo = conversation === "main" && exchange ? laneOf(exchange) : null;
  // Once live work appears on a fresh page, keep its completed answer in view too.
  useEffect(() => { if (selected === undefined && exchange) setSelected(null); }, [selected, exchange?.key]);
  // An approval belongs to the question whose turn asked (a standard-mode chat's is not this canvas's); one without a turn, to the newest question here.
  const latest = exchange !== null && (exchange === viewedExchange(list, null) || exchange === pendingLane);
  const approvals = exchange ? (app.model.live?.approvals ?? []).filter((a) => (a.turnId ? exchange.turns.includes(a.turnId) : latest && a.conversation === conversation)) : [];
  const state = orbState(exchange, approvals);
  const docked = orbDocked(state);

  // The notes follow the question on the canvas, or the newest routed one.
  const route = exchange ? exchange.route ?? currentRoute(list) : null;
  const goal = useMemo(() => (route ? app.goals.find((g) => g.number === route.goal.number) ?? null : null), [route, app.goals]);

  const priorStatuses = useRef(new Map<string, string>());
  useEffect(() => {
    const next = new Map<string, string>(app.goals.flatMap(g => g.tasks.map(t => [`${g.number}/${t.number}`, t.status] as const)));
    if (keep) {
      const key = `${keep.goal}/${keep.task}`;
      if (priorStatuses.current.get(key) === "open" && next.get(key) !== "open") setKeep(null);
    }
    priorStatuses.current = next;
  }, [app.goals]);

  const session = goal?.tasks.find(t => t.number === route?.task.number)?.sessions?.find(s => !s.closedAt);

  useEffect(() => dock.context(route?.goal.number, route?.task.number), [dock.context, route?.goal.number, route?.task.number]);

  // The newest work stays in view while it grows, unless the reader scrolls up or looks at an earlier question.
  const column = useRef<HTMLDivElement>(null);
  const pinned = useFollow(stage, column, !selected);
  // Braces matter: scrollTo returns a promise in newer browsers, and an effect may only return its cleanup.
  useEffect(() => {
    pinned.current = true;
    stage.current?.scrollTo({ top: 0, behavior: "instant" });
  }, [exchange?.key]);

  // A slight parallax: the planet and the dots drift against the pointer.
  const parallax = (e: PointerEvent<HTMLDivElement>) => {
    const el = root.current;
    if (!el || e.pointerType !== "mouse") return;
    el.style.setProperty("--mx", ((e.clientX / window.innerWidth) * 2 - 1).toFixed(3));
    el.style.setProperty("--my", ((e.clientY / window.innerHeight) * 2 - 1).toFixed(3));
  };

  return (
    // The terminal panel slides up over the canvas; the composer rises with it.
    <div className="flow" ref={root} onPointerMove={parallax} style={{ "--dock-h": dock.open ? `${dock.height}px` : "0px" } as CSSProperties}>
      <div className="flow-dots" aria-hidden />
      <LayoutGroup>
        <div className="planet-layer" aria-hidden={docked}>
          {!docked && <Orb state={state} docked={false} />}
        </div>

        <AppHeader app={app} mode={mode} dock={dock} sidebar={sidebar} sidebarId="flow-sidebar" onSidebar={() => setSidebar(!sidebar)} onMode={onMode} onSettings={onSettings} onApproval={(e) => { setConversation(e.conversation); setSelected(e.key); setFollowing(null); setSent(null); setSidebar(false); }}>
          {/* The board sits in the header's middle, clear of the notes; a lane viewed with nothing else beside main keeps the plain chip. */}
          {board ? (
            <Strands app={app} conversation={conversation} onOpen={(id) => { setConversation(id); setSelected(null); setFollowing(null); setSent(null); }} onTerminal={dock.select} />
          ) : conversation !== "main" && (
            <button type="button" className="chip lane-chip" onClick={() => { setConversation("main"); setSelected(null); }}>
              Lane {lane?.number ?? closedLane?.number}{closedLane ? " (closed)" : ""} <X aria-hidden />
            </button>
          )}
        </AppHeader>

        {!(exchange?.clarification && !exchange.route) && <StickyNotes goal={goal} taskNumber={route?.task.number ?? null} keep={conversation === "main" ? keep : null} onKeep={setKeep} />}

        <main className="flow-stage" ref={stage}>
          <div className="flow-column" ref={column}>
            {closedLane ? (
              <p className="history-notice">
                Lane {closedLane.number} is closed <button type="button" onClick={() => store.reopenLane(closedLane.id)}>Reopen it</button>
                <button type="button" onClick={() => { setConversation("main"); setSelected(null); }}>Back to Main</button>
              </p>
            ) : wentTo ? (
              <p className="history-notice">Answered in lane {wentTo.number}</p>
            ) : exchange && selected && !latest && (
              <p className="history-notice">
                An earlier question <button type="button" onClick={() => setSelected(null)}>Return to the latest</button>
              </p>
            )}
            {exchange && (
              <>
                {latest && session && session.sequence > 1 && <SessionContinuation sequence={session.sequence} handover={session.handover} />}
                <QuestionCard text={exchange.message} attachments={exchange.attachments} note={exchange.state === "working" || exchange.state === "sending" ? exchange.note : null} />
                <section className="answer" aria-live="polite">
                  <div className="answer-dock">{docked && <Orb state={state} docked />}</div>
                  <AnswerView key={exchange.key} exchange={exchange} approvals={approvals} redo={redoOffer(exchange, list, () => setSelected(null))} {...(latest ? { onContinue: () => { store.send(CONTINUE_MESSAGE, conversation, [], undefined, continueKeep(exchange, conversation, app.goals)); setSelected(null); } } : {})} />
                </section>
              </>
            )}
          </div>
        </main>
      </LayoutGroup>

      <Composer
        app={app}
        statusTarget={conversation === "main" && goal && !goal.general && route ? { goal: goal.number, task: route.task.number } : undefined}
        conversation={closedLane ? "main" : conversation}
        laneNumber={lane?.number ?? null}
        {...(closedLane ? { placeholder: `Lane ${closedLane.number} is closed. A message here goes to Main…` } : {})}
        onModel={onSettings}
        onSent={(id) => { if (closedLane) setConversation("main"); setSent(id); setSelected(null); setKeep(null); if ((closedLane || conversation === "main") && app.model.live?.busy) setFollowing(id); }}
        keep={conversation === "main" && keep ? { choice: keep, title: app.goals.find((g) => g.number === keep.goal)?.tasks.find((t) => t.number === keep.task)?.title ?? "this task" } : undefined}
        onUnkeep={() => setKeep(null)}
        onNewLane={(text, attachments) => {
          const id = store.sendToNewLane(text, attachments);
          if (id) setFollowing(id);
          return id;
        }}
      />

      <TerminalDock app={app} dock={dock} variant="overlay" onOwner={(t) => {
        const to = t.owner.strand === "main" ? "main" : t.owner.strand === "lane" && t.owner.lane?.open ? t.owner.lane.id : null;
        if (!to) return false;
        setConversation(to); setSelected(null); setFollowing(null); setSent(null);
        return true;
      }} />

      <Sidebar
        app={app}
        open={sidebar}
        conversation={conversation}
        selected={selected ?? null}
        onClose={() => setSidebar(false)}
        onOpen={(c, key) => {
          // A question main handed whole to a lane opens in that lane, wherever it is chosen, so it always shows its lane and whether it is closed.
          const chosen = c === "main" && key ? (app.model.conversations.main ?? []).find((e) => e.key === key) ?? null : null;
          const went = chosen ? laneOf(chosen) : null;
          const to = (went && (went.id ?? [...lanes, ...closedLanes].find((l) => l.number === went.number)?.id)) || c;
          const open = to === "main" || lanes.some((l) => l.id === to);
          // A closed lane chosen here stays on the canvas; its history is loaded on demand.
          if (!open) {
            listed.current.delete(to);
            void store.loadConversation(to);
          }
          const number = went?.number ?? closedLanes.find((l) => l.id === to)?.number;
          setView((v) => ({ ...v, conversation: to, selected: key, sent: null, following: null, reading: !open && number ? { id: to, number } : null }));
          setSidebar(false);
        }}
      />

      <Notices app={app} />
    </div>
  );
}
