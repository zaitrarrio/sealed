import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { router } from "./App";
import { sweepOpfs } from "./lib/received";
import "./styles/app.css";
import "./styles/workspace.css";
import "./styles/signal.css";
import { signal } from "@sealed/tokens";
import { applyTheme } from "./theme";

document.documentElement.classList.add("signal");
for (const [name, value] of Object.entries({ bg: signal.background, "bg-raised": signal.panel, mint: signal.accent, text: signal.text })) {
  document.documentElement.style.setProperty("--" + name, value);
}
applyTheme();
void sweepOpfs();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
