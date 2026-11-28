import type { McpList, McpServerInput, SkillList } from "./capabilities";
import type { CallDetail, CallRow, DataOverview, DbPage, DeciderStats, DbRow, PriceRow, QuestionDetail, QuestionRow, Range, RouterStats, SeriesData, Summary, TerminalOutputStats, Trace } from "./observe";
import type { Access, ArchivedView, AttachmentView, Evidence, Folders, GoalView, History, HistoryItem, LedgerStatus, ListedModel, MemoryKind, MemoryView, Provider, Settings, Status, WorkMemoryGoalView } from "./types";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** One HTTP call; the session cookie goes with it. Failures carry the server's message for the user. */
async function call<T>(method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(route, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new ApiError(response.status, data?.error?.code ?? "failed", data?.error?.message ?? "Socrates could not do that.");
  return data as T;
}

/** Store one image for a message; the server answers with what it stored. */
async function upload(image: Blob, name: string): Promise<AttachmentView> {
  const response = await fetch(`/api/attachments?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": image.type }, body: image });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data?.error?.code ?? "failed", data?.error?.message ?? "The image could not be attached.");
  return data as AttachmentView;
}

/** Turn one recording into text (architecture/server.md, "Voice"). */
async function transcribe(audio: Blob, signal?: AbortSignal): Promise<{ text: string; seconds: number | null }> {
  const response = await fetch("/api/transcribe", { method: "POST", headers: { "content-type": audio.type || "audio/wav" }, body: audio, ...(signal ? { signal } : {}) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data?.error?.code ?? "failed", data?.error?.message ?? "The recording could not be transcribed.");
  return data as { text: string; seconds: number | null };
}

/** Install one Skill from a .md or .zip (architecture/server.md, "Skills and MCP servers"); `replace` replaces one of the same name. */
async function uploadSkill(file: Blob, filename: string, replace = false): Promise<{ name: string; replaced: boolean; files: number }> {
  const response = await fetch(`/api/skills?filename=${encodeURIComponent(filename)}${replace ? "&replace=true" : ""}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data?.error?.code ?? "failed", data?.error?.message ?? "The Skill could not be installed.");
  return data;
}

export const api = {
  transcribe,
  uploadSkill,
  skills: () => call<SkillList>("GET", "/api/skills"),
  removeSkill: (name: string) => call<null>("DELETE", `/api/skills/${encodeURIComponent(name)}`),
  mcp: () => call<McpList>("GET", "/api/mcp"),
  putMcp: (name: string, server: McpServerInput) => call<McpList & { replaced: boolean }>("PUT", `/api/mcp/${encodeURIComponent(name)}`, server),
  removeMcp: (name: string) => call<null>("DELETE", `/api/mcp/${encodeURIComponent(name)}`),
  importMcp: (json: string) => call<McpList & { added: string[]; replaced: string[]; ignored: string[] }>("POST", "/api/mcp/import", { json }),
  applyCapabilities: () => call<McpList>("POST", "/api/capabilities/apply"),
  terminalFolder: (goal?: number) => call<{ cwd: string }>("GET", `/api/terminals/folder${goal ? `?goal=${goal}` : ""}`),
  createTerminal: (input: { cwd?: string; goal?: number; task?: number; name?: string }) => call<{ id: string }>("POST", "/api/terminals", input),
  terminalAction: (id: string, action: "stop" | "restart" | "close" | "rename", name?: string) => call<{ id: string }>("POST", `/api/terminals/${encodeURIComponent(id)}`, { action, ...(name ? { name } : {}) }),
  upload,
  request: (id: string) => call<{conversation: string; item: HistoryItem}>("GET", `/api/requests/${encodeURIComponent(id)}`),
  status: () => call<Status>("GET", "/api/status"),
  settings: () => call<Settings>("GET", "/api/settings"),
  setAccess: (access: Partial<Access>) => call<Settings>("PUT", "/api/settings", { access }),
  setWorkingFolder: (id: string) => call<Settings>("PUT", "/api/settings", { workingFolder: id }),
  setSettings: (patch: SettingsPatch) => call<Settings>("PUT", "/api/settings", patch),
  providers: () => call<Provider[]>("GET", "/api/providers"),
  modelEfforts: (provider: string, model: string) => call<{ levels: import("./types").Effort[]; default: import("./types").Effort | null }>("GET", `/api/model-efforts?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`),
  models: (provider: string) => call<{ models: ListedModel[] }>("GET", `/api/models?provider=${encodeURIComponent(provider)}`).then((r) => r.models),
  removeKey: (name: string) => call<null>("DELETE", `/api/keys/${encodeURIComponent(name)}`),
  keys: () => call<Record<string, boolean>>("GET", "/api/keys"),
  setKey: (name: string, value: string) => call<null>("PUT", `/api/keys/${encodeURIComponent(name)}`, { value }),
  goals: () => call<GoalView[]>("GET", "/api/goals"),
  createGoal: (title: string) => call<GoalView>("POST", "/api/goals", { title }),
  renameGoal: (goal: number, title: string) => call<GoalView>("PATCH", `/api/goals/${goal}`, { title }),
  renameChat: (goal: number, task: number, title: string) => call<{ ok: true }>("PATCH", `/api/goals/${goal}/tasks/${task}`, { title }),
  archiveGoal: (goal: number) => call<{ ok: true }>("POST", `/api/goals/${goal}/archive`),
  restoreGoal: (goal: number) => call<{ ok: true }>("POST", `/api/goals/${goal}/restore`),
  archiveChat: (goal: number, task: number) => call<{ ok: true }>("POST", `/api/goals/${goal}/tasks/${task}/archive`),
  restoreChat: (goal: number, task: number) => call<{ ok: true }>("POST", `/api/goals/${goal}/tasks/${task}/restore`),
  setGoalStatus: (goal: number, status: LedgerStatus) => call<{ ok: true }>("POST", `/api/goals/${goal}/status`, { status }),
  setTaskStatus: (goal: number, task: number, status: LedgerStatus, revision?: number) => call<{ ok: true }>("POST", `/api/goals/${goal}/tasks/${task}/status`, { status, revision }),
  archived: () => call<ArchivedView>("GET", "/api/archived"),
  history: (conversation: string, before?: number) => call<History>("GET", `/api/history?conversation=${encodeURIComponent(conversation)}${before ? `&before=${before}` : ""}`),
  folders: (path?: string) => call<Folders>("GET", `/api/folders${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  addWorkspace: (path: string) => call<{ id: string; name: string; path: string }>("POST", "/api/workspaces", { path }),
  thinking: (seq: number) => call<{ seq: number; text: string }>("GET", `/api/thinking?seq=${seq}`),
  observeSummary: (range: Range) => call<Summary>("GET", `/api/observe/summary?range=${range}`),
  observeDecider: (range: Range) => call<DeciderStats>("GET", `/api/observe/decider?range=${range}`),
  observeTerminal: (range: Range) => call<TerminalOutputStats>("GET", `/api/observe/terminal?range=${range}`),
  observeRouter: (range: Range) => call<RouterStats>("GET", `/api/observe/router?range=${range}`),
  observePrices: () => call<PriceRow[]>("GET", "/api/observe/prices"),
  observeQuestions: (range: Range, before?: string) => call<{ questions: QuestionRow[]; next: string | null }>("GET", `/api/observe/questions?range=${range}${before ? `&before=${encodeURIComponent(before)}` : ""}`),
  observeQuestion: (id: string) => call<QuestionDetail>("GET", `/api/observe/questions/${encodeURIComponent(id)}`),
  observeSeries: (range: Range) => call<SeriesData>("GET", `/api/observe/series?range=${range}`),
  observeRecent: (limit = 12) => call<CallRow[]>("GET", `/api/observe/recent?limit=${limit}`),
  observeCostly: (range: Range) => call<QuestionRow[]>("GET", `/api/observe/costly?range=${range}`),
  observeTrace: (id: string) => call<Trace>("GET", `/api/observe/questions/${encodeURIComponent(id)}/trace`),
  observeData: () => call<DataOverview>("GET", "/api/observe/db"),
  observeTable: (db: string, table: string, query: { offset: number; limit: number; q?: string; order?: string; dir?: "asc" | "desc" }) =>
    call<DbPage>("GET", `/api/observe/db/${encodeURIComponent(db)}/${encodeURIComponent(table)}?offset=${query.offset}&limit=${query.limit}&dir=${query.dir ?? "desc"}${query.q ? `&q=${encodeURIComponent(query.q)}` : ""}${query.order ? `&order=${encodeURIComponent(query.order)}` : ""}`),
  observeRow: (db: string, table: string, rowid: number) => call<DbRow>("GET", `/api/observe/db/${encodeURIComponent(db)}/${encodeURIComponent(table)}/${rowid}`),
  observeCall: (id: string) => call<CallDetail>("GET", `/api/observe/calls/${encodeURIComponent(id)}`),
  memories: () => call<MemoryView[]>("GET", "/api/memories"),
  addMemory: (memory: { text: string; kind: MemoryKind; goal: number | null }) => call<MemoryView>("POST", "/api/memories", memory),
  editMemory: (number: number, change: { text?: string; kind?: MemoryKind }) => call<MemoryView>("PATCH", `/api/memories/${number}`, change),
  forgetMemory: (number: number) => call<null>("DELETE", `/api/memories/${number}`),
  workMemory: () => call<WorkMemoryGoalView[]>("GET", "/api/work-memory"),
  /** `part`: "goal" for the goal's own notes, or the task's number. */
  removeWorkTopic: (goal: number, part: "goal" | number, name: string) => call<null>("DELETE", `/api/work-memory/${goal}/${part}/${encodeURIComponent(name)}`),
  evidence: (task: string, handle: string) => call<Evidence>("GET", `/api/evidence?task=${encodeURIComponent(task)}&handle=${encodeURIComponent(handle)}`),
};

/** What the page changes in settings besides access and the working folder; the profile and memory's switches may be sent in part. */
export type SettingsPatch = Partial<Omit<Settings, "access" | "workingFolder" | "profile" | "memory" | "voice">> & { profile?: Partial<Settings["profile"]>; memory?: Partial<Settings["memory"]>; voice?: Partial<NonNullable<Settings["voice"]>> };
