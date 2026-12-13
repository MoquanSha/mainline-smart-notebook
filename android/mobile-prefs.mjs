import { useCallback, useEffect, useState } from "react";
import { AUTO_COLUMN } from "./smart-column-match.mjs";

export const MOBILE_PREFS_KEY = "mainline-android.ui-preferences-v1";

export const DEFAULT_MOBILE_PREFS = Object.freeze({
  themeStyle: "classic", // "classic" | "apple-light" | "apple-dark" | "apple-auto"
  defaultComposerColumn: AUTO_COLUMN, // "__auto__" | "__none__" | <columnId>
  defaultTodoSplitMode: "single", // "single" | "multi"
  aiPanelDefault: "collapsed", // "collapsed" | "expanded"
  todoDensity: "comfortable", // "comfortable" | "compact"
});

let systemUiPort = null;
let lastSystemDark = null;

function attachSystemUiListener() {
  if (typeof window === "undefined" || window.__mainlineSystemUiBound) return;
  window.__mainlineSystemUiBound = true;
  window.addEventListener("message", event => {
    if (event.data === "mainline.system.ui" && event.ports?.[0]) {
      systemUiPort = event.ports[0];
      systemUiPort.start?.();
      if (lastSystemDark !== null) {
        try { systemUiPort.postMessage(JSON.stringify({ op: "theme", dark: lastSystemDark })); } catch {}
      }
    }
  });
}

function pushSystemBarTheme(isDark) {
  lastSystemDark = Boolean(isDark);
  if (systemUiPort) {
    try { systemUiPort.postMessage(JSON.stringify({ op: "theme", dark: lastSystemDark })); } catch {}
  }
}

export function flushNativeCookies() {
  if (systemUiPort) {
    try { systemUiPort.postMessage(JSON.stringify({ op: "flushCookies" })); } catch {}
  }
}

export function loadMobilePreferences() {
  try {
    const raw = localStorage.getItem(MOBILE_PREFS_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_PREFS };
    const parsed = JSON.parse(raw);
    const themeStyle = ["classic", "apple-light", "apple-dark", "apple-auto"].includes(parsed?.themeStyle)
      ? parsed.themeStyle
      : DEFAULT_MOBILE_PREFS.themeStyle;
    const defaultComposerColumn = typeof parsed?.defaultComposerColumn === "string" && parsed.defaultComposerColumn.trim()
      ? parsed.defaultComposerColumn
      : DEFAULT_MOBILE_PREFS.defaultComposerColumn;
    const defaultTodoSplitMode = ["single", "multi"].includes(parsed?.defaultTodoSplitMode)
      ? parsed.defaultTodoSplitMode
      : DEFAULT_MOBILE_PREFS.defaultTodoSplitMode;
    const aiPanelDefault = ["collapsed", "expanded"].includes(parsed?.aiPanelDefault)
      ? parsed.aiPanelDefault
      : DEFAULT_MOBILE_PREFS.aiPanelDefault;
    const todoDensity = ["comfortable", "compact"].includes(parsed?.todoDensity)
      ? parsed.todoDensity
      : DEFAULT_MOBILE_PREFS.todoDensity;
    return { themeStyle, defaultComposerColumn, defaultTodoSplitMode, aiPanelDefault, todoDensity };
  } catch {
    return { ...DEFAULT_MOBILE_PREFS };
  }
}

export function saveMobilePreferences(next) {
  try {
    localStorage.setItem(MOBILE_PREFS_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota errors in restricted WebViews.
  }
}

export function applyMobileTheme(themeStyle, todoDensity) {
  if (typeof document === "undefined") return;
  const mq = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
  const resolved = themeStyle === "apple-auto"
    ? (mq?.matches ? "apple-dark" : "apple-light")
    : themeStyle;
  document.documentElement.dataset.uiTheme = resolved;
  document.documentElement.dataset.todoDensity = todoDensity || "comfortable";
  const isDark = resolved === "apple-dark";
  document.documentElement.style.colorScheme = isDark ? "dark" : "light";
  pushSystemBarTheme(isDark);
}

export function useMobilePreferences() {
  const [prefs, setPrefs] = useState(loadMobilePreferences);

  useEffect(() => {
    attachSystemUiListener();
    applyMobileTheme(prefs.themeStyle, prefs.todoDensity);
    if (prefs.themeStyle !== "apple-auto" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => applyMobileTheme("apple-auto", prefs.todoDensity);
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, [prefs.themeStyle, prefs.todoDensity]);

  const updatePrefs = useCallback(patch => {
    setPrefs(current => {
      const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
      saveMobilePreferences(next);
      return next;
    });
  }, []);

  return [prefs, updatePrefs];
}
