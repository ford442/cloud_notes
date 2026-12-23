import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { blocksToMarkdown, markdownToBlocks, setTaskChecked, splitLines } from './block-bridge';

const roundTrip = (md: string) => blocksToMarkdown(markdownToBlocks(md, 'n', { now: 1 }));

// ── Generators ───────────────────────────────────────────────────────────────
// Uniformly random strings almost never form Markdown, so documents are also
// assembled from the constructs that make line mapping hard.

const indent = fc.constantFrom('', ' ', '  ', '   ', '    ', '      ', '\t', ' \t', '\t\t');
const eol = fc.constantFrom('\n', '\n', '\n', '\r\n', '\r', '');
const marker = fc.constantFrom(
  '', '# ', '## ', '- ', '* ', '+ ', '- [ ] ', '- [x] ', '* [X] ', '1. ', '2) ', '1. [ ] ',
  '> ', '> - [ ] ', '```', '```ts', '~~~', '| a | b |', '|---|---|', '---', '===', '<div>',
  '</div>', '<!-- ', '[ref]: ', '[ ] ', '-', '- [ ]',
);
const words = fc.oneof(
  fc.constantFrom('', 'a', 'same', 'two words', '[[Wiki]]', '[x](y)', '`code`', '-->', 'ünï 🎉'),
  fc.string({ maxLength: 12 }),
);
const line = fc.tuple(indent, marker, words, eol).map(parts => parts.join(''));
const markdownish = fc.array(line, { maxLength: 25 }).map(lines => lines.join(''));
const anyMarkdown = fc.oneof(
  markdownish,
  fc.string({ maxLength: 200 }),
  fc.string({ unit: 'binary', maxLength: 200 }),
  fc.string({ unit: fc.constantFrom('\n', '\r', '\t', ' ', '-', '[', ']', 'x', '`', '#', '>', '1', '.', 'a'), maxLength: 80 }),
);

/** Well-formed task lists, so every document has checkboxes to toggle. */
const taskDocument = fc
  .array(
    fc.record({
      depth: fc.integer({ min: 0, max: 2 }),
      bullet: fc.constantFrom('-', '*', '+'),
      checked: fc.boolean(),
      text: fc.constantFrom('ship it', 'same', 'same', '[[Wiki]]', 'a [ ] b'),
      gap: fc.boolean(),
    }),
    { minLength: 1, maxLength: 10 },
  )
  .chain(items =>
    fc.constantFrom('\n', '\r\n').map(nl => {
      let depth = -1;
      return items
        .map(i => {
          // A list can only nest one level below the item before it.
          depth = Math.min(i.depth, depth + 1);
          return `${'  '.repeat(depth)}${i.bullet} [${i.checked ? 'x' : ' '}] ${i.text}${nl}${i.gap ? nl : ''}`;
        })
        .join('');
    }),
  );

// ── Properties ───────────────────────────────────────────────────────────────

describe('markdownToBlocks / blocksToMarkdown', () => {
  it('round-trips any string byte for byte', () => {
    fc.assert(
      fc.property(anyMarkdown, md => {
        expect(roundTrip(md)).toBe(md);
      }),
      { numRuns: 2000 },
    );
  });

  it.each([
    '',
    '\n\n\n',
    '# A\r\n\r\n- [ ] b\r\n',
    'a\rb\r',
    '\t- tabbed\n\t\t- deeper\n',
    '- a\n      - oddly indented\n  continuation\n',
    '```ts\nunterminated',
    '- [ ] task\n  ```\n  unterminated in item',
  ])('round-trips %j', md => {
    expect(roundTrip(md)).toBe(md);
  });

  it('keeps every id and timestamp when an unchanged note is re-indexed', () => {
    fc.assert(
      fc.property(anyMarkdown, md => {
        const first = markdownToBlocks(md, 'n', { now: 1 });
        const second = markdownToBlocks(md, 'n', { previous: first, now: 2 });
        expect(second.map(b => [b.id, b.updatedAt])).toEqual(first.map(b => [b.id, b.updatedAt]));
        expect(new Set(first.map(b => b.id)).size).toBe(first.length);
      }),
    );
  });

  it('keeps the ids of unchanged blocks when others change', () => {
    const first = markdownToBlocks('# Title\n\nkept\n\nedited\n', 'n', { now: 1 });
    const second = markdownToBlocks('# Title\n\nnew\n\nkept\n\nedited!\n', 'n', { previous: first, now: 2 });
    const byText = new Map(second.map(b => [b.text, b]));
    for (const text of ['Title', 'kept']) {
      expect(byText.get(text)).toMatchObject({ id: first.find(b => b.text === text)!.id, updatedAt: 1 });
    }
    for (const text of ['new', 'edited!']) {
      expect(first.map(b => b.id)).not.toContain(byText.get(text)!.id);
      expect(byText.get(text)!.updatedAt).toBe(2);
    }
  });

  it('describes the block structure of a note', () => {
    const md = [
      '# Plan',
      '',
      'Intro with [[Beta]] and [Gamma](gamma).',
      '',
      '- [ ] write tests',
      '  - [x] nested done',
      '- plain item',
      '',
      '1. first',
      '2. second',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
    ].join('\n');
    const blocks = markdownToBlocks(md, 'n');
    const shape = blocks.map(b => {
      const box = b.type === 'task' ? (b.props.checked ? '[x]' : '[ ]') : '';
      return `${'  '.repeat(b.depth)}${b.type}${box}:${b.text}`;
    });
    expect(shape).toEqual([
      'heading:Plan',
      'paragraph:Intro with [[Beta]] and [Gamma](gamma).',
      'list:',
      '  task[ ]:write tests',
      '    list:',
      '      task[x]:nested done',
      '  list_item:plain item',
      'list:',
      '  list_item:first',
      '  list_item:second',
      'code:const x = 1;',
    ]);
  });
});

describe('setTaskChecked', () => {
  const changedLines = (a: string, b: string) => {
    const after = splitLines(b);
    expect(after).toHaveLength(splitLines(a).length);
    return splitLines(a).filter((l, i) => l !== after[i]).length;
  };

  it('changes exactly one line of a task list', () => {
    fc.assert(
      fc.property(taskDocument, fc.nat(), (md, pick) => {
        const blocks = markdownToBlocks(md, 'n');
        const tasks = blocks.filter(b => b.type === 'task');
        expect(tasks.length).toBeGreaterThan(0);
        const task = tasks[pick % tasks.length];
        const out = blocksToMarkdown(setTaskChecked(blocks, task.id, !task.props.checked));
        expect(changedLines(md, out)).toBe(1);
        const reparsed = markdownToBlocks(out, 'n').filter(b => b.type === 'task');
        expect(reparsed.map(b => b.props.checked)).toEqual(
          tasks.map(b => (b.id === task.id ? !task.props.checked : b.props.checked)),
        );
      }),
    );
  });

  it('never changes more than one line, whatever the document', () => {
    fc.assert(
      fc.property(markdownish, fc.boolean(), (md, checked) => {
        const blocks = markdownToBlocks(md, 'n');
        for (const task of blocks.filter(b => b.type === 'task')) {
          const out = blocksToMarkdown(setTaskChecked(blocks, task.id, checked));
          expect(changedLines(md, out)).toBeLessThanOrEqual(1);
        }
      }),
      { numRuns: 1000 },
    );
  });
});
