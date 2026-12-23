import { describe, expect, it } from 'vitest';
import { getBacklinks } from './backlinks';
import { createPackedDescription } from './metadata';

const unpack = (description: string) => description.split(' ::: ');

describe('createPackedDescription', () => {
  it('packs subject, section, tags, links and keywords', () => {
    const parts = unpack(
      createPackedDescription({
        subject: 'Work',
        section: 'Plans',
        tags: 'a,b',
        content: 'Rocket rocket [Beta](beta) [Beta again](beta) [web](https://x.y)',
      }),
    );
    expect(parts.slice(0, 4)).toEqual(['Work', 'Plans', 'a,b', 'beta']);
    expect(parts[4].split(' ')[0]).toBe('rocket');
  });

  it('defaults the subject and section and keeps empty fields in place', () => {
    expect(unpack(createPackedDescription({ content: '' }))).toEqual(['General', 'Inbox', '', '', '']);
  });

  it('is what getBacklinks reads', () => {
    const meta = (id: string, content: string) => ({
      id, name: id, author: '', date: '', type: 'note', description: createPackedDescription({ content }),
    });
    const notes = [meta('a', 'see [B](b)'), meta('b', 'nothing')];
    expect(getBacklinks(notes, 'b').map(n => n.id)).toEqual(['a']);
  });
});
