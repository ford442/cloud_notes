// Two-way line merge for sync conflicts, built on `diff`. Not a full SCM merge:
// the bodies are split into shared runs and divergent hunks, and the user picks
// a side (or both) per hunk. A last-synced base, when known, only seeds which
// side each hunk defaults to.
import { diffLines } from 'diff';

export type HunkSide = 'local' | 'remote' | 'both';

export type MergeSegment =
  | { kind: 'same'; text: string }
  | { kind: 'hunk'; local: string; remote: string; choice: HunkSide };

export function buildMergeSegments(local: string, remote: string, base?: string): MergeSegment[] {
  const segments: MergeSegment[] = [];
  let pending: { local: string; remote: string } | null = null;

  const flush = () => {
    if (!pending) return;
    segments.push({ kind: 'hunk', ...pending, choice: defaultChoice(pending.local, pending.remote, base) });
    pending = null;
  };

  // diffLines(old=remote, new=local): `removed` is remote-only, `added` local-only.
  for (const part of diffLines(remote, local)) {
    if (!part.added && !part.removed) {
      flush();
      segments.push({ kind: 'same', text: part.value });
      continue;
    }
    pending ??= { local: '', remote: '' };
    if (part.added) pending.local += part.value;
    else pending.remote += part.value;
  }
  flush();
  return segments;
}

/** With a base, keep the side that changed it; without one, prefer local. */
function defaultChoice(local: string, remote: string, base?: string): HunkSide {
  if (base === undefined) return 'local';
  const localInBase = local.trim() !== '' && base.includes(local);
  const remoteInBase = remote.trim() !== '' && base.includes(remote);
  if (localInBase && !remoteInBase) return 'remote';
  return 'local';
}

export function applyMergeSegments(segments: MergeSegment[]): string {
  return segments
    .map(s => {
      if (s.kind === 'same') return s.text;
      if (s.choice === 'local') return s.local;
      if (s.choice === 'remote') return s.remote;
      const sep = s.local && !s.local.endsWith('\n') ? '\n' : '';
      return s.local + sep + s.remote;
    })
    .join('');
}
