import "@fontsource-variable/inter"; // bundled locally: same look on Windows, macOS, Linux; no network
import "@fontsource-variable/inter-tight";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { isTauri } from "./api";
import { CrashGuard } from "./Crash";
import { guardWindow } from "./shell";
import "./styles.css";

if (isTauri) guardWindow();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CrashGuard>
      <App />
    </CrashGuard>
  </StrictMode>,
);
