import React, { useEffect, useState } from "react";
import { formatRelative } from "../utils/relativeTime";

/** Refresh a whole group together, so descriptions age along with their times. */
export function useTimeRefresh(active: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => tick((n) => n + 1), 10_000);
    return () => window.clearInterval(id);
  }, [active]);
}

export function When({ at, className }: { at: number; className?: string }) {
  const date = new Date(at);
  return <time className={className} aria-live="off" dateTime={date.toISOString()} title={date.toLocaleString()}>{formatRelative(at)}</time>;
}
