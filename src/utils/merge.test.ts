import { describe, expect, it } from 'vitest';
import { applyMergeSegments, buildMergeSegments, type MergeSegment } from './merge';

const hunks = (segments: MergeSegment[]) => segments.filter(s => s.kind === 'hunk');
const choose = (segments: MergeSegment[], choice: 'local' | 'remote' | 'both') =>
  applyMergeSegments(segments.map(s => (s.kind === 'hunk' ? { ...s, choice } : s)));

describe('buildMergeSegments', () => {
  const local = 'shared\nlocal line\ntail\n';
  const remote = 'shared\nserver line\ntail\n';

  it('splits two bodies into shared runs and divergent hunks', () => {
    expect(buildMergeSegments(local, remote)).toEqual([
      { kind: 'same', text: 'shared\n' },
      { kind: 'hunk', local: 'local line\n', remote: 'server line\n', choice: 'local' },
      { kind: 'same', text: 'tail\n' },
    ]);
  });

  it('rebuilds either side, or both', () => {
    const segments = buildMergeSegments(local, remote);
    expect(choose(segments, 'local')).toBe(local);
    expect(choose(segments, 'remote')).toBe(remote);
    expect(choose(segments, 'both')).toBe('shared\nlocal line\nserver line\ntail\n');
  });

  it('separates both sides when the local one has no final newline', () => {
    expect(choose(buildMergeSegments('mine', 'theirs'), 'both')).toBe('mine\ntheirs');
  });

  it('has no hunks for identical bodies', () => {
    expect(buildMergeSegments(local, local)).toEqual([{ kind: 'same', text: local }]);
  });

  it('defaults to the side that changed since the base', () => {
    const base = 'shared\nlocal line\ntail\n';
    expect(hunks(buildMergeSegments(local, remote, base))[0]).toMatchObject({ choice: 'remote' });
    expect(hunks(buildMergeSegments(local, remote, remote))[0]).toMatchObject({ choice: 'local' });
  });
});
