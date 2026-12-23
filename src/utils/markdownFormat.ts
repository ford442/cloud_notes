/**
 * Markdown formatting for the plain-text editor's toolbar. Each function returns one edit:
 * replace [from, to) with `insert`, then select [selectionStart, selectionEnd).
 */
export interface TextEdit {
  from: number;
  to: number;
  insert: string;
  selectionStart: number;
  selectionEnd: number;
}

export type InlineMarker = '**' | '*';
export type LinePrefix = '# ' | '## ' | '### ' | '- ' | '1. ';

/** Any heading, task, bullet or numbered marker, after the line's indentation. */
const BLOCK_MARKER = /^(\s*)(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+\.\s+)?/;

const starsBefore = (text: string, index: number) => {
  let count = 0;
  while (text[index - 1 - count] === '*') count++;
  return count;
};

const starsAfter = (text: string, index: number) => {
  let count = 0;
  while (text[index + count] === '*') count++;
  return count;
};

export function toggleInline(text: string, start: number, end: number, marker: InlineMarker): TextEdit {
  // Markdown ignores markers next to whitespace, so keep it outside them.
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;

  const size = marker.length;
  const stars = Math.min(starsBefore(text, start), starsAfter(text, end));
  // `**x**` is bold, not italic: italic is only present in an odd run of asterisks.
  const wrapped = marker === '**' ? stars >= 2 : stars % 2 === 1;
  const selected = text.slice(start, end);

  return wrapped
    ? { from: start - size, to: end + size, insert: selected, selectionStart: start - size, selectionEnd: end - size }
    : { from: start, to: end, insert: marker + selected + marker, selectionStart: start + size, selectionEnd: end + size };
}

export function toggleLinePrefix(text: string, start: number, end: number, prefix: LinePrefix): TextEdit {
  const from = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  // A selection ending just after a newline does not include the following line.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const newline = text.indexOf('\n', last);
  const to = newline === -1 ? text.length : newline;

  const lines = text.slice(from, to).split('\n');
  // Blank lines inside a multi-line selection are left alone.
  const skip = (line: string) => lines.length > 1 && !line.trim();
  const numbered = prefix === '1. ';
  const has = (line: string) => {
    const body = line.trimStart();
    if (numbered) return /^\d+\.\s/.test(body);
    if (prefix === '- ') return /^- (?!\[[ xX]\])/.test(body);
    return body.startsWith(prefix);
  };
  const remove = lines.filter((line) => !skip(line)).every(has);

  let number = 0;
  const insert = lines
    .map((line) => {
      if (skip(line)) return line;
      const [matched, indent] = line.match(BLOCK_MARKER)!;
      const marker = remove ? '' : numbered ? `${++number}. ` : prefix;
      return indent + marker + line.slice(matched.length);
    })
    .join('\n');

  // A bare cursor stays on the same character; a selection covers the changed lines.
  const cursor = Math.max(from, start + insert.length - (to - from));
  return start === end
    ? { from, to, insert, selectionStart: cursor, selectionEnd: cursor }
    : { from, to, insert, selectionStart: from, selectionEnd: from + insert.length };
}

export function insertLink(text: string, start: number, end: number): TextEdit {
  const selected = text.slice(start, end);
  const isUrl = /^(https?:\/\/|mailto:)\S+$/.test(selected);
  const label = isUrl || !selected ? 'text' : selected;
  const url = isUrl ? selected : 'url';
  const insert = `[${label}](${url})`;

  // Select whichever half still needs typing.
  const selectLabel = isUrl || !selected;
  const selectionStart = start + (selectLabel ? 1 : label.length + 3);
  const selectionEnd = selectionStart + (selectLabel ? label.length : url.length);
  return { from: start, to: end, insert, selectionStart, selectionEnd };
}
