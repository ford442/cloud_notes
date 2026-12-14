// Graph edges from what notes actually link to, rather than the packed
// `description` field (which lags whenever metadata packing is stale).
import type { CloudItemMeta } from '../services/api';

/**
 * Raw link targets in a note body: Markdown `[text](target)` links that are not
 * external, `data-id`/`href` attributes of rendered wiki/note links, and
 * `[[Target]]` / `[[Target|alias]]` wiki syntax.
 */
export function extractLinkTargets(content: string): string[] {
  if (!content) return [];
  const out = new Set<string>();
  const isExternal = (t: string) => /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('#') || t.startsWith('/');

  for (const m of content.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    if (!isExternal(m[1])) out.add(safeDecode(m[1]));
  }
  for (const m of content.matchAll(/\bdata-id=["']([^"']+)["']/g)) out.add(m[1]);
  for (const m of content.matchAll(/class=["'][^"']*internal-wiki-link[^"']*["'][^>]*\bhref=["']([^"']+)["']/g)) {
    if (!isExternal(m[1])) out.add(safeDecode(m[1]));
  }
  for (const m of content.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) out.add(m[1].trim());

  return [...out].filter(Boolean);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Maps a raw target to a note id: the exact id first, then the note's display
 * name (case-insensitive), which is how `[[Title]]` links are written. Name
 * matching resolves user-written links only; it never decides note identity.
 */
export function makeTargetResolver(notes: CloudItemMeta[]): (target: string) => string | undefined {
  const ids = new Set(notes.map(n => n.id));
  const byName = new Map<string, string>();
  for (const n of notes) {
    const key = (n.name || '').trim().toLowerCase();
    if (key && !byName.has(key)) byName.set(key, n.id);
  }
  return target => (ids.has(target) ? target : byName.get(target.trim().toLowerCase()));
}

export interface GraphLink {
  source: string;
  target: string;
}

/**
 * Edges from note bodies plus the backlink index. Falls back to the packed
 * description links only when neither produced an edge.
 */
export function buildGraphLinks(
  notes: CloudItemMeta[],
  bodies: Map<string, string>,
  backlinks: { key: string; value: { sourceId: string }[] }[],
): GraphLink[] {
  const resolve = makeTargetResolver(notes);
  const ids = new Set(notes.map(n => n.id));
  const seen = new Set<string>();
  const links: GraphLink[] = [];
  const add = (source: string, target: string | undefined) => {
    if (!target || source === target || !ids.has(source) || !ids.has(target)) return;
    const key = `${source}\u0000${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ source, target });
  };

  for (const [id, body] of bodies) {
    for (const t of extractLinkTargets(body)) add(id, resolve(t));
  }
  for (const { key, value } of backlinks) {
    const target = resolve(key);
    for (const entry of value || []) add(entry.sourceId, target);
  }

  if (links.length === 0) {
    for (const n of notes) {
      const parts = (n.description || '').split(' ::: ');
      if (parts.length < 4 || !parts[3]) continue;
      for (const t of parts[3].split('|')) add(n.id, resolve(t));
    }
  }
  return links;
}
