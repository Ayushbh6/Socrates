import type { EventPayloads, ImageData, ToolCall, ToolDefinition, ToolErrorBody } from "@socrates/contracts";
import { abortable, countTokens } from "@socrates/shared";
import type { SemanticSearch } from "@socrates/retrieval";
import type { LedgerStore, TaskRefs } from "@socrates/store";
import { type AccessPolicy, isProtected, protectedPath, within } from "./access";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { RESULT_CEILING_TOKENS, headTail } from "./bounds";
import { type CapabilityCatalog, StaticCatalog } from "./catalog";
import { type ApprovalRequest, type Approve, type HandlerContext, type RunState, type ToolBinding, throwIfCancelled, requireWorkspace } from "./context";
import { toDefinition } from "./definitions";
import { INTERNAL_ERROR, ToolError, renderError } from "./errors";
import type { ToolHandler, ToolOutput } from "./handler";
import { TerminalManager } from "./terminal-manager";
import { type SupervisorOptions, type TerminalSession, TerminalSupervisor } from "./terminals";
import { applyPatchTool } from "./tools/apply-patch";
import { CapabilityRuntime, capabilityControlTool, capabilitySearchTool } from "./tools/capabilities";
import { contextRetrieveTool } from "./tools/context-retrieve";
import { editTool } from "./tools/edit";
import { readTool } from "./tools/read";
import { globTool, grepTool } from "./tools/search";
import { terminalControlTool, terminalTool } from "./tools/terminal";
import { workMemoryTool } from "./tools/work-memory";
import { memoryNoteTool } from "./tools/memory-note";
import { userMemoryTool } from "./tools/user-memory";
import type { ResolvedPath, WorkspaceRoot } from "./workspace";

export interface ToolRunnerOptions {
  store: LedgerStore;
  approve: Approve;
  /** IANA time zone for dates shown by context_retrieve. */
  timeZone: string;
  catalog?: CapabilityCatalog;
  /** Meaning-based memory search for context_retrieve. */
  semantic?: SemanticSearch;
  /** Whether the user lets Socrates use memories (agent-harness.md, "Memory"), read at each call; on without it. */
  memoryInUse?: () => boolean;
  terminals?: SupervisorOptions;
  terminalManager?: TerminalManager;
  /**
   * Where tools may work and when they ask (agent-harness.md, "Access"), read
   * at the start of every call so a change applies to the next one. Without
   * it, the goal's workspace is the boundary and the classic approvals apply.
   */
  access?: () => AccessPolicy | null;
  /** Receives internal diagnostics of infrastructure failures. Never shown to a model. */
  log?: (message: string) => void;
  /**
   * The folder of the user's attached images. `read` may always open a file
   * in it, by its absolute path, though it lies in Socrates' own data; no
   * other tool can.
   */
  attachments?: string;
}

/** Where one call runs: its task binding, workspace, run state, and cancellation. */
export interface CallScope {
  binding: ToolBinding;
  workspace: WorkspaceRoot | null;
  run: RunState;
  signal: AbortSignal;
  /** Whether the model these results go to can see images. */
  vision?: boolean;
  /** Receives a running call's output as it prints, by evidence handle, for the user to watch. */
  onOutput?: (handle: string, output: string) => void;
  /** The turn's work memory (its goal's and task's); with `write`, this is the work-memory step, and `work_memory` may be called. */
  workMemory?: import("./context").WorkMemoryScope;
}

export interface ToolCallResult {
  callId: string;
  name: string;
  /** Permanent evidence handle within the task, such as "e12". */
  handle: string;
  isError: boolean;
  /** Model-facing content, never above the result ceiling. */
  content: string;
  /** Images shown with the content, to a model that can see. */
  images?: ImageData[];
}

/**
 * The shared tool runner (agent-harness.md, "Corrective tool errors"). Every
 * call goes through one path: persist the call, validate its input, apply the
 * access and approval policy, execute, normalize any failure into the one
 * corrective-error shape, bound the result, and persist the result with its
 * file mutations. Invalid calls have no side effects beyond their own record.
 */
export class ToolRunner {
  /** The eleven permanent tools, in their fixed order. */
  readonly definitions: ToolDefinition[];
  private readonly handlers: Map<string, ToolHandler>;
  private readonly terminalManager: TerminalManager;
  /** Goal-scoped capability state: active MCP schemas, Skill revalidation, and MCP dispatch. */
  readonly capabilities: CapabilityRuntime;
  private readonly catalog: CapabilityCatalog;
  /** Emitted order belongs to a turn; one lane's tool or approval cannot block another. */
  private readonly serial = new Map<string | null, Promise<unknown>>();

  constructor(private readonly options: ToolRunnerOptions) {
    this.terminalManager = options.terminalManager ?? new TerminalManager(options.terminals, undefined, options.log);
    this.catalog = options.catalog ?? new StaticCatalog();
    this.capabilities = new CapabilityRuntime(options.store, this.catalog);
    const handlers: ToolHandler[] = [
      readTool,
      globTool,
      grepTool,
      editTool,
      applyPatchTool,
      terminalTool,
      terminalControlTool,
      contextRetrieveTool,
      memoryNoteTool,
      capabilitySearchTool,
      capabilityControlTool(this.capabilities),
    ] as ToolHandler[];
    this.handlers = new Map(handlers.map((h) => [h.name, h]));
    this.definitions = handlers.map(toDefinition);
    // Offered only in the step after a turn; never permanent tools.
    this.handlers.set(workMemoryTool.name, workMemoryTool as ToolHandler);
    this.handlers.set(userMemoryTool.name, userMemoryTool as ToolHandler);
  }

  /** The tools of the step after a turn: the notes, user memory, or both, and context_retrieve for evidence. */
  workMemoryDefinitions(parts: { work: boolean; user: boolean } = { work: true, user: false }): ToolDefinition[] {
    return [
      ...(parts.work ? [toDefinition(workMemoryTool as ToolHandler)] : []),
      ...(parts.user ? [toDefinition(userMemoryTool as ToolHandler)] : []),
      toDefinition(contextRetrieveTool as ToolHandler),
    ];
  }

  /** An absolute path of a file in the attachments folder, by its real path, or null. */
  private attachmentPath(input: string): ResolvedPath | null {
    const folder = this.options.attachments;
    if (!folder || !path.isAbsolute(input)) return null;
    let real: string;
    let root: string;
    try {
      real = realpathSync(input);
      root = realpathSync(folder);
    } catch {
      return null;
    }
    return path.dirname(real) === root ? { abs: real, rel: real } : null;
  }

  /** Whether calls to this tool may run in parallel. Unknown and MCP tools are serial. */
  concurrency(name: string): "parallel" | "serial" {
    return this.handlers.get(name)?.concurrency ?? "serial";
  }

  /** Schemas of MCP tools active for a goal, appended after the permanent tools. */
  mcpDefinitions(goalId: string, signal?: AbortSignal): Promise<ToolDefinition[]> {
    return this.capabilities.definitions(goalId, signal);
  }

  /** The terminal supervisor that owns processes started in one workspace. */
  terminals(workspace: WorkspaceRoot): TerminalSupervisor {
    return this.terminalManager.forWorkspace(workspace.root);
  }

  terminalSessions(): { supervisor: TerminalSupervisor; session: TerminalSession }[] {
    return this.terminalManager.sessions();
  }

  async run(call: ToolCall, scope: CallScope): Promise<ToolCallResult> {
    const handler = this.handlers.get(call.name);
    const execute = () => this.execute(call, scope, handler);
    if (handler?.concurrency === "parallel") return execute();
    // Keep each turn's serial calls ordered while independent lanes work.
    // File mutation freshness/write sections still share the workspace lock.
    const key = scope.binding.turnId;
    const previous = this.serial.get(key) ?? Promise.resolve();
    const next = previous.then(execute, execute);
    const tail = next.catch(() => {});
    this.serial.set(key, tail);
    try { return await next; }
    finally { if (this.serial.get(key) === tail) this.serial.delete(key); }
  }

  async close(): Promise<void> {
    if (!this.options.terminalManager) await this.terminalManager.close();
  }

  private async execute(call: ToolCall, scope: CallScope, permanent: ToolHandler | undefined): Promise<ToolCallResult> {
    const { store } = this.options;
    const refs: TaskRefs = { goal_id: scope.binding.goalId, task_id: scope.binding.taskId, chat_id: scope.binding.chatId, turn_id: scope.binding.turnId };
    const started = Date.now();
    const evidence = store.recordToolCall(refs, { callId: call.id, tool: call.name, input: call.input });

    let output: ToolOutput | null = null;
    let error: ToolErrorBody | null = null;
    let diagnostics: string | null = null;
    let failureDetail: unknown = null;
    let handler = permanent;
    try {
      throwIfCancelled(scope.signal);
      if (!handler) {
        const mcp = await this.capabilities.resolve(scope.binding.goalId, call.name, scope.signal);
        if (mcp) handler = this.capabilities.mcpHandler(call.name, mcp.name, mcp.tool, scope.binding.goalId) as ToolHandler;
      }
      // work_memory and user_memory exist only in the step after a turn, and that step has nothing else but context_retrieve.
      if (handler === this.handlers.get(workMemoryTool.name) && !scope.workMemory?.write) handler = undefined;
      if (handler === this.handlers.get(userMemoryTool.name) && !scope.workMemory?.remember) handler = undefined;
      if ((scope.workMemory?.write || scope.workMemory?.remember) && ![workMemoryTool.name, userMemoryTool.name, contextRetrieveTool.name].includes(call.name)) {
        throw new ToolError("unknown_tool", `${call.name} is not available while recording memory.`, "Use work_memory for this task's or goal's notes, user_memory for what you learned about the user, or context_retrieve for evidence.");
      }
      if (!handler) {
        throw new ToolError("unknown_tool", `There is no tool named ${call.name}.`, `Use one of: ${this.definitions.map((d) => d.name).join(", ")}, or an MCP tool activated with capability_control.`);
      }
      const parsed = handler.schema.safeParse(normalizeInput(call.input));
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`);
        throw new ToolError("invalid_parameters", `Invalid ${call.name} input — ${issues.join("; ")}`, `Fix the listed parameters and call ${call.name} again.`);
      }
      throwIfCancelled(scope.signal);
      const policy = this.options.access?.() ?? null;
      const ctx = this.context(scope, refs, call.name, policy, evidence.handle);
      const mutating = typeof handler.mutating === "function" ? handler.mutating(parsed.data) : handler.mutating;
      if (mutating && policy?.approvals === "ask") {
        const input = (parsed.data ?? {}) as Record<string, unknown>;
        await ctx.requireApproval({ kind: "action", tool: call.name, detail: actionDetail(call.name, input), ...preview(call.name, input) });
      } else if (mutating && !policy && scope.workspace && store.firstMutationGatePending(scope.binding.taskId)) {
        await ctx.requireApproval({ kind: "first_mutation", tool: call.name, detail: `First change in workspace ${scope.workspace.name}: ${describe(call)}` });
      }
      output = await handler.execute(parsed.data, ctx);
      for (const m of output.mutations ?? []) {
        store.recordFileChange(refs, { call_id: call.id, path: m.path, action: m.action, from_path: m.fromPath, before: m.before, after: m.after });
      }
    } catch (caught) {
      if (scope.signal.aborted && !(caught instanceof ToolError)) caught = new ToolError("cancelled", "The call was cancelled.", "Inspect the recorded outcome before deciding whether to retry.", false);
      if (caught instanceof ToolError) {
        error = caught.body();
        failureDetail = caught.detail;
      }
      else {
        error = INTERNAL_ERROR;
        diagnostics = caught instanceof Error ? `${caught.name}: ${caught.message}\n${caught.stack ?? ""}` : String(caught);
        this.options.log?.(`tool ${call.name} (${evidence.handle}) failed: ${diagnostics}`);
      }
    }

    let content = error ? renderError(error) : output!.content;
    if (countTokens(content) > RESULT_CEILING_TOKENS) {
      content = headTail(content, RESULT_CEILING_TOKENS - 100, `the complete result is stored as ${evidence.handle}`).text;
    }
    const payload: EventPayloads["tool_completed"] = {
      call_id: call.id,
      handle: evidence.handle,
      tool: call.name,
      status: error ? "error" : "ok",
      content,
      result: output?.result ?? null,
      ...(error ? { failure_detail: failureDetail } : {}),
      error,
      diagnostics,
      observed: output?.observed ?? [],
      facts: output?.facts ?? [],
      wall_time_ms: Date.now() - started,
    };
    store.recordToolResult(refs, payload);
    return { callId: call.id, name: call.name, handle: evidence.handle, isError: error !== null, content, ...(!error && output?.images?.length ? { images: output.images } : {}) };
  }

  private context(scope: CallScope, refs: TaskRefs, tool: string, policy: AccessPolicy | null, handle: string): HandlerContext {
    const { store, approve, timeZone } = this.options;
    const ctx: HandlerContext = {
      store,
      binding: scope.binding,
      workspace: scope.workspace,
      run: scope.run,
      signal: scope.signal,
      approve,
      timeZone,
      catalog: this.catalog,
      access: policy,
      ...(this.options.semantic ? { semantic: this.options.semantic } : {}),
      memoryInUse: this.options.memoryInUse?.() ?? true,
      ...(scope.onOutput ? { progress: (output: string) => {
        try { scope.onOutput!(handle, output); } catch {}
      } } : {}),
      resolveReadPath: async (input) => {
        throwIfCancelled(scope.signal);
        const attachment = this.attachmentPath(input);
        if (attachment) return attachment;
        const resource = await this.capabilities.resourcePath(scope.binding.goalId, input, scope.signal);
        throwIfCancelled(scope.signal);
        return resource ?? ctx.path(input);
      },
      path: async (input, use = "read") => {
        const workspace = requireWorkspace(scope);
        if (!policy) return workspace.resolve(input, { write: use === "write" });
        const resolved = workspace.resolve(input, { write: use === "write", anywhere: true });
        if (isProtected(policy, resolved.abs)) throw protectedPath(input);
        const write = use !== "read";
        if (policy.folders && !policy.folders.some((folder) => within(folder, resolved.abs)) && !scope.run.granted(resolved.abs, write)) {
          const verb = use === "run" ? "Run commands in" : use === "write" ? "Change" : "Read";
          await ctx.requireApproval({ kind: "outside_folder", tool, detail: `${verb} ${resolved.abs}, outside your folders` });
          ctx.recheckPath(resolved, use);
          let recursive = false;
          try { recursive = statSync(resolved.abs).isDirectory(); } catch {}
          scope.run.grant(resolved.abs, write, recursive);
        }
        return resolved;
      },
      recheckPath: (file, use = "read") => {
        const checked = requireWorkspace(scope).resolve(file.abs, { anywhere: policy !== null, write: use === "write" });
        if (policy && isProtected(policy, checked.abs)) throw protectedPath(file.rel);
        if (checked.abs !== file.abs) throw new ToolError("path_changed", `${file.rel} changed its target while the call waited.`, "Inspect the current path and request access again before retrying.", false);
      },
      visible: (abs) => !policy || !isProtected(policy, abs),
      terminals: scope.workspace ? this.terminals(scope.workspace) : null,
      outputs: this.terminalManager.archive,
      ...(scope.workMemory ? { workMemory: scope.workMemory } : {}),
      vision: scope.vision ?? false,
      async requireApproval(request: ApprovalRequest) {
        // With an access policy, "ask" mode already asked about the whole call.
        if (policy && (request.kind === "sigkill" || request.kind === "no_deadline" || request.kind === "mcp_tool")) return;
        throwIfCancelled(scope.signal);
        const granted = await abortable(approve(request, scope.binding), scope.signal).catch(error => {
          throwIfCancelled(scope.signal);
          throw error;
        });
        throwIfCancelled(scope.signal);
        store.recordApproval(refs, { kind: request.kind, granted, detail: request.detail, ...(request.subject ? { subject: request.subject } : {}), handle });
        throwIfCancelled(scope.signal);
        if (!granted) {
          throw new ToolError("approval_denied", `The user declined: ${request.detail}`, "Do not retry this action. Continue another way, or ask the user how to proceed.", false);
        }
      },
    };
    return ctx;
  }
}

/** Providers sometimes deliver arguments as a JSON string. */
function normalizeInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

const APPROVAL_PREVIEW_CHARS = 20_000;

/** One line naming what a changing call is about to do, for the user to approve. */

function actionDetail(tool: string, input: Record<string, unknown>): string {
  const text = (value: unknown) => String(value ?? "").slice(0, 300);
  switch (tool) {
    case "edit": {
      const edits = Array.isArray(input.edits) ? input.edits as Record<string, unknown>[] : [input];
      if (edits.length === 1 && edits[0]!.old_text === "") return `Create ${text(input.path)}`;
      return `Edit ${text(input.path)}${edits.length > 1 ? ` (${edits.length} changes)` : ""}${edits.some((e) => e.replace_all) ? " (every occurrence)" : ""}`;
    }
    case "apply_patch": {
      const files = [...String(input.patch).matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)].map((m) => `${m[1]!.toLowerCase()} ${m[2]!.trim()}`);
      return `Apply a patch: ${files.join(", ").slice(0, 300) || "no files"}`;
    }
    case "terminal":
      return `Run ${text(input.command)}${input.cwd ? ` in ${text(input.cwd)}` : ""}${input.background ? " (in the background)" : ""}${input.timeout_ms === 0 ? " (without a deadline)" : ""}`;
    case "terminal_control":
      return input.action === "write" ? `Type into terminal ${text(input.terminal)}`
        : input.action === "signal" ? `Send ${text(input.signal)} to terminal ${text(input.terminal)}`
        : `${input.action === "restart" ? "Restart" : "Stop"} terminal ${text(input.terminal)}`;
    default:
      return `Use ${tool} ${JSON.stringify(input).slice(0, 200)}`;
  }
}

/** The text a changing call writes, when there is one to show before approving. */
function preview(tool: string, input: Record<string, unknown>): { preview?: string } {
  const text = tool === "edit" ? (Array.isArray(input.edits) ? input.edits as Record<string, unknown>[] : [input])
      .map((e) => (e.old_text === "" ? `+++ new file\n${String(e.new_text)}` : `--- replace\n${String(e.old_text)}\n+++ with\n${String(e.new_text)}`)).join("\n\n")
    : tool === "apply_patch" ? String(input.patch)
    : JSON.stringify(input);
  if (text.length > APPROVAL_PREVIEW_CHARS) throw new ToolError("approval_too_large", "This action is too large to preview completely before approval.", "Split it into smaller calls so the user can review each complete action.", false);
  return { preview: text };
}

function describe(call: ToolCall): string {
  const input = normalizeInput(call.input) as Record<string, unknown> | null;
  const detail = input && typeof input === "object" ? (input.command ?? input.path ?? "") : "";
  return `${call.name}${detail ? ` ${String(detail).slice(0, 200)}` : ""}`;
}
