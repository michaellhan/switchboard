// Model names in config/routing.json checked against what each CLI actually offers (reported by the workers),
// so a renamed or retired model degrades to the nearest real one instead of failing every task.

/** The offered id for a configured name: exact, else one that has the name as a dash-separated part
 *  (preferring medium, then high effort), else null. Claude's aliases are never listed, so pass []. */
export function resolveModel(name: string, offered: string[]): string | null {
  if (!offered.length || offered.includes(name)) return name;
  const parts = name.toLowerCase().split('-');
  const near = offered.filter((id) => {
    const p = id.toLowerCase().split('-');
    return parts.every((x) => p.includes(x));
  });
  return near.find((id) => id.endsWith('-medium')) ?? near.find((id) => id.endsWith('-high')) ?? near[0] ?? null;
}

/** Problems with the configured models, given each vendor's offered ids (vendors without a list are skipped). */
export function modelWarnings(models: Record<string, Record<string, string>>, offered: Record<string, string[]>): string[] {
  const out: string[] = [];
  for (const [vendor, refs] of Object.entries(models ?? {})) {
    const list = offered[vendor];
    if (!list?.length) continue;
    for (const [ref, name] of Object.entries(refs)) {
      const r = resolveModel(name, list);
      if (!r) out.push(`${vendor}.${ref}: "${name}" isn't offered (${list.slice(0, 6).join(', ')}…)`);
      else if (r !== name) out.push(`${vendor}.${ref}: "${name}" runs as ${r}`);
    }
  }
  return out;
}
