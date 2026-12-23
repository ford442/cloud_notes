import { describe, expect, it } from 'vitest';
import { buildGraphLinks, extractLinks, extractLinkTargets } from './graphLinks';

const note = (id: string, name: string, links = '') => ({
  id, name, author: '', date: '', type: 'note', description: `S ::: Inbox :::  ::: ${links}`,
});

describe('extractLinks', () => {
  it('reads Markdown, rendered and wiki links', () => {
    const content = [
      '[Gamma](gamma "title") and [spaced](My%20Note)',
      '<a class="internal-wiki-link" data-id="d" href="e">x</a>',
      '[[Beta]] and [[ Beta | alias ]]',
    ].join('\n');
    expect(extractLinks(content)).toEqual([
      { target: 'gamma', kind: 'markdown' },
      { target: 'My Note', kind: 'markdown' },
      { target: 'd', kind: 'mention' },
      { target: 'e', kind: 'mention' },
      { target: 'Beta', kind: 'wiki' },
    ]);
  });

  it('ignores images and external, anchor and absolute targets', () => {
    expect(extractLinks('![i](pic) [a](https://x.y) [b](mailto:a@b.c) [c](#h) [d](/path)')).toEqual([]);
    expect(extractLinks('')).toEqual([]);
  });

  it('keeps a target that is not valid percent-encoding', () => {
    expect(extractLinkTargets('[a](100%) [[100%]]')).toEqual(['100%']);
  });
});

describe('buildGraphLinks', () => {
  const notes = [note('a', 'Alpha'), note('b', 'Beta'), note('c', 'Gamma')];
  const edges = (...args: Parameters<typeof buildGraphLinks>) =>
    buildGraphLinks(...args).map(l => `${l.source}->${l.target}`).sort();

  it('resolves targets by id or name, without duplicates or self links', () => {
    const bodies = new Map([['a', 'see [[beta]] [[Beta]] [[Alpha]] [Gamma](c) [[Missing]]']]);
    expect(edges(notes, bodies, [])).toEqual(['a->b', 'a->c']);
  });

  it('adds edges from the backlink index', () => {
    expect(edges(notes, new Map(), [{ key: 'Gamma', value: [{ sourceId: 'b' }] }])).toEqual(['b->c']);
  });

  it('uses packed description links only when nothing else gave an edge', () => {
    const packed = [note('a', 'Alpha', 'b'), note('b', 'Beta')];
    expect(edges(packed, new Map(), [])).toEqual(['a->b']);
    expect(edges(packed, new Map([['b', '[[Alpha]]']]), [])).toEqual(['b->a']);
  });
});
