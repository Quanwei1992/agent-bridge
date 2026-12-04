import type { ReactElement } from "react";

export function EmptyState({
  title,
  description,
}: {
  readonly title: string;
  readonly description?: string;
}): ReactElement {
  return (
    <div className="empty-state">
      <strong>{title}</strong>
      {description !== undefined && <span>{description}</span>}
    </div>
  );
}
