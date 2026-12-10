import { X } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { useDialog } from "../lib/dialog";
import { type AppState, store } from "../lib/store";
import { EFFORT_LABELS, PROVIDER_LABELS, effortLabel } from "../lib/models";
import type { Effort, Embeddings, ListedModel, MemoryKind, MemoryView, ModelChoice, ModelInUse, Provider, WorkMemoryGoalView, WorkMemoryPart } from "../lib/types";
import { AccessControls } from "./AccessMenu";
import { type ThemeChoice, setThemeChoice, useTheme } from "../lib/theme";
import { Section, useSave } from "./settings-kit";
import { SkillsAndMcp } from "./SkillsAndMcp";

const EMBEDDERS: Embeddings["provider"][] = ["ollama", "openrouter", "openai", "custom"];

/** Everything the user chooses (architecture/web.md, "Settings"). Model, key and memory changes restart Socrates, so they wait until it is idle. */
export function SettingsDialog({ app, onClose }: { app: AppState; onClose: () => void }) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const modal = useRef<HTMLDivElement>(null);
  useDialog(modal, onClose, !!app.settings && !!app.status);
  useEffect(() => {
    api.providers().then(setProviders, () => {});
  }, []);
  if (!app.settings || !app.status) return null;
  return createPortal(
    <div className="modal-scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={modal} tabIndex={-1} className="modal settings" role="dialog" aria-modal="true" aria-label="Settings">
        <div className="modal-head">
          <strong>Settings</strong>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close"><X aria-hidden /></button>
        </div>
        <Appearance />
        <Models app={app} providers={providers} />
        <ContextLimit app={app} />
        <OllamaSection app={app} />
        <ChatNames app={app} providers={providers} />
        <VoiceSection app={app} />
        <Keys providers={providers} />
        <SkillsAndMcp />
        <MemorySection app={app} />
        <MemorySearch app={app} />
        <TaskArchiveSettings app={app} />
        <TimeZone app={app} />
        <Section title="Where Socrates works">
          <AccessControls app={app} approvals />
        </Section>
      </div>
    </div>,
    document.body,
  );
}

const THEMES: { id: ThemeChoice; label: string }[] = [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }, { id: "system", label: "Match system" }];

/** Light, dark or the system's; kept in this browser and applied at once. */
function Appearance() {
  const { choice } = useTheme();
  return (
    <Section title="Appearance">
      <div className="segmented" role="radiogroup" aria-label="Theme">
        {THEMES.map((t) => <button key={t.id} type="button" role="radio" aria-checked={choice === t.id} data-on={choice === t.id} onClick={() => setThemeChoice(t.id)}>{t.label}</button>)}
      </div>
    </Section>
  );
}

const VOICE_MODELS = [
  { id: "mistralai/voxtral-small-24b-2507-stt", label: "Voxtral Small (Mistral)" },
  { id: "meta/muse-voice-transcribe-1.0", label: "Muse Voice Transcribe (Meta)" },
];

/** Which OpenRouter model hears the microphone, and in which language. Applies to the next recording. */
function VoiceSection({ app }: { app: AppState }) {
  const saved = app.settings!.voice ?? { model: VOICE_MODELS[0]!.id, language: null };
  const [model, setModel] = useState(saved.model);
  const [language, setLanguage] = useState(saved.language ?? "");
  const listed = VOICE_MODELS.some((m) => m.id === model);
  const { busy, save, feedback } = useSave();
  const ready = app.status!.voice?.ready ?? false;
  return (
    <Section title="Voice">
      <p className="settings-hint">
        The microphone beside Send turns what you say into text through OpenRouter (about a third of a cent a minute). The recording is sent once and not kept.
        {!ready ? " It needs an OpenRouter key." : ""}
      </p>
      <div className="field-row">
        <span className="field-label">Model</span>
        <select value={listed ? model : ""} onChange={(e) => setModel(e.target.value || model)} aria-label="Transcription model">
          {VOICE_MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          <option value="">Another OpenRouter model…</option>
        </select>
        <input value={model} onChange={(e) => setModel(e.target.value)} aria-label="Transcription model id" spellCheck={false} />
      </div>
      <div className="field-row">
        <span className="field-label">Language</span>
        <input value={language} maxLength={2} placeholder="Detected from what you say; or a code such as en, de" onChange={(e) => setLanguage(e.target.value.toLowerCase())} aria-label="Language" spellCheck={false} />
      </div>
      <div className="settings-actions">
        {feedback}
        <button type="button" className="solid-button" disabled={busy || !model.trim() || (language !== "" && !/^[a-z]{2}$/.test(language))} onClick={() => save(() => store.saveSettings({ voice: { model: model.trim(), language: language || null } }))}>Save</button>
      </div>
    </Section>
  );
}

function TaskArchiveSettings({ app }: { app: AppState }) {
  const saved = app.settings?.inactiveTaskMonths === undefined ? 12 : app.settings.inactiveTaskMonths;
  const [months, setMonths] = useState(saved ?? 12);
  const [enabled, setEnabled] = useState(saved !== null);
  const { busy, save, feedback } = useSave();
  return <Section title="Inactive tasks">
    <p className="settings-hint">Archive tasks after this long without conversation or a status change. History is kept; archiving does not mark work completed. Restore a task from Archived to use it again.</p>
    <label className="archive-enabled"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />Automatically archive inactive tasks</label>
    <div className="archive-period">
      <input aria-label="Inactivity period" type="range" min="1" max="24" step="1" value={months} disabled={!enabled || busy} onChange={e => setMonths(Number(e.target.value))} />
      <label><input aria-label="Inactive months" type="number" min="1" max="24" value={months} disabled={!enabled || busy} onChange={e => setMonths(Number(e.target.value))} /> months</label>
    </div>
    <p className="settings-hint">Default: 12 months. Checks run on startup and hourly; saving a shorter period can archive older tasks immediately.</p>
    <div className="settings-actions">{feedback}<button type="button" className="solid-button" disabled={busy || !Number.isInteger(months) || months < 1 || months > 24} onClick={() => save(() => store.saveSettings({ inactiveTaskMonths: enabled ? months : null }))}>Save inactivity period</button></div>
  </Section>;
}

/** A provider's chat models, to suggest while typing; none while loading or when they cannot be listed. */
function useModelList(provider: string | undefined): ListedModel[] {
  const [models, setModels] = useState<ListedModel[]>([]);
  useEffect(() => {
    setModels([]);
    if (!provider) return;
    let current = true;
    api.models(provider).then((list) => current && setModels(list), () => {});
    return () => { current = false; };
  }, [provider]);
  return models;
}

function Models({ app, providers }: { app: AppState; providers: Provider[] }) {
  const [chat, setChat] = useState<ModelChoice | null>(app.settings!.chat);
  const [router, setRouter] = useState<ModelChoice | null>(app.settings!.router ?? (app.status!.models.router ? { provider: app.status!.models.router.provider, model: app.status!.models.router.model, effort: app.status!.models.router.effort?.current ?? null } : null));
  const [compactor, setCompactor] = useState<ModelChoice | null>(app.settings!.compactor);
  const { busy, save, feedback } = useSave();
  const inUse = app.status!.models;
  const chatModels = useModelList(chat?.provider);
  const routerModels = useModelList(router?.provider);
  const compactorModels = useModelList(compactor?.provider);
  const pick = (value: string, kind: "main" | "router", set: (c: ModelChoice | null) => void) => {
    const provider = providers.find((p) => p.name === value);
    set(provider ? { provider: provider.name, model: provider[kind] } : null);
  };
  // A chat model keeps its thinking level only while it stays the same model.
  const typed = (choice: ModelChoice, model: string): ModelChoice =>
    choice.effort === undefined ? { ...choice, model } : { ...choice, model, effort: model === choice.model ? choice.effort : null };
  const row = (label: string, choice: ModelChoice | null, kind: "main" | "router", set: (c: ModelChoice | null) => void, auto: string, listed: ListedModel[]) => (
    <div className="field-row">
      <span className="field-label">{label}</span>
      <select value={choice?.provider ?? ""} onChange={(e) => pick(e.target.value, kind, set)} aria-label={`${label} provider`}>
        <option value="">{auto}</option>
        {providers.map((p) => <option key={p.name} value={p.name}>{PROVIDER_LABELS[p.name] ?? p.name}</option>)}
      </select>
      <input value={choice?.model ?? ""} disabled={!choice} placeholder={choice?.provider === "ollama" ? "one of your Ollama models" : "the provider's default"} onChange={(e) => choice && set(typed(choice, e.target.value))} aria-label={`${label} model`} spellCheck={false} list={`models-${label}`} />
      <datalist id={`models-${label}`}>{listed.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</datalist>
    </div>
  );
  return (
    <Section title="Models">
      <p className="settings-hint">
        In use: {inUse.chat ? `${inUse.chat.provider} · ${inUse.chat.model}` : "none yet"}{inUse.chat?.source === "detected" ? " (picked from your keys)" : ""}
        {inUse.router ? `; routing with ${inUse.router.model}` : ""}
        {inUse.compactor ? `; compaction with ${inUse.compactor.model}` : ""}.
      </p>
      {row("Chat", chat, "main", setChat, "Automatic: the first provider with a key", chatModels)}
      {row("Routing", router, "router", setRouter, "Automatic: GPT-6 Luna on OpenRouter, else the chat provider's router model", routerModels)}
      <RouterThinking choice={router} inUse={inUse.router} onChange={setRouter} />
      {row("Compaction", compactor, "main", setCompactor, "Automatic: the chat model", compactorModels)}
      <p className="settings-hint">Compaction is the call that summarizes an old part of a long task so the work can go on. It copies the user's open requests word for word, so a strong model suits it; by default it is the chat model.</p>
      <div className="settings-actions">
        {feedback}
        <button type="button" className="solid-button" disabled={busy || !!(chat && !chat.model.trim()) || !!(router && !router.model.trim()) || !!(compactor && !compactor.model.trim())} onClick={() => save(() => store.saveSettings({ chat, router, compactor }))}>Save models</button>
      </div>
    </Section>
  );
}

/** The context limits offered at a click, in tokens; any other value can be typed. */
const CONTEXT_PRESETS = [64_000, 96_000, 128_000, 180_000, 256_000, 400_000, 1_000_000];
const DEFAULT_CONTEXT = 180_000;
const MIN_CONTEXT = 40_000;
const MAX_CONTEXT = 1_000_000;
const kTokens = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1_000)}K`);

/**
 * The largest request Socrates sends (agent-harness.md, "Context limit").
 * Compaction keeps its shape at any size: it starts at 8/9 of the limit and
 * compacts to about 4/9 of it, as 160K and 80K do at the default 180K.
 */
function ContextLimit({ app }: { app: AppState }) {
  const saved = app.settings?.contextTokens ?? DEFAULT_CONTEXT;
  const [thousands, setThousands] = useState(Math.round(saved / 1_000));
  const { busy, save, feedback } = useSave();
  const value = thousands * 1_000;
  const valid = Number.isInteger(thousands) && value >= MIN_CONTEXT && value <= MAX_CONTEXT;
  const ollama = app.status?.models.chat?.provider === "ollama";
  return <Section title="Context limit">
    <p className="settings-hint">The largest request Socrates sends a model. When a long task's request reaches {kTokens(Math.round(value * 8 / 9))}, Socrates compacts it to about {kTokens(Math.round(value * 4 / 9))}, and every part of compaction scales with the limit. Default: 180K.</p>
    <div className="context-presets" role="group" aria-label="Context limit presets">
      {CONTEXT_PRESETS.map((n) => <button key={n} type="button" className="chip" data-on={value === n} disabled={busy} onClick={() => setThousands(n / 1_000)}>{kTokens(n)}{n === DEFAULT_CONTEXT ? " (default)" : ""}</button>)}
      <label className="context-custom"><input type="number" aria-label="Context limit in thousands of tokens" min={MIN_CONTEXT / 1_000} max={MAX_CONTEXT / 1_000} step={1} value={thousands} disabled={busy} onChange={(e) => setThousands(Number(e.target.value))} />K tokens</label>
    </div>
    <p className="settings-hint">{ollama ? "Your chat model runs on Ollama: it is loaded with this much context plus 16K for its reply, so choose what fits the machine's memory (about 80K on a 64 GB Mac)." : "Lower it for a model with a small context, such as a local Ollama model; raise it for a model that holds more."} From 40K to 1M; saving restarts the models once Socrates is idle.</p>
    <div className="settings-actions">{feedback}<button type="button" className="solid-button" disabled={busy || !valid || value === saved} onClick={() => save(() => store.saveSettings({ contextTokens: value }))}>Save context limit</button></div>
  </Section>;
}

/**
 * A local Ollama (agent-harness.md, "Ollama"): where it listens, and which of
 * its models can chat with tools. An SSH or other tunnel to another
 * machine's Ollama is a local port like any other.
 */
function OllamaSection({ app }: { app: AppState }) {
  const saved = app.settings?.ollama?.url ?? "http://127.0.0.1:11434";
  const [url, setUrl] = useState(saved);
  const [found, setFound] = useState<{ models?: ListedModel[]; error?: string } | null>(null);
  const { busy, save, feedback } = useSave();
  const check = () => {
    setFound(null);
    api.models("ollama").then((models) => setFound({ models }), (e) => setFound({ error: e instanceof Error ? e.message : String(e) }));
  };
  return <Section title="Ollama">
    <p className="settings-hint">Run local models through Ollama: choose one as the chat model above or in the composer's model menu. A tunnel to another machine's Ollama works too: give its local port.</p>
    <div className="field-row">
      <span className="field-label">Address</span>
      <input value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Ollama address" spellCheck={false} placeholder="http://127.0.0.1:11434" />
      <button type="button" className="quiet-button" disabled={busy || url.trim() !== saved} onClick={check}>Check</button>
    </div>
    {found?.error && <p className="setup-error" role="alert">{found.error}</p>}
    {found?.models && <p className="settings-hint">{found.models.length ? `Chat models with tools: ${found.models.map((m) => m.id).join(", ")}.` : "Ollama answers, but has no model that can chat with tools."}</p>}
    <div className="settings-actions">{feedback}<button type="button" className="solid-button" disabled={busy || !url.trim() || url.trim() === saved} onClick={() => save(async () => { await store.saveSettings({ ollama: { url: url.trim() } }); check(); })}>Save address</button></div>
  </Section>;
}

/** Query the selected model, so levels from a previous selection cannot leak into the next. */
function RouterThinking({ choice, inUse, onChange }: { choice: ModelChoice | null; inUse: ModelInUse | null; onChange: (c: ModelChoice) => void }) {
  const provider = choice?.provider ?? inUse?.provider;
  const model = choice?.model ?? inUse?.model;
  const key = `${provider}:${model}`;
  const [loaded, setLoaded] = useState<{ key: string; levels: Effort[]; error?: string } | null>(null);
  useEffect(() => {
    if (!provider || !model) return;
    let alive = true;
    const timer = setTimeout(() => {
      api.modelEfforts(provider, model).then(result => alive && setLoaded({ key, levels: result.levels }),
        () => alive && setLoaded({ key, levels: [], error: "Could not load thinking levels. Try selecting the model again." }));
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [provider, model, key]);
  const same = provider === inUse?.provider && model === inUse?.model;
  const levels = loaded?.key === key ? loaded.levels : same ? inUse?.effort?.levels ?? [] : [];
  return <div className="field-row routing-thinking">
    <label htmlFor="router-thinking" className="field-label">Routing thinking</label>
    <select id="router-thinking" disabled={!provider || !model || !levels.length} value={choice ? choice.effort ?? "" : inUse?.effort?.current ?? ""}
      onChange={e => provider && model && onChange({ provider, model, effort: e.target.value as Effort || null })}>
      <option value="">Model default</option>
      {levels.map(level => <option key={level} value={level}>{effortLabel(provider, level)}</option>)}
    </select>
    <span className="settings-hint">{loaded?.key === key && loaded.error ? loaded.error : !levels.length ? loaded?.key === key ? "No thinking levels reported for this model." : "Loading thinking levels…" : "Applies to the router independently of the chat model."}</span>
  </div>;
}

/** OpenRouter's default namer: an instruct model with no thinking mode (apps/server/src/titles.ts, DEFAULT_TITLER). */
const QWEN_NAMER = "qwen/qwen3-30b-a3b-instruct-2507";

/**
 * The model that names standard-mode chats after their first answer. It is
 * used outside the work itself, so a change applies at once, even while
 * Socrates works.
 */
function ChatNames({ app, providers }: { app: AppState; providers: Provider[] }) {
  const [titler, setTitler] = useState<ModelChoice | null>(app.settings!.titler ?? null);
  const { busy, save, feedback } = useSave();
  const listed = useModelList(titler?.provider);
  const inUse = app.status!.models.titler;
  return (
    <Section title="Chat names">
      <p className="settings-hint">
        After a new chat's first answer, this model gives it a short name. A small, fast model that doesn't think suits it best; automatic is Qwen3 30B Instruct on OpenRouter, or the routing model without an OpenRouter key.
        {inUse ? ` In use: ${inUse.provider} · ${inUse.model}.` : ""}
      </p>
      <div className="field-row">
        <span className="field-label">Names</span>
        <select value={titler?.provider ?? ""} onChange={(e) => { const p = providers.find((x) => x.name === e.target.value); setTitler(p ? { provider: p.name, model: p.name === "openrouter" ? QWEN_NAMER : p.router } : null); }} aria-label="Chat names provider">
          <option value="">Automatic</option>
          {providers.map((p) => <option key={p.name} value={p.name}>{PROVIDER_LABELS[p.name] ?? p.name}</option>)}
        </select>
        <input value={titler?.model ?? ""} disabled={!titler} placeholder="the provider's default" onChange={(e) => titler && setTitler({ ...titler, model: e.target.value })} aria-label="Chat names model" spellCheck={false} list="models-chat-names" />
        <datalist id="models-chat-names">{listed.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</datalist>
      </div>
      <div className="settings-actions">
        {feedback}
        <button type="button" className="solid-button" disabled={busy || !!(titler && !titler.model.trim())} onClick={() => save(() => store.saveSettings({ titler }))}>Save</button>
      </div>
    </Section>
  );
}

function Keys({ providers }: { providers: Provider[] }) {
  const [keys, setKeys] = useState<Record<string, boolean>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const { busy, save, feedback } = useSave();
  useEffect(() => {
    api.keys().then(setKeys, () => {});
  }, []);
  const owner = (name: string) => providers.find((p) => p.keys.includes(name));
  const change = (name: string, value: string | null) =>
    save(async () => {
      await store.saveKey(name, value);
      setValues({ ...values, [name]: "" });
      setKeys(await api.keys());
    });
  return (
    <Section title="API keys">
      <p className="settings-hint">Keys stay on this computer, in Socrates' own folder, and are never shown again.</p>
      {Object.entries(keys).map(([name, set]) => (
        <form
          key={name}
          className="field-row"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (values[name]?.trim()) void change(name, values[name]!.trim());
          }}
        >
          <span className="field-label" title={name}>
            <span className="key-dot" data-set={set} /> {owner(name) ? PROVIDER_LABELS[owner(name)!.name] ?? name : "Memory search"}
            <small>{name}</small>
          </span>
          <input type="password" autoComplete="off" placeholder={set ? "Set: type to replace" : "Not set"} value={values[name] ?? ""} onChange={(e) => setValues({ ...values, [name]: e.target.value })} aria-label={name} />
          <button type="submit" className="quiet-button" disabled={busy || !values[name]?.trim()}>Save</button>
          {set && <button type="button" className="quiet-button" disabled={busy} onClick={() => void change(name, null)}>Remove</button>}
        </form>
      ))}
      <div className="settings-actions">{feedback}</div>
    </Section>
  );
}

/** The two levels of memory that apply in every project, in the order they are shown; each is also a file in the data folder. */
const EVERYWHERE: { kind: MemoryKind; title: string; hint: string }[] = [
  { kind: "about", title: "About you", hint: "Who you are. Used in every project · memory/you.md" },
  { kind: "knowledge", title: "Facts and decisions", hint: "Recalled when a message bears on them · memory/you.md" },
  { kind: "preference", title: "How you like to work", hint: "Used in every project · memory/preferences.md" },
];

/**
 * What Socrates remembers, in three levels (architecture/web.md, "Memory"):
 * who the user is, how they like to work in every project, and each
 * project's own memory (its rules, then its notes by task), used in that
 * project only. The switches, and edit, forget and add. Changes apply from
 * the next message, without a restart.
 */
function MemorySection({ app }: { app: AppState }) {
  const [list, setList] = useState<MemoryView[] | null>(null);
  const [goals, setGoals] = useState<WorkMemoryGoalView[] | null>(null);
  const [editing, setEditing] = useState<{ number: number; text: string } | null>(null);
  const [draft, setDraft] = useState<{ text: string; where: string }>({ text: "", where: "preference" });
  const { busy, save, feedback } = useSave();
  const reload = async () => setList(await api.memories());
  useEffect(() => {
    api.memories().then(setList, () => setList([]));
    api.workMemory().then(setGoals, () => setGoals([]));
  }, []);
  const switches = app.settings!.memory;
  const toggle = (key: "save" | "use" | "decider", on: boolean) => save(() => store.saveSettings({ memory: { [key]: on } }));
  const where = (m: MemoryView) => [
    m.alwaysOn ? (m.goal ? "Always on in this project" : "Always on") : m.kind === "knowledge" ? "Recalled when relevant" : "Recalled when relevant: no room left to keep it always on",
    m.uses ? `shown to Socrates ${m.uses === 1 ? "once" : m.uses === 2 ? "twice" : `${m.uses} times`}` : null,
    m.source ? `from ${m.source.goal.title} / ${m.source.task.title}, ${new Date(m.source.at).toLocaleDateString(undefined, { day: "numeric", month: "short" })}` : m.by === "user" ? "added by you" : "from earlier conversations",
  ].filter(Boolean).join(" · ");
  const entries = (items: MemoryView[]) => (
    <ul className="memory-list">
      {items.map((m) => (
        <li key={m.number}>
          {editing?.number === m.number ? (
            <form className="field-row" onSubmit={(e: FormEvent) => { e.preventDefault(); void save(async () => { await api.editMemory(m.number, { text: editing.text }); setEditing(null); await reload(); }); }}>
              <input value={editing.text} maxLength={280} onChange={(e) => setEditing({ ...editing, text: e.target.value })} aria-label="Memory" autoFocus />
              <button type="submit" className="quiet-button" disabled={busy || !editing.text.trim()}>Save</button>
              <button type="button" className="quiet-button" onClick={() => setEditing(null)}>Cancel</button>
            </form>
          ) : (
            <>
              <span className="memory-text">{m.text}</span>
              <span className="memory-meta">{where(m)}</span>
              <span className="memory-actions">
                <button type="button" className="quiet-button" onClick={() => setEditing({ number: m.number, text: m.text })}>Edit</button>
                <button type="button" className="quiet-button" disabled={busy} onClick={() => void save(async () => { await api.forgetMemory(m.number); await reload(); })}>Forget</button>
              </span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
  const everywhere = (list ?? []).filter((m) => !m.goal);
  const rules = (list ?? []).filter((m) => m.goal);
  const projects = app.goals.filter((g) => !g.general);
  const removeNote = (goal: number, part: "goal" | number) => (name: string) => void save(async () => { await api.removeWorkTopic(goal, part, name); setGoals(await api.workMemory()); });
  // Every project that holds a rule or a note, newest notes first, then those with rules only.
  const shown = [
    ...(goals ?? []).map((g) => ({ goal: g.goal, notes: g as WorkMemoryGoalView | null })),
    ...[...new Map(rules.filter((m) => !(goals ?? []).some((g) => g.goal.number === m.goal!.number)).map((m) => [m.goal!.number, m.goal!])).values()].map((goal) => ({ goal: { ...goal, general: false }, notes: null })),
  ];
  const add = (e: FormEvent) => {
    e.preventDefault();
    const project = draft.where.startsWith("g") ? Number(draft.where.slice(1)) : null;
    void save(async () => {
      await api.addMemory({ text: draft.text, kind: project === null ? draft.where as MemoryKind : "preference", goal: project });
      setDraft({ ...draft, text: "" });
      await reload();
    });
  };
  return (
    <Section title="Memory">
      <p className="settings-hint">Socrates keeps three levels of memory. Who you are and how you like to work go with you into every project. Each project also has its own memory, its rules and its notes, which is used in that project only. Socrates saves when you say something outright, and after each answer when a small model reads the turn as worth keeping. Undo a new one under its answer, or change anything here. Forgetting removes it from what Socrates uses, and Socrates does not save it again unless you say it again; the conversation it came from stays in your history.</p>
      <label className="memory-switch"><input type="checkbox" checked={switches.save} disabled={busy} onChange={(e) => void toggle("save", e.target.checked)} /> Save new memories from my conversations</label>
      <label className="memory-switch"><input type="checkbox" checked={switches.use} disabled={busy} onChange={(e) => void toggle("use", e.target.checked)} /> Use memories when answering</label>
      <label className="memory-switch"><input type="checkbox" checked={switches.decider} disabled={busy} onChange={(e) => void toggle("decider", e.target.checked)} /> Ask a small model when to recall and save</label>
      <p className="settings-hint">{app.status!.decider === "no_key"
        ? "Needs an OpenRouter key; without one, Socrates recalls from keywords and meaning alone and saves when you ask."
        : "Uses Perplexity Decider V1.2 through OpenRouter, with TypeSafe Jev 1.14 as an automatic backup. Sends your message, recent conversation and attached images; after each answer, also the answer and any tool summaries. These checks help Socrates recall and save useful information. Each attempt and its cost appear in Inspect."}</p>
      <p className="memory-level">Everywhere</p>
      {list && !everywhere.length && <p className="settings-hint">Nothing yet. Tell Socrates something about yourself, or add it below.</p>}
      {EVERYWHERE.map(({ kind, title, hint }) => {
        const items = everywhere.filter((m) => m.kind === kind);
        if (!items.length) return null;
        return (
          <div key={kind} className="memory-group">
            <p className="memory-group-title">{title} <span className="memory-meta">{hint}</span></p>
            {entries(items)}
          </div>
        );
      })}
      <p className="memory-level">Projects</p>
      <p className="settings-hint">{shown.length
        ? "Each project's rules are always in view while Socrates works in it, and nowhere else. Its notes are lessons and decisions Socrates wrote after its answers, for the whole project or one task; it opens one when the subject comes up. Everything is also a plain file under memory/goals/ in Socrates' data folder: a copy Socrates rewrites, so editing a file does not change what it uses."
        : "None yet. A rule you give for one project, and what Socrates learns while working in it, are kept here."}</p>
      <div className="work-memory">
        {shown.map(({ goal, notes: g }) => {
          const own = rules.filter((m) => m.goal!.number === goal.number);
          const always = own.filter((m) => m.kind !== "knowledge");
          const facts = own.filter((m) => m.kind === "knowledge");
          const count = (g?.own?.topics.length ?? 0) + (g?.tasks.reduce((n, t) => n + t.topics.length, 0) ?? 0);
          return (
            <details key={goal.number} className="work-memory-goal">
              <summary><span>{goal.general ? "General" : goal.title}</span><span className="memory-meta">{[always.length ? (always.length === 1 ? "1 rule" : `${always.length} rules`) : null, facts.length ? (facts.length === 1 ? "1 fact" : `${facts.length} facts`) : null, count ? notes(count) : null, g ? day(g.updatedAt) : null].filter(Boolean).join(" · ")}</span></summary>
              {always.length > 0 && (
                <div className="work-memory-part">
                  <p className="work-memory-title">Rules <span className="memory-meta">memory/{own[0]!.goal!.folder}/RULES.md</span></p>
                  {entries(always)}
                </div>
              )}
              {facts.length > 0 && (
                <div className="work-memory-part">
                  <p className="work-memory-title">Decisions and facts <span className="memory-meta">recalled when a message bears on them · same file</span></p>
                  {entries(facts)}
                </div>
              )}
              {g?.own && <WorkMemoryBlock title="Notes for the whole project" part={g.own} busy={busy} onRemove={removeNote(goal.number, "goal")} />}
              {g?.tasks.map((t) => <WorkMemoryBlock key={t.task.number} title={t.task.title} part={t} busy={busy} onRemove={removeNote(goal.number, t.task.number)} />)}
            </details>
          );
        })}
      </div>
      <form className="field-row memory-add" onSubmit={add}>
        <select value={draft.where} onChange={(e) => setDraft({ ...draft, where: e.target.value })} aria-label="Where the memory applies">
          <optgroup label="Everywhere">
            {EVERYWHERE.map((g) => <option key={g.kind} value={g.kind}>{g.title}</option>)}
          </optgroup>
          {projects.length > 0 && (
            <optgroup label="A rule for one project">
              {projects.map((g) => <option key={g.number} value={`g${g.number}`}>{g.title}</option>)}
            </optgroup>
          )}
        </select>
        <input value={draft.text} maxLength={280} placeholder={draft.where.startsWith("g") ? "Add a rule, such as: Never touch main in this repo." : "Add a memory, such as: Prefers short answers."} onChange={(e) => setDraft({ ...draft, text: e.target.value })} aria-label="New memory" />
        <button type="submit" className="quiet-button" disabled={busy || !draft.text.trim()}>Add</button>
      </form>
      <div className="settings-actions">{feedback}</div>
    </Section>
  );
}

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const notes = (n: number) => (n === 1 ? "1 note" : `${n} notes`);

function WorkMemoryBlock({ title, part, busy, onRemove }: { title: string; part: WorkMemoryPart; busy: boolean; onRemove: (name: string) => void }) {
  return (
    <div className="work-memory-part">
      <p className="work-memory-title">{title} <span className="memory-meta">memory/{part.folder}</span></p>
      {part.index && <pre className="work-memory-text">{part.index}</pre>}
      {part.topics.map((t) => (
        <details key={t.name} className="work-memory-topic">
          <summary><span>{t.name}</span><span className="memory-meta">{day(t.updatedAt)}</span></summary>
          <pre className="work-memory-text">{t.text}</pre>
          <button type="button" className="quiet-button work-memory-remove" disabled={busy} onClick={() => onRemove(t.name)}>Remove</button>
        </details>
      ))}
    </div>
  );
}

function MemorySearch({ app }: { app: AppState }) {
  const [embeddings, setEmbeddings] = useState<Embeddings>(app.settings!.embeddings);
  const { busy, save, feedback } = useSave();
  const status = app.status!.embeddings;
  return (
    <Section title="Memory search">
      <p className="settings-hint">
        {status.state === "ready" ? `Ready${status.index ? `: ${status.index.documents} pieces of memory indexed` : ""}.` : status.detail ?? "Unavailable: memory search uses keywords only."}
      </p>
      <div className="field-row">
        <span className="field-label">Embeddings</span>
        <select value={embeddings.provider} onChange={(e) => setEmbeddings({ provider: e.target.value as Embeddings["provider"], model: null, url: null })} aria-label="Embedding provider">
          {EMBEDDERS.map((p) => <option key={p} value={p}>{p === "ollama" ? "Ollama on this computer" : p === "custom" ? "Custom endpoint" : PROVIDER_LABELS[p] ?? p}</option>)}
        </select>
        <input value={embeddings.model ?? ""} placeholder="default model" onChange={(e) => setEmbeddings({ ...embeddings, model: e.target.value || null })} aria-label="Embedding model" spellCheck={false} />
      </div>
      <div className="field-row">
        <span className="field-label">Address</span>
        <input value={embeddings.url ?? ""} placeholder="the provider's default address" onChange={(e) => setEmbeddings({ ...embeddings, url: e.target.value || null })} aria-label="Embedding address" spellCheck={false} />
      </div>
      <div className="settings-actions">
        {feedback}
        <button type="button" className="solid-button" disabled={busy} onClick={() => save(() => store.saveSettings({ embeddings }))}>Save memory search</button>
      </div>
    </Section>
  );
}

function TimeZone({ app }: { app: AppState }) {
  const [zone, setZone] = useState(app.settings!.timeZone ?? "");
  const { busy, save, feedback } = useSave();
  return (
    <Section title="Time zone">
      <div className="field-row">
        <span className="field-label">Zone</span>
        <input value={zone} placeholder={`Follows this computer: ${app.status!.timeZone}`} onChange={(e) => setZone(e.target.value)} aria-label="Time zone" spellCheck={false} />
        <button type="button" className="solid-button" disabled={busy} onClick={() => save(() => store.saveSettings({ timeZone: zone.trim() || null }))}>Save</button>
      </div>
      <div className="settings-actions">{feedback}</div>
    </Section>
  );
}
