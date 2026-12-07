import { BridgeError, errorKind } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { discoverOpenCodeService, type OpenCodeServiceDescriptor } from "./discovery.js";
import type {
  DesktopCapabilities,
  DesktopGateway,
  DesktopProbeResult,
  NativeInboxItem,
  NativeMessage,
  NativeMessagePage,
  NativeProjectInfo,
  NativeSessionInfo,
  NativeSessionTime,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1_048_576;
const INFO_TIMEOUT_MS = 3_000;
const OPENAPI_TIMEOUT_MS = 5_000;

export interface OpenCodeServerClientOptions {
  readonly discover?: () => OpenCodeServiceDescriptor;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly now?: () => Date;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const item = record(value)?.[key];
  return typeof item === "string" && item.length > 0 ? item : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  const item = record(value)?.[key];
  return typeof item === "number" && Number.isFinite(item) ? item : undefined;
}

function arrayField(value: unknown, key: string): unknown[] | undefined {
  const item = record(value)?.[key];
  return Array.isArray(item) ? item : undefined;
}

function failed(code: string, message: string, details?: Record<string, unknown>): BridgeError {
  return new BridgeError(message, {
    code,
    ...(details === undefined ? {} : { details }),
  });
}

function parseTime(value: unknown): NativeSessionTime {
  const time = record(value);
  if (time === undefined) return {};
  return {
    ...(numberField(time, "created") === undefined
      ? {}
      : { created: numberField(time, "created") as number }),
    ...(numberField(time, "updated") === undefined
      ? {}
      : { updated: numberField(time, "updated") as number }),
    ...(numberField(time, "busy") === undefined
      ? {}
      : { busy: numberField(time, "busy") as number }),
    ...(numberField(time, "idle") === undefined
      ? {}
      : { idle: numberField(time, "idle") as number }),
    ...(numberField(time, "viewed") === undefined
      ? {}
      : { viewed: numberField(time, "viewed") as number }),
    ...(numberField(time, "archived") === undefined
      ? {}
      : { archived: numberField(time, "archived") as number }),
  };
}

function parseSession(value: unknown): NativeSessionInfo {
  const data = record(value)?.data ?? value;
  const session = record(data);
  if (session === undefined) {
    throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode returned an invalid session response.");
  }

  const id = stringField(session, "id");
  const projectID = stringField(session, "projectID");
  const location = record(session.location);
  const directory = location === undefined ? undefined : stringField(location, "directory");
  if (id === undefined || projectID === undefined || directory === undefined) {
    throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode returned an incomplete session response.");
  }

  const model = record(session.model);
  const outcome = stringField(session, "outcome");
  return {
    id,
    projectID,
    directory,
    ...(stringField(session, "title") === undefined
      ? {}
      : { title: stringField(session, "title") as string }),
    ...(stringField(session, "parentID") === undefined
      ? {}
      : { parentID: stringField(session, "parentID") as string }),
    ...(stringField(session, "agent") === undefined
      ? {}
      : { agent: stringField(session, "agent") as string }),
    ...(model === undefined
      ? {}
      : {
          model: {
            id: stringField(model, "id") ?? "",
            providerID: stringField(model, "providerID") ?? "",
            ...(stringField(model, "variant") === undefined
              ? {}
              : { variant: stringField(model, "variant") as string }),
          },
        }),
    time: parseTime(session.time),
    ...(outcome === "succeeded" || outcome === "failed" || outcome === "interrupted"
      ? { outcome }
      : {}),
  };
}

function parseProject(value: unknown): NativeProjectInfo | undefined {
  const project = record(value);
  if (project === undefined) return undefined;
  const id = stringField(project, "id");
  const canonical = stringField(project, "canonical");
  if (id === undefined || canonical === undefined) return undefined;
  const time = record(project.time);
  const updatedAt = time === undefined ? undefined : numberField(time, "updated");
  return {
    id,
    canonical,
    ...(stringField(project, "name") === undefined
      ? {}
      : { name: stringField(project, "name") as string }),
    ...(stringField(project, "vcs") === undefined
      ? {}
      : { vcs: stringField(project, "vcs") as string }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

function parseAssistantMessages(value: unknown): NativeMessagePage {
  const body = record(value);
  const items = body === undefined ? undefined : arrayField(body, "data");
  if (items === undefined) {
    throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode returned an invalid message response.");
  }

  const messages: NativeMessage[] = [];
  for (const item of items) {
    const message = record(item);
    if (message === undefined || message.type !== "assistant") continue;
    const id = stringField(message, "id");
    if (id === undefined) continue;

    const content = arrayField(message, "content") ?? [];
    const texts: string[] = [];
    const tools = new Set<string>();
    for (const part of content) {
      const entry = record(part);
      if (entry === undefined) continue;
      if (entry.type === "text" && typeof entry.text === "string") texts.push(entry.text);
      if (entry.type === "tool" && typeof entry.name === "string" && tools.size < 50) {
        tools.add(entry.name);
      }
    }

    const time = parseTime(message.time);
    messages.push({
      id,
      type: "assistant",
      createdAt: new Date(time.created ?? 0).toISOString(),
      ...(texts.length === 0 ? {} : { text: texts.join("\n") }),
      ...(tools.size === 0 ? {} : { tools: [...tools] }),
      ...(stringField(message, "finish") === undefined
        ? {}
        : { finish: stringField(message, "finish") as string }),
      ...(record(message.error) === undefined
        ? {}
        : { errorCode: stringField(record(message.error), "type") ?? "AGENT_ERROR" }),
    });
  }

  const cursor = record(body?.cursor);
  return {
    messages,
    ...(stringField(cursor, "next") === undefined
      ? {}
      : { nextCursor: stringField(cursor, "next") as string }),
  };
}

function parseInbox(value: unknown): NativeInboxItem[] {
  const body = record(value);
  const items = body === undefined ? undefined : arrayField(body, "data");
  if (items === undefined) {
    throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode returned an invalid inbox response.");
  }

  const result: NativeInboxItem[] = [];
  for (const item of items) {
    const entry = record(item);
    if (entry === undefined) continue;
    const id = stringField(entry, "id");
    const type = stringField(entry, "type");
    const delivery = stringField(entry, "delivery");
    if (id === undefined || type === undefined) continue;
    const payload = record(entry.payload);
    const text = payload === undefined ? undefined : stringField(payload, "text");
    const time = parseTime(entry.time);
    result.push({
      id,
      type,
      delivery: delivery === "steer" ? "steer" : "queue",
      createdAt: new Date(time.created ?? 0).toISOString(),
      ...(text === undefined ? {} : { text }),
    });
  }
  return result;
}

function openApiCapabilities(
  openapi: unknown,
  version: string,
): { capabilities: DesktopCapabilities; warnings: string[] } {
  const paths = record(openapi)?.paths;
  const pathRecord = record(paths);
  const has = (path: string, method: string): boolean =>
    pathRecord !== undefined && record(pathRecord[path])?.[method] !== undefined;

  const knownVersion = /^2\.4\./.test(version);
  const create = has("/api/session", "post");
  const read =
    has("/api/session/{sessionID}", "get") && has("/api/session/{sessionID}/message", "get");
  const inbox = has("/api/session/{sessionID}/inbox", "get");
  const prompt = has("/api/session/{sessionID}/prompt", "post");
  const promptPost =
    pathRecord === undefined ? undefined : record(pathRecord["/api/session/{sessionID}/prompt"]);
  const promptBody = record(record(promptPost)?.post);
  const requestBody = record(promptBody?.requestBody);
  const content = record(requestBody?.content);
  const jsonContent = record(content?.["application/json"]);
  const schema = record(jsonContent?.schema);
  const properties = record(schema?.properties);
  const resumeSupported = properties?.resume !== undefined;

  const base: DesktopCapabilities = {
    nativeSessionCreate: create ? "supported" : "unverified",
    nativeSessionRead: read ? "supported" : "unverified",
    queuedInput: prompt && inbox && resumeSupported ? "supported" : "unverified",
    composerDraftExistingSession: "unsupported",
    composerDraftNewSession: knownVersion ? "partial" : "unverified",
    desktopOpen: knownVersion ? "partial" : "unverified",
    desktopOpenConfirmed: "unsupported",
  };

  const warnings = [
    "OpenCode HTTP API is experimental and may change without notice.",
    "OpenCode 2.4.x has no public API for writing an existing session's composer draft.",
    "OpenCode 2.4.x has no public navigation acknowledgement.",
  ];
  return { capabilities: base, warnings };
}

function defaultCapabilities(): DesktopCapabilities {
  return {
    nativeSessionCreate: "unverified",
    nativeSessionRead: "unverified",
    queuedInput: "unverified",
    composerDraftExistingSession: "unsupported",
    composerDraftNewSession: "unverified",
    desktopOpen: "unverified",
    desktopOpenConfirmed: "unsupported",
  };
}

function mapHttpError(status: number, path: string): BridgeError {
  if (status === 401) {
    return failed("DESKTOP_AUTH_FAILED", "OpenCode Desktop server authentication failed.");
  }
  if (status === 404) {
    return path.includes("/api/session")
      ? failed("NATIVE_SESSION_NOT_FOUND", "The native session was not found.")
      : failed("DESKTOP_NOT_FOUND", "The requested OpenCode Desktop resource was not found.");
  }
  if (status === 409) {
    return path.includes("/prompt")
      ? failed("NATIVE_SESSION_BUSY", "The native session is busy.")
      : failed("DESKTOP_CONFLICT", "OpenCode Desktop reported a conflict.");
  }
  if (status === 400) {
    return failed("DESKTOP_INVALID_REQUEST", "OpenCode Desktop rejected the request.");
  }
  if (status === 503) {
    return failed("DESKTOP_SERVER_UNAVAILABLE", "OpenCode Desktop server is unavailable.");
  }
  return failed("DESKTOP_SERVER_ERROR", "OpenCode Desktop server returned an error.", { status });
}

export class OpenCodeServerClient implements DesktopGateway {
  private readonly discover: () => OpenCodeServiceDescriptor;
  private readonly logger?: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly now: () => Date;
  private descriptor?: OpenCodeServiceDescriptor;

  constructor(options: OpenCodeServerClientOptions = {}) {
    this.discover =
      options.discover ??
      (() => discoverOpenCodeService({ env: process.env, explicitUrl: undefined }));
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.now = options.now ?? (() => new Date());
  }

  private ensureDescriptor(): OpenCodeServiceDescriptor {
    if (this.descriptor !== undefined) return this.descriptor;
    const descriptor = this.discover();
    this.descriptor = descriptor;
    return descriptor;
  }

  private authHeader(descriptor: OpenCodeServiceDescriptor): string {
    return `Basic ${Buffer.from(`opencode:${descriptor.password}`, "utf8").toString("base64")}`;
  }

  private async requestOnce(
    method: "GET" | "POST" | "DELETE" | "PATCH",
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const descriptor = this.ensureDescriptor();
    const url = new URL(path, descriptor.url);
    if (url.origin !== descriptor.url) {
      throw failed("DESKTOP_INVALID_REQUEST", "OpenCode Desktop request URL is invalid.");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: this.authHeader(descriptor),
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw failed("DESKTOP_TIMEOUT", "OpenCode Desktop request timed out.");
      }
      this.logger?.debug("desktop request failed", { error: errorKind(error) });
      throw failed("DESKTOP_SERVER_UNAVAILABLE", "OpenCode Desktop server is unavailable.");
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > this.maxResponseBytes) {
      throw failed("DESKTOP_RESPONSE_TOO_LARGE", "OpenCode Desktop response was too large.");
    }

    if (!response.ok) throw mapHttpError(response.status, path);
    if (text.trim().length === 0) return undefined;

    try {
      return JSON.parse(text);
    } catch {
      throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode Desktop returned invalid JSON.");
    }
  }

  private async request(
    method: "GET" | "POST" | "DELETE" | "PATCH",
    path: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    try {
      return await this.requestOnce(method, path, body, timeoutMs);
    } catch (error) {
      if (
        error instanceof BridgeError &&
        error.code === "DESKTOP_AUTH_FAILED" &&
        this.descriptor?.source === "discovery"
      ) {
        this.descriptor = undefined;
        try {
          return await this.requestOnce(method, path, body, timeoutMs);
        } catch (retryError) {
          if (retryError instanceof BridgeError && retryError.code === "DESKTOP_AUTH_FAILED") {
            throw retryError;
          }
          throw retryError;
        }
      }
      throw error;
    }
  }

  private async info(): Promise<{ version: string; pid?: number }> {
    const descriptor = this.ensureDescriptor();
    const value = await this.request("GET", "/api/info", undefined, INFO_TIMEOUT_MS);
    const info = record(value);
    const version = info === undefined ? undefined : stringField(info, "version");
    if (version === undefined) {
      throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode Desktop returned invalid server info.");
    }
    const pid = numberField(info, "pid");
    if (descriptor.pid > 0 && pid !== undefined && pid !== descriptor.pid) {
      this.descriptor = undefined;
      throw failed(
        "DESKTOP_SERVER_UNAVAILABLE",
        "OpenCode Desktop server changed; retry the operation.",
      );
    }
    return {
      version,
      ...(pid === undefined ? {} : { pid }),
    };
  }

  private async openapi(): Promise<unknown> {
    return this.request("GET", "/openapi.json", undefined, OPENAPI_TIMEOUT_MS);
  }

  async probe(): Promise<DesktopProbeResult> {
    const checkedAt = this.now().toISOString();
    try {
      const info = await this.info();
      this.descriptor = {
        ...(this.descriptor ?? {
          id: "discovered",
          version: info.version,
          url: "",
          pid: 0,
          password: "",
          source: "discovery",
        }),
        version: info.version,
      };

      let openapi: unknown;
      try {
        openapi = await this.openapi();
      } catch (error) {
        this.logger?.debug("desktop openapi probe failed", { error: errorKind(error) });
        openapi = undefined;
      }

      const { capabilities, warnings } = openApiCapabilities(openapi, info.version);
      return {
        configured: true,
        available: true,
        serverConnected: true,
        version: info.version,
        stale: false,
        capabilities,
        warnings,
        checkedAt,
      };
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : "DESKTOP_SERVER_UNAVAILABLE";
      return {
        configured: true,
        available: false,
        serverConnected: false,
        stale: false,
        errorCode: code,
        capabilities: defaultCapabilities(),
        warnings: ["OpenCode Desktop server is not available."],
        checkedAt,
      };
    }
  }

  async resolveProject(directory: string): Promise<NativeProjectInfo | undefined> {
    let value: unknown;
    try {
      value = await this.request(
        "GET",
        `/api/location?location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
      );
    } catch (error) {
      if (error instanceof BridgeError && error.code === "DESKTOP_NOT_FOUND") return undefined;
      throw error;
    }

    const body = record(value);
    const project = body === undefined ? undefined : record(body.project);
    const parsed = parseProject(project);
    if (parsed === undefined) {
      throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode returned an invalid project response.");
    }
    return parsed;
  }

  async listProjects(): Promise<readonly NativeProjectInfo[]> {
    let value: unknown;
    try {
      value = await this.request("GET", "/api/project");
    } catch (error) {
      // Older releases may not expose the project list. Session creation still
      // works; validation then falls back to the location/project id it saw.
      if (error instanceof BridgeError && error.code === "DESKTOP_NOT_FOUND") return [];
      throw error;
    }

    const items = Array.isArray(value) ? value : arrayField(value, "data");
    if (items === undefined) {
      throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode returned an invalid project list.");
    }

    const projects: NativeProjectInfo[] = [];
    for (const item of items) {
      const project = parseProject(item);
      if (project !== undefined) projects.push(project);
    }
    return projects;
  }

  async createSession(input: {
    readonly id: string;
    readonly title: string;
    readonly directory: string;
  }): Promise<NativeSessionInfo> {
    const value = await this.request("POST", "/api/session", {
      id: input.id,
      title: input.title,
      location: { directory: input.directory },
    });
    return parseSession(value);
  }

  async getSession(sessionId: string): Promise<NativeSessionInfo> {
    const value = await this.request("GET", `/api/session/${encodeURIComponent(sessionId)}`);
    return parseSession(value);
  }

  async listMessages(
    sessionId: string,
    query: { readonly limit?: number; readonly cursor?: string } = {},
  ): Promise<NativeMessagePage> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    params.set("order", "desc");
    const suffix = params.toString();
    const value = await this.request(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message${suffix.length === 0 ? "" : `?${suffix}`}`,
    );
    return parseAssistantMessages(value);
  }

  async listInbox(sessionId: string): Promise<readonly NativeInboxItem[]> {
    const value = await this.request("GET", `/api/session/${encodeURIComponent(sessionId)}/inbox`);
    return parseInbox(value);
  }

  async enqueuePrompt(
    sessionId: string,
    input: { readonly messageId: string; readonly text: string },
  ): Promise<NativeInboxItem> {
    const value = await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        id: input.messageId,
        text: input.text,
        delivery: "queue",
        resume: false,
      },
    );
    const item = parseInbox({ data: [record(value)?.data] }).at(0);
    if (item === undefined) {
      throw failed("DESKTOP_INVALID_RESPONSE", "OpenCode did not return the queued inbox item.");
    }
    return item;
  }

  /** Diagnostic helper; never returns the descriptor password. */
  hasDiscoveredServer(): boolean {
    return this.descriptor !== undefined;
  }
}
