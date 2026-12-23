import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/App";
import { AlertLandingPage, resolveAlertLandingMode } from "@/components/alert-pages";
import { extractAndClearLocationToken } from "@/lib/alerts";
import "@/index.css";

const landingMode = resolveAlertLandingMode(window.location.pathname);
const initialAlertToken = landingMode ? extractAndClearLocationToken() : "";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {landingMode ? (
      <AlertLandingPage initialMode={landingMode} initialToken={initialAlertToken} />
    ) : (
      <App />
    )}
  </StrictMode>,
);
