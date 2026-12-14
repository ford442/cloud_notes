// BlockBridge: Markdown <-> blocks.
//
// Markdown is the sync and export format (the VPS API is file-based); blocks
// are the structural view the local SQLite index stores and queries. The bridge
// is lossless by construction:
//
//   blocksToMarkdown(markdownToBlocks(md)) === md     for every string md
//
// Each block owns a contiguous run of source lines, and blocks are laid out in
// document (pre-order) order, so their `content` strings tile the note. The
// structure — which line starts which heading, list item or task — comes from
// marked's lexer; when the lexer's view cannot be mapped back onto source lines
// we fall back to coarser blocks, never to dropping text.

import { Lexer, type Token, type Tokens } from 'marked';
import type { Block, BlockProps, BlockType } from '../types/blocks';

interface Draft {
  type: BlockType;
  props: BlockProps;
  text: string;
  /** Absolute line where the block's own source starts. */
  startLine: number;
  /** First non-blank line of the token's source, used to check the line mapping. */
  probe: string;
  children: Draft[];
}

/** The parts of an earlier block that id reuse looks at. */
export type PriorBlock = Pick<Block, 'id' | 'type' | 'content' | 'updatedAt'>;

export interface MarkdownToBlocksOptions {
  /** Blocks previously derived from this note: unchanged blocks keep their ids and timestamps. */
  previous?: PriorBlock[];
  /** Timestamp for new or changed blocks. Defaults to `Date.now()`. */
  now?: number;
}

// Lexer options are fixed here rather than read from the global `marked`
// instance, so block structure does not depend on renderer configuration.
const LEX_OPTIONS = { gfm: true, breaks: false } as const;

/** Splits into lines that keep their terminators: `lines.join('') === src`. */
export function splitLines(src: string): string[] {
  return src.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function countNewlines(s: string, end = s.length): number {
  let n = 0;
  for (let i = 0; i < end; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

/** Newlines in `raw` before its first non-whitespace character. */
function leadingNewlines(raw: string): number {
  const first = raw.search(/\S/);
  return first < 0 ? 0 : countNewlines(raw, first);
}

function probeOf(raw: string): string {
  const line = raw.split('\n').find(l => l.trim()) ?? '';
  return line.trim().slice(0, 40);
}

/**
 * Drafts for a run of block tokens whose raws tile `text` from offset 0, where
 * line 0 of `text` is source line `lineBase`. Returns null when the tokens do
 * not tile the text (the caller then keeps the parent as a leaf).
 */
function segment(tokens: Token[], text: string, lineBase: number, nested: boolean): Draft[] | null {
  const out: Draft[] = [];
  let offset = 0;
  let line = lineBase;
  for (const tok of tokens) {
    // A task item's `[ ]` is on the item's marker line, not part of its text.
    if (tok.type === 'checkbox') continue;
    const raw = tok.raw ?? '';
    if (!text.startsWith(raw, offset)) return null;
    const startLine = line + leadingNewlines(raw);
    offset += raw.length;
    line += countNewlines(raw);
    if (tok.type === 'space' || !raw.trim()) continue;
    out.push(toDraft(tok, startLine, nested));
  }
  return out;
}

function toDraft(tok: Token, startLine: number, nested: boolean): Draft {
  const base = { startLine, probe: probeOf(tok.raw ?? ''), children: [] as Draft[] };
  switch (tok.type) {
    case 'heading':
      return { ...base, type: 'heading', props: { level: (tok as Tokens.Heading).depth }, text: (tok as Tokens.Heading).text };
    case 'paragraph':
    case 'text':
      return { ...base, type: 'paragraph', props: {}, text: (tok as Tokens.Paragraph).text ?? '' };
    case 'code': {
      const code = tok as Tokens.Code;
      return { ...base, type: 'code', props: code.lang ? { lang: code.lang } : {}, text: code.text };
    }
    case 'blockquote':
      return { ...base, type: 'quote', props: {}, text: (tok as Tokens.Blockquote).text };
    case 'table':
      return { ...base, type: 'table', props: {}, text: tok.raw.trim() };
    case 'hr':
      return { ...base, type: 'hr', props: {}, text: '' };
    case 'html':
      return { ...base, type: 'html', props: {}, text: tok.raw.trim() };
    case 'def':
      return { ...base, type: 'definition', props: {}, text: tok.raw.trim() };
    case 'list':
      return listDraft(tok as Tokens.List, base, nested);
    default:
      return { ...base, type: 'raw', props: {}, text: (tok.raw ?? '').trim() };
  }
}

function listDraft(list: Tokens.List, base: Pick<Draft, 'startLine' | 'probe' | 'children'>, nested: boolean): Draft {
  const props: BlockProps = { ordered: list.ordered };
  if (list.ordered && typeof list.start === 'number') props.start = list.start;
  const draft: Draft = { ...base, type: 'list', props, text: '' };
  if (!nested) return { ...draft, text: list.raw.trim() };

  // Item raws tile the list raw; the list's first line is `base.startLine`
  // minus any blank lines its raw starts with.
  const listLine = base.startLine - leadingNewlines(list.raw);
  let offset = 0;
  for (const item of list.items) {
    if (!list.raw.startsWith(item.raw, offset)) {
      // Cannot place the items: keep the whole list as one leaf block.
      return { ...draft, children: [], text: list.raw.trim() };
    }
    const itemLine = listLine + countNewlines(list.raw, offset) + leadingNewlines(item.raw);
    offset += item.raw.length;
    draft.children.push(itemDraft(item, itemLine));
  }
  return draft;
}

function itemDraft(item: Tokens.ListItem, startLine: number): Draft {
  const draft: Draft = {
    type: item.task ? 'task' : 'list_item',
    props: item.task ? { checked: !!item.checked } : {},
    text: '',
    startLine,
    probe: probeOf(item.raw),
    children: [],
  };
  // `item.text` is the item's source with the marker (and checkbox) removed and
  // continuation lines de-indented, so its line i is the item's line i.
  const parts = segment(item.tokens ?? [], item.text ?? '', startLine, true);
  if (!parts || parts.length === 0) {
    draft.text = (item.text ?? '').trim();
    return draft;
  }
  // The token on the marker line is the item's own text; the rest are children.
  let rest = parts;
  if (parts[0].startLine === startLine) {
    draft.text = parts[0].text.trim();
    rest = parts.slice(1);
  }
  draft.children = rest;
  return draft;
}

/** Every draft starts on a line that contains what its token starts with. */
function mappingHolds(drafts: Draft[], lines: string[]): boolean {
  const walk = (ds: Draft[]): boolean =>
    ds.every(d => {
      const line = lines[d.startLine];
      if (line === undefined) return false;
      if (d.probe && !line.includes(d.probe)) return false;
      return walk(d.children);
    });
  return walk(drafts);
}

function buildDrafts(src: string, lines: string[]): Draft[] {
  let tokens: Token[];
  try {
    tokens = Lexer.lex(src.replace(/\r\n/g, '\n'), LEX_OPTIONS);
  } catch {
    return [];
  }
  const normalized = src.replace(/\r\n/g, '\n');
  for (const nested of [true, false]) {
    const drafts = segment(tokens, normalized, 0, nested);
    if (drafts && mappingHolds(drafts, lines)) return drafts;
  }
  return [];
}

/**
 * Splits a note's Markdown into blocks, in document order. Lists become a `list`
 * block whose children are `list_item`/`task` blocks; a nested list is a child
 * of its item. Pass `previous` to keep the ids of blocks that did not change.
 */
export function markdownToBlocks(markdown: string, noteId: string, options: MarkdownToBlocksOptions = {}): Block[] {
  if (!markdown) return [];
  const now = options.now ?? Date.now();
  const lines = splitLines(markdown);
  let drafts = buildDrafts(markdown, lines);
  if (drafts.length === 0) {
    drafts = [{ type: 'raw', props: {}, text: markdown.trim(), startLine: 0, probe: '', children: [] }];
  }

  // Pre-order, with parent links.
  const flat: { draft: Draft; parent: number; position: number; depth: number }[] = [];
  const visit = (ds: Draft[], parent: number, depth: number) => {
    ds.forEach((d, position) => {
      flat.push({ draft: d, parent, position, depth });
      visit(d.children, flat.length - 1, depth + 1);
    });
  };
  visit(drafts, -1, 0);

  // Start lines must not go backwards; the first block also owns any leading
  // blank lines. Each block owns the lines up to the next block's start.
  const starts = flat.map(f => f.draft.startLine);
  starts[0] = 0;
  for (let i = 1; i < starts.length; i++) starts[i] = Math.max(starts[i], starts[i - 1]);

  const reuse = new Map<string, PriorBlock[]>();
  for (const b of options.previous ?? []) {
    const key = blockKey(b.type, b.content);
    const queue = reuse.get(key);
    if (queue) queue.push(b);
    else reuse.set(key, [b]);
  }

  const blocks: Block[] = [];
  flat.forEach((f, i) => {
    const end = i + 1 < starts.length ? starts[i + 1] : lines.length;
    const content = lines.slice(starts[i], end).join('');
    const prior = reuse.get(blockKey(f.draft.type, content))?.shift();
    blocks.push({
      id: prior?.id ?? crypto.randomUUID(),
      noteId,
      type: f.draft.type,
      parentId: f.parent >= 0 ? blocks[f.parent].id : null,
      position: f.position,
      depth: f.depth,
      startLine: starts[i],
      content,
      text: f.draft.text,
      props: f.draft.props,
      updatedAt: prior?.updatedAt ?? now,
    });
  });
  return blocks;
}

function blockKey(type: BlockType, content: string): string {
  return `${type}\u0000${content.trimEnd()}`;
}

/**
 * Joins blocks back into Markdown: a pre-order walk from the top-level blocks,
 * children by `position`. Blocks whose parent is missing are appended in their
 * given order rather than dropped.
 */
export function blocksToMarkdown(blocks: Block[]): string {
  if (!blocks || blocks.length === 0) return '';
  const ids = new Set(blocks.map(b => b.id));
  const children = new Map<string | null, Block[]>();
  for (const b of blocks) {
    const parent = b.parentId && ids.has(b.parentId) ? b.parentId : null;
    const list = children.get(parent);
    if (list) list.push(b);
    else children.set(parent, [b]);
  }
  for (const list of children.values()) list.sort((a, b) => a.position - b.position);

  let out = '';
  const seen = new Set<string>();
  const walk = (parent: string | null) => {
    for (const b of children.get(parent) ?? []) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      out += b.content;
      walk(b.id);
    }
  };
  walk(null);
  return out;
}

const TASK_MARKER = /^(\s*(?:[-*+]|\d+[.)])\s+)\[[ xX]\]/;

/**
 * Returns `blocks` with one task block's checkbox set, editing only that
 * block's source. Feed the result to `blocksToMarkdown` to get the new note.
 */
export function setTaskChecked(blocks: Block[], blockId: string, checked: boolean): Block[] {
  return blocks.map(b => {
    if (b.id !== blockId || b.type !== 'task' || !TASK_MARKER.test(b.content)) return b;
    return {
      ...b,
      content: b.content.replace(TASK_MARKER, `$1[${checked ? 'x' : ' '}]`),
      props: { ...b.props, checked },
      updatedAt: Date.now(),
    };
  });
}

export const BlockBridge = { markdownToBlocks, blocksToMarkdown, setTaskChecked };
