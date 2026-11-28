import { type FormEvent, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../lib/api";
import { type McpList, type McpServerInput, type McpServerView, type SkillList, joinArgs, parsePairs, savedLines, serverBadge, splitArgs } from "../lib/capabilities";
import { store } from "../lib/store";
import { Section, useSave } from "./settings-kit";

/** What the add/edit form holds: one line of arguments, and NAME=value or Name: value lines. */
interface Draft {
  editing: McpServerView | null;
  transport: "stdio" | "http";
  name: string;
  command: string;
  args: string;
  env: string;
  url: string;
  headers: string;
}

const EMPTY: Draft = { editing: null, transport: "stdio", name: "", command: "", args: "", env: "", url: "", headers: "" };

const PASTE_EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Documents"]
    }
  }
}`;

/**
 * Settings > Skills & MCP (architecture/web.md, "Skills & MCP"): the MCP
 * servers in the data folder's mcp.json, added from a form or pasted JSON,
 * and the installed Skills, uploaded as a .md or .zip. A Skill counts from
 * the next message; an MCP change waits for a restart, which Apply now does
 * here when Socrates is idle.
 */
export function SkillsAndMcp() {
  const [mcp, setMcp] = useState<McpList | null>(null);
  const [skills, setSkills] = useState<SkillList | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [paste, setPaste] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ file: File; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const { busy, save, feedback } = useSave({ quiet: true });

  useEffect(() => {
    api.mcp().then(setMcp, () => setMcp({ servers: [], removed: [], pending: false, problems: [], canApply: false }));
    api.skills().then(setSkills, () => setSkills({ skills: [], problems: [] }));
  }, []);

  const edit = (s: McpServerView) => setDraft({
    editing: s,
    transport: s.transport === "http" ? "http" : "stdio",
    name: s.name,
    command: s.command ?? "",
    args: s.argsHidden ? "" : joinArgs(s.args ?? []),
    env: savedLines(s.env, "="),
    url: s.urlHidden ? "" : s.url ?? "",
    headers: savedLines(s.headers, ":"),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    void save(async () => {
      const keptEnv = draft.editing?.transport === "stdio" ? draft.editing.env : [];
      const keptHeaders = draft.editing?.transport === "http" ? draft.editing.headers : [];
      let server: McpServerInput;
      if (draft.transport === "stdio") {
        const args = draft.args.trim() === "" && draft.editing?.argsHidden ? null : splitArgs(draft.args);
        if (args && "error" in args) throw new Error(args.error);
        const env = parsePairs(draft.env, "=", keptEnv);
        if ("error" in env) throw new Error(`Environment: ${env.error}`);
        server = { transport: "stdio", command: draft.command.trim(), args: args ? args.args : null, env: env.values };
      } else {
        const headers = parsePairs(draft.headers, ":", keptHeaders);
        if ("error" in headers) throw new Error(`Headers: ${headers.error}`);
        server = { transport: "http", url: draft.url.trim() === "" && draft.editing?.urlHidden ? null : draft.url.trim(), headers: headers.values };
      }
      const name = draft.name.trim();
      if (!name) throw new Error("Give the server a name, such as github.");
      if (!draft.editing && mcp?.servers.some((s) => s.name === name)) throw new Error(`There is already a server named ${name}; edit it instead, or choose another name.`);
      setMcp(await api.putMcp(name, server));
      setDraft(null);
      setNotice(null);
    });
  };

  const importPasted = () => void save(async () => {
    const result = await api.importMcp(paste ?? "");
    setMcp(result);
    setPaste(null);
    const parts = [
      result.added.length ? `Added ${result.added.join(", ")}.` : "",
      result.replaced.length ? `Replaced ${result.replaced.join(", ")}.` : "",
      result.ignored.length ? `Ignored fields Socrates does not use: ${result.ignored.join(", ")}.` : "",
    ];
    setNotice(parts.filter(Boolean).join(" "));
  });

  const removeServer = (name: string) => void save(async () => {
    await api.removeMcp(name);
    setConfirming(null);
    setMcp(await api.mcp());
  });

  const apply = () => void save(async () => {
    setMcp(await api.applyCapabilities());
    setNotice("Socrates restarted with the new MCP servers.");
    await store.refreshStatus();
  });

  const install = (file: File, replace = false) => void save(async () => {
    setConflict(null);
    try {
      const result = await api.uploadSkill(file, file.name, replace);
      setNotice(`${result.replaced ? "Replaced" : "Installed"} the Skill ${result.name}${result.files > 1 ? ` (${result.files} files)` : ""}. Socrates can use it from your next message.`);
      setSkills(await api.skills());
    } catch (error) {
      if (error instanceof ApiError && error.code === "exists") {
        setConflict({ file, message: error.message });
        return;
      }
      throw error;
    }
  });

  const removeSkill = (name: string) => void save(async () => {
    await api.removeSkill(name);
    setConfirming(null);
    setSkills(await api.skills());
  });

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const removeButton = (key: string, onRemove: () => void) => confirming === key
    ? <span className="memory-actions"><button type="button" className="quiet-button capability-danger" disabled={busy} onClick={onRemove}>Remove</button><button type="button" className="quiet-button" onClick={() => setConfirming(null)}>Keep</button></span>
    : <span className="memory-actions"><button type="button" className="quiet-button" disabled={busy} onClick={() => setConfirming(key)}>Remove</button></span>;

  return (
    <Section title="Skills & MCP">
      <p className="settings-hint">MCP servers give Socrates more tools: a program on this computer it starts itself, or a remote server it reaches by address. Skills teach it a way of working: a SKILL.md with a name and description, and any files beside it. Both live in Socrates' data folder (mcp.json and skills/), for every goal.</p>

      {mcp?.pending && (
        <div className="capability-notice" role="status">
          <p><strong>Restart needed.</strong> MCP changes take effect when Socrates restarts; until then it keeps the servers it started with. {mcp.canApply ? "Apply now restarts it here; conversations and terminals are kept." : "Socrates is working: apply when it is idle, or restart Socrates later."}</p>
          <button type="button" className="solid-button" disabled={busy || !mcp.canApply} onClick={apply}>Apply now</button>
        </div>
      )}

      <p className="memory-group-title">MCP servers</p>
      {mcp?.problems.map((p) => <p key={p} className="setup-error capability-problem">{p}</p>)}
      {mcp && !mcp.servers.length && !mcp.removed.length && <p className="settings-hint">None yet. Add one below, or paste the JSON a server's instructions give for Claude Desktop, Claude Code or Cursor.</p>}
      <ul className="memory-list capability-list">
        {mcp?.servers.map((s) => {
          const badge = serverBadge(s);
          return (
            <li key={s.name}>
              <span className="capability-title">
                <span className="memory-text">{s.name}</span>
                <span className="capability-badge" data-tone={badge.tone}>{badge.label}</span>
              </span>
              <span className="memory-meta">
                {s.transport === "invalid" ? s.problem : <>
                  {s.transport === "stdio" ? "Local · " : "Remote · "}
                  <code className="capability-code">{s.transport === "stdio" ? [s.command, ...(s.args ?? [])].join(" ") : s.url}</code>
                  {s.env.length > 0 && <> · env {s.env.join(", ")}</>}
                  {s.headers.length > 0 && <> · headers {s.headers.join(", ")}</>}
                </>}
              </span>
              {confirming === `mcp:${s.name}` ? removeButton(`mcp:${s.name}`, () => removeServer(s.name)) : (
                <span className="memory-actions">
                  {s.transport !== "invalid" && <button type="button" className="quiet-button" disabled={busy} onClick={() => { setPaste(null); edit(s); }}>Edit</button>}
                  <button type="button" className="quiet-button" disabled={busy} onClick={() => setConfirming(`mcp:${s.name}`)}>Remove</button>
                </span>
              )}
            </li>
          );
        })}
        {mcp?.removed.map((name) => (
          <li key={`removed:${name}`}>
            <span className="capability-title"><span className="memory-text capability-removed">{name}</span><span className="capability-badge" data-tone="warn">Removed · runs until restart</span></span>
          </li>
        ))}
      </ul>

      {draft ? (
        <form className="capability-form" onSubmit={submit}>
          <div className="segmented" role="radiogroup" aria-label="Kind of server">
            <button type="button" role="radio" aria-checked={draft.transport === "stdio"} data-on={draft.transport === "stdio"} onClick={() => set({ transport: "stdio" })}>Local command</button>
            <button type="button" role="radio" aria-checked={draft.transport === "http"} data-on={draft.transport === "http"} onClick={() => set({ transport: "http" })}>Remote URL</button>
          </div>
          <div className="field-row">
            <span className="field-label">Name</span>
            <input value={draft.name} disabled={!!draft.editing} placeholder="github" maxLength={64} onChange={(e) => set({ name: e.target.value })} aria-label="Server name" spellCheck={false} autoFocus={!draft.editing} />
          </div>
          {draft.transport === "stdio" ? <>
            <div className="field-row">
              <span className="field-label">Command</span>
              <input value={draft.command} placeholder="npx" onChange={(e) => set({ command: e.target.value })} aria-label="Command" spellCheck={false} />
            </div>
            <div className="field-row">
              <span className="field-label">Arguments</span>
              <input value={draft.args} placeholder={draft.editing?.argsHidden ? "Unchanged: they hold a secret. Type to replace them." : "-y @modelcontextprotocol/server-github"} onChange={(e) => set({ args: e.target.value })} aria-label="Arguments" spellCheck={false} />
            </div>
            <div className="field-row capability-pairs">
              <span className="field-label">Environment</span>
              <textarea value={draft.env} rows={3} placeholder={"NAME=value, one per line"} onChange={(e) => set({ env: e.target.value })} aria-label="Environment variables" spellCheck={false} />
            </div>
          </> : <>
            <div className="field-row">
              <span className="field-label">URL</span>
              <input value={draft.url} placeholder={draft.editing?.urlHidden ? "Unchanged: it holds a secret. Type to replace it." : "https://mcp.example.com/mcp"} onChange={(e) => set({ url: e.target.value })} aria-label="Server URL" spellCheck={false} />
            </div>
            <div className="field-row capability-pairs">
              <span className="field-label">Headers</span>
              <textarea value={draft.headers} rows={2} placeholder={"Name: value, one per line, such as Authorization: Bearer …"} onChange={(e) => set({ headers: e.target.value })} aria-label="Headers" spellCheck={false} />
            </div>
          </>}
          <p className="settings-hint">{draft.editing && (draft.editing.env.length || draft.editing.headers.length)
            ? "Saved values are never shown: leave one empty to keep it, or type a new one. "
            : ""}Values are saved in mcp.json, readable only by you; write ${"{"}NAME{"}"} to read one from Socrates' environment instead.</p>
          <div className="settings-actions">
            <button type="button" className="quiet-button" onClick={() => setDraft(null)}>Cancel</button>
            <button type="submit" className="solid-button" disabled={busy || (draft.transport === "stdio" ? !draft.command.trim() : !draft.url.trim() && !draft.editing?.urlHidden)}>{draft.editing ? "Save server" : "Add server"}</button>
          </div>
        </form>
      ) : paste !== null ? (
        <div className="capability-form">
          <textarea className="capability-paste" value={paste} rows={8} placeholder={PASTE_EXAMPLE} onChange={(e) => setPaste(e.target.value)} aria-label="MCP configuration JSON" spellCheck={false} autoFocus />
          <p className="settings-hint">The mcpServers JSON from a server's instructions for Claude Desktop, Claude Code, Cursor or VS Code. Servers with the same name are replaced. SSE servers are not supported.</p>
          <div className="settings-actions">
            <button type="button" className="quiet-button" onClick={() => setPaste(null)}>Cancel</button>
            <button type="button" className="solid-button" disabled={busy || !paste.trim()} onClick={importPasted}>Add servers</button>
          </div>
        </div>
      ) : (
        <div className="settings-actions capability-add">
          <button type="button" className="quiet-button" onClick={() => { setNotice(null); setPaste(""); }}>Paste JSON</button>
          <button type="button" className="solid-button" onClick={() => { setNotice(null); setDraft(EMPTY); }}>Add server</button>
        </div>
      )}

      <p className="memory-group-title capability-skills-title">Skills</p>
      {skills?.problems.map((p) => <p key={p} className="setup-error capability-problem">{p}</p>)}
      {skills && !skills.skills.length && <p className="settings-hint">None yet. Upload a SKILL.md, or a .zip of a Skill's folder.</p>}
      <ul className="memory-list capability-list">
        {skills?.skills.map((s) => (
          <li key={s.name}>
            <span className="memory-text">{s.name}</span>
            <span className="memory-meta">{s.description}{s.files > 1 ? ` · ${s.files} files` : ""}</span>
            {removeButton(`skill:${s.name}`, () => removeSkill(s.name))}
          </li>
        ))}
      </ul>
      {conflict && (
        <div className="capability-notice" role="alert">
          <p>{conflict.message}</p>
          <span className="memory-actions">
            <button type="button" className="quiet-button" onClick={() => setConflict(null)}>Cancel</button>
            <button type="button" className="solid-button" disabled={busy} onClick={() => install(conflict.file, true)}>Replace</button>
          </span>
        </div>
      )}
      <input ref={fileInput} type="file" accept=".md,.markdown,.zip,text/markdown,application/zip" hidden onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) install(file); }} aria-label="Skill file" />
      <div className="settings-actions capability-add">
        <span className="settings-hint capability-inline-hint">A .md (up to 1 MB) or a .zip (up to 20 MB, 500 files). Skills count from your next message, no restart needed.</span>
        <button type="button" className="solid-button" disabled={busy} onClick={() => fileInput.current?.click()}>Upload Skill</button>
      </div>
      {notice && <p className="settings-saved" role="status">{notice}</p>}
      <div className="settings-actions">{feedback}</div>
    </Section>
  );
}
