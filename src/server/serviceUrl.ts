const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Service addresses are shown in settings. Never accept embedded credentials or query tokens. */
export function serviceUrl(input: string, localOnly = false): string {
  const url = new URL(input);
  const local = LOOPBACK.has(url.hostname);
  if (
    (localOnly && !local) ||
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new Error("Use a local HTTP(S) address or an HTTPS service URL without credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}
