import { useCallback, useEffect, useState } from "react";
import type { ControlCommand, TranslatorConfigUpdate, VisualState } from "../../shared/types";

export interface SnapshotResult {
  ok: boolean;
  error?: string;
}

const SNAPSHOT_FALLBACK_ERROR = "Snapshots aren't available right now.";

function readSnapshotErrorHeader(res: Response): string | null {
  const raw = res.headers.get("X-Sideview-Snapshot-Error")?.trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function useCompanionState() {
  const [state, setState] = useState<VisualState | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      source = new EventSource("/api/events");

      source.onopen = () => {
        if (!closed) setConnected(true);
      };

      source.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data) as VisualState;
          if (!closed) {
            setState(parsed);
            setConnected(true);
          }
        } catch {
          // ignore malformed SSE chunk
        }
      };

      source.onerror = () => {
        if (closed) return;
        setConnected(false);
        source?.close();
        reconnectTimer = window.setTimeout(connect, 1500);
      };
    };

    fetch("/api/state")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: VisualState | null) => {
        if (!closed && data) setState(data);
      })
      .catch(() => {
        // SSE reconnect handles recovery
      });

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      source?.close();
    };
  }, []);

  const sendControl = useCallback(async (cmd: ControlCommand) => {
    try {
      const res = await fetch("/api/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cmd),
      });
      if (res.ok) {
        const next = (await res.json()) as VisualState;
        setState(next);
      }
    } catch {
      // ignore transient offline error
    }
  }, []);

  const updateTranslator = useCallback(async (config: TranslatorConfigUpdate) => {
    try {
      const res = await fetch("/api/settings/translator", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      if (res.ok) {
        const next = (await res.json()) as VisualState;
        setState(next);
      }
    } catch {
      // ignore
    }
  }, []);

  const triggerDemo = useCallback(async (action: "next" | "restart") => {
    try {
      const res = await fetch("/api/demo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        const next = (await res.json()) as VisualState;
        setState(next);
      }
    } catch {
      // ignore
    }
  }, []);

  const captureSnapshot = useCallback(async (): Promise<SnapshotResult> => {
    try {
      const res = await fetch("/api/preview/snapshot", { method: "POST" });
      const headerError = readSnapshotErrorHeader(res);
      if (!res.ok) return { ok: false, error: headerError ?? SNAPSHOT_FALLBACK_ERROR };

      const next = (await res.json()) as VisualState;
      // A capture can take seconds, so never let it overwrite newer live state
      setState((prev) => (prev && prev.version > next.version ? prev : next));
      return headerError ? { ok: false, error: headerError } : { ok: true };
    } catch {
      return { ok: false, error: SNAPSHOT_FALLBACK_ERROR };
    }
  }, []);

  return { state, connected, sendControl, updateTranslator, triggerDemo, captureSnapshot };
}
