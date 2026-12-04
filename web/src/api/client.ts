import {
  UI_RPC_PATH,
  UI_TOKEN_HEADER,
  UI_TOKEN_STORAGE_KEY,
  type UiRpcMap,
  type UiRpcOp,
} from "../../../src/ui/contracts.ts";

export class UiApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "UiApiError";
    this.code = code;
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readUiToken(): string | undefined {
  try {
    return sessionStorage.getItem(UI_TOKEN_STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function hasUiToken(): boolean {
  return readUiToken() !== undefined;
}

export function clearUiToken(): void {
  try {
    sessionStorage.removeItem(UI_TOKEN_STORAGE_KEY);
  } catch {
    // Private browsing/storage policy: the token stays only in memory.
  }
  window.dispatchEvent(new Event("agent-bridge:unauthorized"));
}

/**
 * Consumes the per-start token from the URL fragment, stores it in
 * sessionStorage, and immediately removes it from the visible URL/history.
 */
export function consumeTokenFromHash(): void {
  const hash = window.location.hash;
  if (!hash.startsWith("#")) return;

  const params = new URLSearchParams(hash.slice(1));
  const token = params.get("token");
  if (token === null || token.length === 0) return;

  try {
    sessionStorage.setItem(UI_TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage failures; the API will show a token error.
  }

  window.history.replaceState(null, "", window.location.pathname);
}

type RpcArgs<K extends UiRpcOp> = UiRpcMap[K]["params"] extends undefined
  ? []
  : [params: UiRpcMap[K]["params"]];

export async function rpc<K extends UiRpcOp>(
  op: K,
  ...args: RpcArgs<K>
): Promise<UiRpcMap[K]["result"]> {
  const token = readUiToken();
  if (token === undefined) {
    throw new UiApiError(
      "UI_UNAUTHORIZED",
      "UI token is missing. Reopen the URL printed by agent-bridge start.",
      401,
    );
  }

  const body: { op: K; params?: unknown } = { op };
  if (args.length > 0) body.params = args[0];

  let response: Response;
  try {
    response = await fetch(UI_RPC_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [UI_TOKEN_HEADER]: token,
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new UiApiError("UI_NETWORK", "Cannot reach the local Agent Bridge service.", 0);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new UiApiError(
      "UI_BAD_RESPONSE",
      "Agent Bridge returned an unreadable response.",
      response.status,
    );
  }

  if (isRecord(payload) && payload.ok === true) {
    return payload.data as UiRpcMap[K]["result"];
  }

  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
  const code = typeof error?.code === "string" ? error.code : "UI_ERROR";
  const message = typeof error?.message === "string" ? error.message : "UI request failed.";

  if (response.status === 401) clearUiToken();
  throw new UiApiError(code, message, response.status);
}
