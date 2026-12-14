// Blocks: the structural view of a note's Markdown, produced by BlockBridge
// (src/utils/block-bridge.ts) and stored in the local SQLite index
// (src/services/localdb/). Markdown stays the sync and export format; blocks are
// derived from it and can always be turned back into the exact same Markdown.

export type BlockType =
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'list_item'
  | 'task'
  | 'code'
  | 'quote'
  | 'table'
  | 'hr'
  | 'html'
  | 'definition'
  | 'raw';

export interface BlockProps {
  /** Heading level, 1-6. */
  level?: number;
  /** Task checkbox state. */
  checked?: boolean;
  /** List kind. */
  ordered?: boolean;
  /** First number of an ordered list. */
  start?: number;
  /** Fenced code language. */
  lang?: string;
}

export interface Block {
  /** UUID. Reused across re-indexing while the block's type and text are unchanged. */
  id: string;
  /** The note's id (its VPS object name). */
  noteId: string;
  type: BlockType;
  /** Null for top-level blocks. List items are children of their list; nested lists of their item. */
  parentId: string | null;
  /** Index among siblings. */
  position: number;
  /** Nesting depth; 0 for top-level blocks. */
  depth: number;
  /** 0-based line in the note where this block's own source starts. */
  startLine: number;
  /**
   * The exact Markdown source this block owns: its own lines, including the
   * trailing blank lines before the next block, but not its children's lines.
   * Concatenating `content` over a pre-order walk gives back the note verbatim.
   */
  content: string;
  /** The block's own text without Markdown block syntax (list markers, `#`, fences). */
  text: string;
  props: BlockProps;
  /** Epoch ms of the last change to this block's content. */
  updatedAt: number;
}
