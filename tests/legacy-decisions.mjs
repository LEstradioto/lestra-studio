export function configureLegacyDecisions(t, filename = "legacy-decisions.json") {
  const previous = process.env.STUDIO_LEGACY_DECISIONS_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.STUDIO_LEGACY_DECISIONS_FILE;
    else process.env.STUDIO_LEGACY_DECISIONS_FILE = previous;
  });
  if (filename === null) delete process.env.STUDIO_LEGACY_DECISIONS_FILE;
  else process.env.STUDIO_LEGACY_DECISIONS_FILE = filename;
}
