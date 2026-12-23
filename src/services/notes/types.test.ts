import { describe, expect, it } from 'vitest';
import { isTempId, newTempId, slugify } from './types';

describe('slugify', () => {
  it.each([
    ['Smoke Test Note', 'smoke-test-note'],
    ['  Tester Bot   test ', 'tester-bot-test'],
    ['a_b -- c', 'a-b-c'],
    ['What? (v2.0)!', 'what-v20'],
  ])('%j -> %j', (title, slug) => {
    expect(slugify(title)).toBe(slug);
  });
});

describe('isTempId', () => {
  it('matches the whole temp-id shape, not just the prefix', () => {
    expect(isTempId(newTempId())).toBe(true);
    expect(isTempId('offline-draft')).toBe(false);
    expect(isTempId(undefined)).toBe(false);
  });
});
