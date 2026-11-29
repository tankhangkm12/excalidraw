import { THEME } from "@excalidraw/excalidraw";
import { useEffect, useLayoutEffect, useState } from "react";

import type { Theme } from "@excalidraw/element/types";

import { atom, useAtom } from "./app-jotai";
import { STORAGE_KEYS } from "./app_constants";

const getDarkThemeMediaQuery = (): MediaQueryList | undefined =>
  window.matchMedia?.("(prefers-color-scheme: dark)");

const resolveInitialAppTheme = (): Theme | "system" => {
  try {
    return (
      (localStorage.getItem(STORAGE_KEYS.LOCAL_STORAGE_THEME) as
        | Theme
        | "system"
        | null) || THEME.LIGHT
    );
  } catch {
    return THEME.LIGHT;
  }
};

export const appThemeAtom = atom<Theme | "system">(resolveInitialAppTheme());

export const applyThemeToDocument = (resolved: Theme) => {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  root.classList.toggle("theme--dark", resolved === THEME.DARK);
  root.classList.toggle("theme--light", resolved === THEME.LIGHT);
  root.dataset.theme = resolved;
};

export const useHandleAppTheme = () => {
  const [appTheme, setAppTheme] = useAtom(appThemeAtom);
  const [editorTheme, setEditorTheme] = useState<Theme>(() =>
    appTheme === "system"
      ? getDarkThemeMediaQuery()?.matches
        ? THEME.DARK
        : THEME.LIGHT
      : appTheme,
  );

  useEffect(() => {
    const mediaQuery = getDarkThemeMediaQuery();

    const handleChange = (e: MediaQueryListEvent) => {
      const next = e.matches ? THEME.DARK : THEME.LIGHT;
      setEditorTheme(next);
      applyThemeToDocument(next);
    };

    if (appTheme === "system") {
      mediaQuery?.addEventListener("change", handleChange);
    }

    return () => {
      mediaQuery?.removeEventListener("change", handleChange);
    };
  }, [appTheme]);

  useLayoutEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.LOCAL_STORAGE_THEME, appTheme);
    } catch {
      // ignore storage errors
    }

    const resolved =
      appTheme === "system"
        ? getDarkThemeMediaQuery()?.matches
          ? THEME.DARK
          : THEME.LIGHT
        : appTheme;
    setEditorTheme(resolved);
    applyThemeToDocument(resolved);
  }, [appTheme]);

  return { editorTheme, appTheme, setAppTheme };
};
