import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { IntegrityReport } from "../../shared/api-types";
import { api, type Health } from "./api";

interface IntegrityState {
  health: Health | null;
  /** The data directory's state as the server sees it now; null until the first answer. */
  integrity: IntegrityReport | null;
  /** True while the server refuses to issue receipts (RECOVERY.md). False until known. */
  blocked: boolean;
  /** Replace the cached report with a fresh server response (after an acknowledgement). */
  setIntegrity: (r: IntegrityReport) => void;
  reload: () => void;
}

const Ctx = createContext<IntegrityState | null>(null);

/**
 * The server's health and integrity report, shared by the banner, the new-receipt page, Settings and
 * the integrity page, so acknowledging a gap updates every one of them at once.
 */
export function IntegrityProvider({ children }: { children: ReactNode }) {
  const [health, setHealth] = useState<Health | null>(null);
  const [integrity, setIntegrity] = useState<IntegrityReport | null>(null);

  const reload = useCallback(() => {
    api
      .health()
      .then((h) => {
        setHealth(h);
        setIntegrity(h.integrity);
        if (h.demo && !document.title.startsWith("DEMO")) document.title = `DEMO · ${document.title}`;
      })
      .catch(() => undefined);
  }, []);

  useEffect(reload, [reload]);

  return (
    <Ctx.Provider value={{ health, integrity, blocked: integrity?.blocked ?? false, setIntegrity, reload }}>{children}</Ctx.Provider>
  );
}

export function useIntegrity(): IntegrityState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useIntegrity outside IntegrityProvider");
  return v;
}
