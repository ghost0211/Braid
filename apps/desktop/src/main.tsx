import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles/tokens.css";
import "./styles/ui.css";
import "./styles/shell.css";

const root = document.getElementById("root");

if (!root) {
  throw new Error("Missing Braid root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
