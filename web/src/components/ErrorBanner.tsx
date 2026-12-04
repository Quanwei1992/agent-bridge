import type { ReactElement } from "react";

export function ErrorBanner({ message }: { readonly message: string }): ReactElement {
  return (
    <div className="banner banner-error" role="alert">
      {message}
    </div>
  );
}
