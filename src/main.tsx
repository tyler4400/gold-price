import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { App } from "@/App";
import { AlertLandingPage, resolveAlertLandingMode } from "@/components/alert-pages";
import { extractAndClearLocationToken } from "@/lib/alerts";
import { useTheme } from "@/hooks/use-theme";
import { themes, defaultThemeSlug } from "./astryx-themes";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@/index.css";

const landingMode = resolveAlertLandingMode(window.location.pathname);
const initialAlertToken = landingMode ? extractAndClearLocationToken() : "";

function Root() {
  const { theme } = useTheme();
  return (
    <Theme theme={themes[defaultThemeSlug]} mode={theme}>
      {landingMode ? (
        <AlertLandingPage initialMode={landingMode} initialToken={initialAlertToken} />
      ) : (
        <App />
      )}
    </Theme>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
