import type { ReactElement, ReactNode } from "react";
import type { BadgeTone } from "../format.ts";

export function StatusBadge({
  tone,
  children,
}: {
  readonly tone: BadgeTone;
  readonly children: ReactNode;
}): ReactElement {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
