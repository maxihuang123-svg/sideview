// A developer's translator, tunnel and preview choices must never be used by fixtures.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("SIDEVIEW_")) delete process.env[key];
}
