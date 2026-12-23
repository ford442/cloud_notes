import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, markdownToHtml } from './serialization';

const roundTrip = (md: string) => htmlToMarkdown(markdownToHtml(md));

describe('Markdown <-> editor HTML', () => {
  it.each([
    '# Heading\n\nSome **bold**, _italic_ and `code`.',
    '```ts\nconst x = 1;\n```',
    '[Beta](beta) and [[Gamma]]',
  ])('keeps %j', md => {
    // Turndown escapes the brackets of wiki syntax.
    expect(roundTrip(md).replace(/\\([[\]])/g, '$1')).toBe(md);
  });

  it('renders task lists as Tiptap task items and back', () => {
    const html = markdownToHtml('- [ ] open\n- [x] done');
    expect(html).toContain('<ul data-type="taskList">');
    expect(html).toContain('data-checked="false"');
    expect(html).toContain('data-checked="true"');
    expect(htmlToMarkdown(html)).toBe('- [ ] open\n- [x] done');
  });

  it('keeps an empty task item as a task', () => {
    expect(markdownToHtml('- [ ] ')).toContain('data-type="taskItem"');
  });

  it('converts GFM tables', () => {
    expect(roundTrip('| a | b |\n| --- | --- |\n| 1 | 2 |')).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
  });

  it('returns an empty string for empty input', () => {
    expect(markdownToHtml('')).toBe('');
    expect(htmlToMarkdown('')).toBe('');
  });
});
