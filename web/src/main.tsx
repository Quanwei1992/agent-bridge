import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { consumeTokenFromHash } from "./api/client.ts";
import "./styles.css";

consumeTokenFromHash();

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Agent Bridge UI root element is missing.");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
