import "@fontsource-variable/inter"; // bundled locally: same look on Windows, macOS, Linux; no network
import "@fontsource-variable/inter-tight";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
