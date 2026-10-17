import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { Settings } from "../../shared/api-types";
import { api, ApiFailure } from "./api";

interface SettingsState {
  settings: Settings | null;
  error: string | null;
  /** Replace the cached settings with a fresh server response. */
  setSettings: (s: Settings) => void;
  reload: () => void;
}

const Ctx = createContext<SettingsState | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .getSettings()
      .then((s) => {
        setSettings(s);
        setError(null);
      })
      .catch((e: ApiFailure) => setError(e.message));
  }, []);

  useEffect(reload, [reload]);

  return <Ctx.Provider value={{ settings, error, setSettings, reload }}>{children}</Ctx.Provider>;
}

export function useSettings(): SettingsState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSettings outside SettingsProvider");
  return v;
}
