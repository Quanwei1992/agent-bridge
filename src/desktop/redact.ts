const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces known workspace roots without disturbing Markdown or Unicode. */
export function redactWorkspaceRoot(value: string, workspaceRoot: string): string {
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  if (root.length === 0) return value;

  const variants = new Set<string>([root]);
  if (root.includes("\\")) variants.add(root.replaceAll("\\", "/"));
  if (root.includes("/")) variants.add(root.replaceAll("/", "\\"));

  let result = value;
  for (const variant of variants) {
    result = result.replace(
      new RegExp(escapeRegExp(variant), process.platform === "win32" ? "gi" : "g"),
      "<workspace>",
    );
  }
  return result;
}

/** Best-effort sanitisation for model text returned through MCP. */
export function sanitizeDesktopText(value: string, workspaceRoot: string): string {
  return redactWorkspaceRoot(
    value.replace(ANSI_ESCAPE_PATTERN, "").replace(/\0/g, ""),
    workspaceRoot,
  )
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/gi, "<home>")
    .replace(/\/(?:home|Users)\/[^/\s]+/g, "<home>");
}

export function capUtf8(
  value: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return { text: value, truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString("utf8"), truncated: true };
}
