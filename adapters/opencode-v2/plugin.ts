// PolyForm Noncommercial License 1.0.0 — see LICENSE
// OpenCode V2 plugin binding for the context manager.
//
// The V1 adapter (adapters/opencode/plugin.ts) stays the single implementation of
// context-manager behavior: pipeline, durable archives, compression tools, tiers, control
// server and handoff. This module binds it to the V2
// plugin API by translating each V2 seam onto the V1 hook it replaces:
//
//   V2 seam                                   → V1 hook / facility
//   ─────────────────────────────────────────────────────────────────────────────
//   session.hook("context")  event.system     → experimental.chat.system.transform (read-only)
//   session.hook("context")  event.messages   → experimental.chat.messages.transform
//   tool.transform(editor.add)                → tool: { compress, ... }
//   command.transform(editor.add)             → config.command + command.execute.before
//   tool.hook("execute.before")               → tool.execute.before (routing)
//   tool.hook("execute.after") compress       → event message.part.updated (compress timing)
//   event.subscribe()  session.status/idle    → event session.status (cache eviction)
//   event.subscribe()  session.step.ended     → assistant `info.tokens` (calibration)
//   setup() cleanup                           → event server.instance.disposed
//   ctx.session/model domains                 → V1 PluginInput.client facade (host.ts)
//
// No V2 equivalent: experimental.text.complete. The core already strips
// hallucinated `ctx-message-id` tags from model-facing text during tagging; with
// V2 they can only remain visible in the stored/displayed assistant text.

import { CtxPlugin } from "../opencode/plugin.js";
import { validateMonitor, validateSummaryWorker } from "../opencode/config.js";
import { healthMonitor, healthNote } from "../opencode/health-monitor.js";
import { isSummaryWorkerSession } from "../opencode/summary-worker.js";
import { assertWorkerCapabilities, registerWorkerAgent, V2SummaryWorkerTransport, SUMMARY_TITLE } from "./summary-worker.js";
import { appendLogLine, ctxLogFile, resolveStorageDir } from "../opencode/services.js";
import { contextFromHost, contextToHost, type V2Message, type V2ModelRef, type V2TokenUsage } from "./map.js";
import { trimNotices, withTrimmedNotices } from "./notices.js";
import { promptDigests } from "./prompt-digest.js";
import { toolSchemaTexts, unmanagedMessageTexts } from "./request-overhead.js";
import {
  V2HostRuntime,
  type V2CommandInvocation,
  type V2EventLike,
  type V2PluginContextLike,
} from "./host.js";

export const CTX_V2_PLUGIN_ID = "context-manager";

/** Context hooks slower than this are logged (they delay the model request). */
const SLOW_CONTEXT_MS = 5_000;
/** Sessions whose hidden message ids are remembered between requests. */
const MAX_HIDDEN_SESSIONS = 64;

function sameNotices(left: ReadonlyMap<number, string>, right: ReadonlyMap<number, string>): boolean {
  return left.size === right.size && [...left].every(([index, text]) => right.get(index) === text);
}

type MediaDecoder = NonNullable<Parameters<typeof contextToHost>[1]["decodeMediaMessage"]>;

// The server supplies its own Effect module to plugins. Decode with that
// instance so media Assets are constructed by the server's schema, not ours.
// Only media restored from an archive needs it, so a failed import must not
// cancel the whole context transform.
let mediaDecoder: Promise<MediaDecoder | undefined> | undefined;
function hostMediaDecoder(logger: Logger): Promise<MediaDecoder | undefined> {
  return mediaDecoder ??= import("effect").then(
    ({ Schema }): MediaDecoder => (schema, fields) =>
      Schema.decodeUnknownSync(Schema.toCodecJson(schema as never))(fields) as V2Message,
    error => {
      logger.warn("ctx-v2: the host Effect module is unavailable; restored images use plain message copies", error);
      return undefined;
    },
  );
}

type V1Hook = (input: unknown, output?: unknown) => Promise<void>;

interface V1ToolDefinition {
  description: string;
  args: Record<string, unknown>;
  /** Top-level argument names the model must supply (V1 hosts ignore this). */
  required?: readonly string[];
  execute(args: unknown, context: Record<string, unknown>): Promise<string | { title?: string; output: string; metadata?: Record<string, unknown> }>;
}

interface V1Hooks {
  "experimental.chat.messages.transform": V1Hook;
  "experimental.chat.system.transform": V1Hook;
  event: (input: { event: { type: string; properties: Record<string, unknown> } }) => Promise<void>;
  config: (input: Record<string, unknown>) => Promise<void>;
  "command.execute.before": V1Hook;
  "tool.execute.before": V1Hook;
  tool: Record<string, V1ToolDefinition>;
}

interface Logger {
  warn(message: string, error?: unknown): void;
  info(message: string): void;
  debug(message: string): void;
}

/**
 * V1 command responses that are model prompts rather than status notes. V1
 * replaced the command's user message with this text; every other response
 * (stats, restore/re-apply, export, errors, no-ops) is a local status note.
 */
const MODEL_FACING_COMMAND_TEXT = new Map<string, (text: string) => boolean>([
  ["ctx-compress", text => text.startsWith("[Manual compress trigger]")],
  ["ctx-import", text => /^ctx-import: (imported|already imported)/.test(text)],
]);

/** V1 tool-class names whose V2 built-in tool was renamed. */
const TOOL_CLASS_ALIASES: Array<[v1: string, v2: string]> = [
  ["bash", "shell"],
  ["apply_patch", "patch"],
];

export interface CtxV2PluginDependencies {
  /** V1 hook factory; injectable for tests. */
  v1Factory?: (input: unknown, options?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  logger?: Logger;
}

export interface CtxV2PluginDefinition {
  readonly id: string;
  readonly setup: (ctx: any) => Promise<() => Promise<void>>;
}

/**
 * Build the V2 plugin definition (`Plugin.define`-compatible: `{ id, setup }`).
 * `Plugin.define` from `@opencode/plugin` is the identity function, so the plain
 * object is used directly and the compiled entry has no runtime host import.
 */
export function createCtxV2Plugin(deps: CtxV2PluginDependencies = {}): CtxV2PluginDefinition {
  return {
    id: CTX_V2_PLUGIN_ID,
    async setup(rawCtx: unknown) {
      const ctx = rawCtx as V2PluginContextLike;
      const options = normalizeV2Options(ctx.options ?? {});
      const workerOptions = validateSummaryWorker((options.ctx as { summaryWorker?: unknown } | undefined)?.summaryWorker);
      let worker: V2SummaryWorkerTransport | undefined;
      if (workerOptions.enabled) {
        if ((options.ctx as { summaryWorker?: { sdkVersion?: unknown } }).summaryWorker?.sdkVersion !== undefined) {
          throw new Error("ctx.summaryWorker.sdkVersion is a legacy SDK option; omit it for the native V2 worker");
        }
        assertWorkerCapabilities(ctx);
        await registerWorkerAgent(ctx);
        const separator = workerOptions.model.indexOf("/");
        worker = new V2SummaryWorkerTransport(ctx, { providerID: workerOptions.model.slice(0, separator), id: workerOptions.model.slice(separator + 1) });
        await ctx.session.hook("title", event => {
          if (isSummaryWorkerSession(event.sessionID)) event.result = SUMMARY_TITLE;
        });
        await ctx.session.hook("compaction", event => {
          if (isSummaryWorkerSession(event.sessionID)) throw new Error("Summary worker automatic compaction is disabled");
        });
      }
      const logger = deps.logger ?? consoleLogger(storageLogFile(options));
      const factory = deps.v1Factory ?? CtxPlugin;

      let hooks: V1Hooks | undefined;
      const runtime = new V2HostRuntime(ctx, {
        logger,
        onEvent: event => forwardEvent(event),
      });
      hooks = await factory(runtime.pluginInput(worker?.sessionFacade()), options) as unknown as V1Hooks;
      const v1 = hooks;
      const monitorOptions = validateMonitor((options.ctx as { monitor?: unknown } | undefined)?.monitor);
      const monitor = monitorOptions.enabled ? healthMonitor(storageRoot(options)) : undefined;

      async function forwardEvent(event: V2EventLike): Promise<void> {
        if (!hooks) return;
        const data = (event.data ?? {}) as Record<string, unknown>;
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
        if (!sessionID) return;
        if (event.type === "session.step.ended" && data.tokens) monitor?.usage(sessionID, data.tokens as V2TokenUsage);
        let status: string | undefined;
        if (event.type === "session.status") status = (data.status as { type?: string } | undefined)?.type;
        else if (event.type === "session.idle" || event.type.startsWith("session.execution.") && event.type !== "session.execution.started") status = "idle";
        else if (event.type === "session.execution.started") status = "busy";
        if (status === "idle" || status === "busy" || status === "retry") {
          await hooks.event({ event: { type: "session.status", properties: { sessionID, status: { type: status } } } });
        }
        if (status === "idle") void deliverHealthNotes(sessionID);
      }

      // ── Tools ───────────────────────────────────────────────────────────────
      const toolEntries = Object.entries(v1.tool ?? {});
      await ctx.tool.transform(editor => {
        for (const [name, definition] of toolEntries) editor.add(toV2Tool(name, definition, runtime));
      });

      // ── Commands ────────────────────────────────────────────────────────────
      const commandConfig: Record<string, unknown> = {};
      await v1.config(commandConfig);
      const commands = Object.entries((commandConfig.command ?? {}) as Record<string, { description?: string }>)
        .filter(([name]) => name.startsWith("ctx-"));
      await ctx.command.transform(editor => {
        for (const [name, definition] of commands) {
          editor.add({
            name,
            description: definition.description,
            execute: invocation => runCommand(name, invocation),
          });
        }
      });

      async function runCommand(name: string, invocation: V2CommandInvocation): Promise<void> {
        const sessionID = invocation.sessionID;
        if (isSummaryWorkerSession(sessionID)) return;
        const args = typeof invocation.prompt?.text === "string" ? invocation.prompt.text : "";
        if (name === "ctx-import") await seedImportInvocation(sessionID, args);
        const output: { parts: Array<{ id?: string; type: string; text?: string }> } = { parts: [] };
        try {
          await v1["command.execute.before"]({ command: name, sessionID, arguments: args }, output);
        } catch (error) {
          // V1 aborts local-only commands (ctx-ui) by throwing; V2 commands
          // simply return without contacting the model.
          if (name !== "ctx-ui") logger.warn(`ctx-v2: /${name} failed`, error);
          return;
        }
        const text = output.parts
          .filter(part => part.type === "text" && typeof part.text === "string" && part.text.length > 0)
          .map(part => part.text as string)
          .join("\n");
        if (!text) return;
        const modelFacing = MODEL_FACING_COMMAND_TEXT.get(name)?.(text) === true;
        try {
          if (modelFacing) {
            await ctx.session.prompt({ sessionID, text, ...(invocation.delivery ? { delivery: invocation.delivery } : {}) });
          } else {
            await ctx.session.synthetic({ sessionID, text, description: `/${name}`, resume: false });
          }
        } catch (error) {
          logger.warn(`ctx-v2: could not deliver /${name} result`, error);
        }
      }

      /**
       * V1 `/ctx-import` requires the new chat to contain exactly the invocation
       * message. V2 commands do not create one, so record it as a synthetic
       * message and wait (bounded) until it is visible in session history.
       */
      async function seedImportInvocation(sessionID: string, args: string): Promise<void> {
        const text = `/ctx-import${args.trim() ? ` ${args.trim()}` : ""}`;
        try {
          if ((await runtime.history(sessionID)).length > 0) return;
          await ctx.session.synthetic({ sessionID, text, description: "/ctx-import", resume: false });
          for (let attempt = 0; attempt < 30; attempt++) {
            if ((await runtime.history(sessionID)).length > 0) return;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        } catch (error) {
          logger.warn("ctx-v2: could not record the /ctx-import invocation", error);
        }
      }

      // ── Context (system accounting + message pipeline) ──────────────────────
      /** Message ids hidden by each session's previous request, newest session last. */
      const hiddenBySession = new Map<string, ReadonlySet<string>>();
      function rememberHidden(sessionID: string, hidden: ReadonlySet<string>): void {
        hiddenBySession.delete(sessionID);
        hiddenBySession.set(sessionID, hidden);
        if (hiddenBySession.size > MAX_HIDDEN_SESSIONS) hiddenBySession.delete(hiddenBySession.keys().next().value!);
      }

      async function rootSession(sessionID: string): Promise<string> {
        let root = sessionID;
        for (let depth = 0; depth < 8; depth++) {
          const parent = await runtime.parentOf(root);
          if (!parent) break;
          root = parent;
        }
        return root;
      }

      /**
       * Tell the user about possible plugin bugs. Only an idle chat gets a note: inside
       * a tool loop it would be sent to the model and could cost the provider cache.
       * Users do not read subagent chats, so their findings go to the parent.
       */
      async function deliverHealthNotes(idleID: string): Promise<void> {
        if (!monitor || !monitorOptions.notify) return;
        try {
          const due: string[] = [];
          for (const id of monitor.pendingSessions()) {
            // Session calls only work from the plugin instance that serves the chat.
            if (hiddenBySession.has(id) && await rootSession(id) === idleID) due.push(id);
          }
          if (due.length === 0 || runtime.status(idleID) !== "idle") return;
          const findings = monitor.take(due);
          if (findings.length === 0) return;
          await ctx.session.synthetic({ sessionID: idleID, text: healthNote(findings, idleID), description: "ctx health", resume: false });
        } catch (error) {
          logger.warn("ctx-v2: could not deliver a health note", error);
        }
      }

      function watchPrompt(sessionID: string, model: V2ModelRef | undefined, messages: V2Message[], head: string[]): void {
        try {
          monitor?.sent(sessionID, { model: `${model?.providerID}/${model?.id}`, ...promptDigests(messages, head) });
        } catch (error) {
          logger.debug(`ctx-v2: prompt check skipped: ${String(error)}`);
        }
      }

      await ctx.session.hook("context", event => onContext(event));

      async function onContext(event: {
        sessionID: string;
        model?: V2ModelRef;
        system?: Array<{ type: string; text?: string }>;
        messages: V2Message[];
        tools?: Record<string, unknown>;
        agent?: string;
      }): Promise<void> {
        const sessionID = event.sessionID;
        if (typeof sessionID !== "string" || !Array.isArray(event.messages)) return;
        // Fail closed outside the fail-open parent transform catch. Worker errors
        // must abort generation, not send inherited context or tool authority.
        if (isSummaryWorkerSession(sessionID)) {
          if (!worker) throw new Error("Summary worker belongs to a retired plugin owner");
          worker.context(event);
          return;
        }
        if (worker) await runtime.observe({ type: "session.execution.started", data: { sessionID } }, false);
        const started = Date.now();
        const inputCount = event.messages.length;
        try {
          const model = event.model;
          const limit = await runtime.contextLimit(model);
          const system = (event.system ?? [])
            .map(part => (typeof part?.text === "string" ? part.text : ""))
            .filter(text => text.length > 0);
          // The V1 system hook only measures its input, so request text without a
          // host entry is counted there instead of inflating the learned ratio.
          const measureOverhead = (trimmed: ReadonlyMap<number, string>, beforeMessages: boolean) =>
            v1["experimental.chat.system.transform"](
              {
                sessionID,
                ...(beforeMessages ? { ctxBeforeMessages: true } : {}),
                model: { id: model?.id, providerID: model?.providerID, ...(limit ? { limit: { context: limit } } : {}) },
              },
              { system: [...system, ...unmanagedMessageTexts(event.messages, trimmed), ...toolSchemaTexts(event.tools)] },
            );
          const expected = trimNotices(event.messages, hiddenBySession.get(sessionID) ?? new Set());
          await measureOverhead(expected, true);

          const plan = contextToHost(event.messages, {
            sessionID,
            model,
            tokensFor: id => runtime.usageFor(sessionID, id),
            projectRoot: runtime.projectRoot,
            ...(event.messages.some(message => message?.constructor && "ast" in message.constructor)
              ? { decodeMediaMessage: await hostMediaDecoder(logger) } : {}),
          });
          if (plan.entries.length === 0) return;
          const output = { messages: plan.entries };
          await v1["experimental.chat.messages.transform"]({ sessionID }, output);
          const visible = new Set(output.messages.map(entry => entry.info.id));
          const hidden = new Set([...plan.origins.keys()].filter(id => !visible.has(id)));
          rememberHidden(sessionID, hidden);
          const trimmed = trimNotices(event.messages, hidden);
          // This request hid or restored messages: correct the estimate measured above.
          if (!sameNotices(expected, trimmed)) await measureOverhead(trimmed, false);
          const next = contextFromHost(output.messages, withTrimmedNotices(plan, trimmed));
          event.messages.splice(0, event.messages.length, ...next);
          watchPrompt(sessionID, model, event.messages, [...system, ...toolSchemaTexts(event.tools)]);
        } catch (error) {
          // Never break a turn: on any failure the host request stays unmodified.
          logger.warn("ctx-v2: context transform failed; sending unmodified context", error);
          rememberHidden(sessionID, new Set());
          monitor?.failure(sessionID, "unmanaged-request");
        } finally {
          const elapsed = Date.now() - started;
          monitor?.timing(sessionID, { slow: elapsed >= SLOW_CONTEXT_MS, elapsedMs: elapsed, messages: inputCount });
          if (elapsed >= SLOW_CONTEXT_MS) {
            logger.info(`ctx-v2: slow context transform ${elapsed}ms for ${sessionID} (${inputCount} -> ${event.messages.length} messages)`);
          }
        }
      }

      // ── Tool execution hooks ────────────────────────────────────────────────
      await ctx.tool.hook("execute.before", async (event: { tool: string; sessionID: string; id: string; input: unknown }) => {
        if (isSummaryWorkerSession(event.sessionID)) throw new Error("Tools are disabled in summary worker sessions");
        await v1["tool.execute.before"](
          { tool: event.tool, sessionID: event.sessionID, callID: event.id },
          { args: event.input },
        );
      });
      await ctx.tool.hook("execute.after", async (event: { tool: string; sessionID: string; status: string }) => {
        if (isSummaryWorkerSession(event.sessionID)) return;
        if (event.tool !== "compress" || event.status !== "completed") return;
        await v1.event({
          event: {
            type: "message.part.updated",
            properties: { part: { type: "tool", tool: "compress", sessionID: event.sessionID } },
          },
        });
      });

      // ── Events and cleanup ──────────────────────────────────────────────────
      const controller = new AbortController();
      runtime.start(controller.signal);
      logger.info(`ctx-v2: loaded for ${runtime.directory} (${toolEntries.length} tools, ${commands.length} commands)`);

      return async () => {
        controller.abort();
        await runtime.stopped();
        try {
          await v1.event({ event: { type: "server.instance.disposed", properties: { directory: runtime.directory } } });
        } catch (error) {
          logger.warn("ctx-v2: cleanup failed", error);
        }
        hooks = undefined;
      };
    },
  };
}

function toV2Tool(name: string, definition: V1ToolDefinition, runtime: V2HostRuntime): Record<string, unknown> {
  return {
    name,
    description: definition.description,
    input: {
      type: "object",
      properties: definition.args ?? {},
      ...(definition.required?.length ? { required: [...definition.required] } : {}),
    },
    // Direct model-visible tools like OpenCode's own read/edit/shell; Code Mode
    // would hide them behind `execute`, which context-manager nudges never mention.
    options: { codemode: false },
    async execute(input: unknown, context: {
      sessionID: string; messageID: string; agent: string; id: string; signal?: AbortSignal;
      progress?: (update: Record<string, unknown>) => Promise<void>;
    }) {
      if (isSummaryWorkerSession(context.sessionID)) throw new Error("Context tools are disabled in summary worker sessions");
      const result = await definition.execute(input ?? {}, {
        sessionID: context.sessionID,
        messageID: context.messageID,
        agent: context.agent,
        callID: context.id,
        directory: runtime.directory,
        worktree: runtime.projectRoot,
        abort: context.signal ?? new AbortController().signal,
        metadata: (update: { title?: string; metadata?: Record<string, unknown> }) => {
          void context.progress?.({ ...(update?.metadata ?? {}), ...(update?.title ? { title: update.title } : {}) })
            ?.catch(() => undefined);
        },
        ask: async () => undefined,
      });
      if (typeof result === "string") return { content: result };
      return {
        content: result.output,
        ...(result.title || result.metadata
          ? { metadata: { ...(result.metadata ?? {}), ...(result.title ? { title: result.title } : {}) } }
          : {}),
      };
    },
  };
}

/**
 * Copy V2 plugin options into V1 factory options. The V1 tuple options object
 * (`{ "ctx": { ... } }`) is accepted unchanged; V1 tool-class names whose V2
 * built-in was renamed (`bash` → `shell`, `apply_patch` → `patch`) are mirrored
 * when the V2 name is not configured explicitly.
 */
export function normalizeV2Options(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(options ?? {})) as Record<string, unknown>;
  const managerOptions = copy.ctx;
  if (!managerOptions || typeof managerOptions !== "object" || Array.isArray(managerOptions)) return copy;
  const aliasClasses = (layer: unknown) => {
    if (!layer || typeof layer !== "object") return;
    const classes = (layer as { toolClasses?: unknown }).toolClasses;
    if (!classes || typeof classes !== "object" || Array.isArray(classes)) return;
    const record = classes as Record<string, unknown>;
    for (const [v1, v2] of TOOL_CLASS_ALIASES) {
      if (record[v1] !== undefined && record[v2] === undefined) record[v2] = structuredClone(record[v1]);
    }
  };
  const root = managerOptions as Record<string, unknown>;
  aliasClasses(root);
  for (const key of ["providers", "models"]) {
    const layers = root[key];
    if (layers && typeof layers === "object" && !Array.isArray(layers)) {
      for (const layer of Object.values(layers as Record<string, unknown>)) aliasClasses(layer);
    }
  }
  return copy;
}

function storageRoot(options: Record<string, unknown>): string {
  const managerOptions = options.ctx as { storagePath?: unknown } | undefined;
  return resolveStorageDir(typeof managerOptions?.storagePath === "string" ? managerOptions.storagePath : undefined);
}

function storageLogFile(options: Record<string, unknown>): string {
  return ctxLogFile(storageRoot(options));
}

/** Console plus the shared context-manager log file (V2 services discard plugin console output). */
function consoleLogger(filePath: string): Logger {
  return {
    warn: (message, error) => {
      console.warn(`[ctx-v2] ${message}`, error ?? "");
      appendLogLine(filePath, "WARN", `[ctx-v2] ${message}`, error === undefined ? [] : [error]);
    },
    info: message => {
      console.info(`[ctx-v2] ${message}`);
      appendLogLine(filePath, "INFO", `[ctx-v2] ${message}`, []);
    },
    debug: () => undefined,
  };
}

/** Default V2 plugin definition. */
export const CtxV2Plugin = createCtxV2Plugin();
