import { useState, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import { isLockedNote } from '../utils/encryption';
import { insertLink, toggleInline, toggleLinePrefix, type TextEdit } from '../utils/markdownFormat';

interface EditorProps {
  value: string;
  onChange: (val: string) => void;
}

interface SlashCommand {
  label: string;
  insertText: () => string;
  icon: string;
}

const COMMANDS: SlashCommand[] = [
  { label: 'Date', insertText: () => new Date().toISOString().split('T')[0], icon: '📅' },
  { label: 'Time', insertText: () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), icon: '⏰' },
  { label: 'Heading 1', insertText: () => '# ', icon: 'H1' },
  { label: 'Heading 2', insertText: () => '## ', icon: 'H2' },
  { label: 'Heading 3', insertText: () => '### ', icon: 'H3' },
  { label: 'To-do List', insertText: () => '- [ ] ', icon: '☑️' },
  { label: 'Bullet List', insertText: () => '- ', icon: '•' },
  { label: 'Code Block', insertText: () => '```\n\n```', icon: '💻' },
];

type Formatter = (text: string, start: number, end: number) => TextEdit;

const TOOLBAR: { label: string; icon: string; format: Formatter; className?: string }[] = [
  { label: 'Bold', icon: 'B', format: (t, s, e) => toggleInline(t, s, e, '**'), className: 'font-bold' },
  { label: 'Italic', icon: 'I', format: (t, s, e) => toggleInline(t, s, e, '*'), className: 'italic font-serif' },
  { label: 'Heading 1', icon: 'H1', format: (t, s, e) => toggleLinePrefix(t, s, e, '# ') },
  { label: 'Heading 2', icon: 'H2', format: (t, s, e) => toggleLinePrefix(t, s, e, '## ') },
  { label: 'Heading 3', icon: 'H3', format: (t, s, e) => toggleLinePrefix(t, s, e, '### ') },
  { label: 'Bullet list', icon: '• List', format: (t, s, e) => toggleLinePrefix(t, s, e, '- ') },
  { label: 'Numbered list', icon: '1. List', format: (t, s, e) => toggleLinePrefix(t, s, e, '1. ') },
  { label: 'Link', icon: '🔗', format: insertLink },
];

export const Editor = ({ value, onChange }: EditorProps) => {
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');
  const [slashIndex, setSlashIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Early encrypted detection - do this on the raw string
  const isEncrypted = isLockedNote(value);

  const filteredCommands = COMMANDS.filter(cmd => cmd.label.toLowerCase().includes(slashQuery.toLowerCase()));

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMenuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex(prev => (prev + 1) % (filteredCommands.length || 1));
        return;
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex(prev => (prev - 1 + filteredCommands.length) % (filteredCommands.length || 1));
        return;
      } else if (e.key === 'Enter') {
        if (filteredCommands[slashIndex]) {
          e.preventDefault();
          insertCommand(filteredCommands[slashIndex]);
          return;
        } else {
          setSlashMenuOpen(false);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setSlashMenuOpen(false);
        return;
      }
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    onChange(val);

    const cursorPosition = e.target.selectionStart;
    const textBeforeCursor = val.substring(0, cursorPosition);

    // Match the last occurrence of '/' that is preceded by a space or is at the beginning of the string
    // and capture the text after it.
    const slashMatch = textBeforeCursor.match(/(?:^|\n|\s)\/([^\s]*)$/);

    if (slashMatch) {
      setSlashQuery(slashMatch[1]);
      setSlashIndex(0);
      setSlashMenuOpen(true);
    } else {
      setSlashMenuOpen(false);
    }
  };

  const insertCommand = (cmd: SlashCommand) => {
    if (!textareaRef.current) return;
    const cursorPosition = textareaRef.current.selectionStart;
    const textBeforeCursor = value.substring(0, cursorPosition);
    const textAfterCursor = value.substring(cursorPosition);

    // Find the last slash to replace
    const lastSlashIndex = textBeforeCursor.lastIndexOf('/');
    if (lastSlashIndex !== -1) {
        const textToInsert = cmd.insertText();
        const newValue = value.substring(0, lastSlashIndex) + textToInsert + textAfterCursor;
        onChange(newValue);

        // Focus back and set cursor pos after React re-renders
        setTimeout(() => {
           if (textareaRef.current) {
               textareaRef.current.focus();
               const newPos = lastSlashIndex + textToInsert.length;
               textareaRef.current.setSelectionRange(newPos, newPos);
           }
        }, 0);
    }
    setSlashMenuOpen(false);
  };

  const applyFormat = (format: Formatter) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const edit = format(textarea.value, textarea.selectionStart, textarea.selectionEnd);

    textarea.focus();
    textarea.setSelectionRange(edit.from, edit.to);
    // execCommand is deprecated, but it is the only way to edit a textarea and keep native
    // undo. It fires the input event, so onChange runs as it does for typing.
    const done = edit.insert
      ? document.execCommand('insertText', false, edit.insert)
      : document.execCommand('delete');
    if (!done) {
      textarea.setRangeText(edit.insert);
      onChange(textarea.value);
    }
    textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    setSlashMenuOpen(false);
  };

  if (isEncrypted) {
    return (
      <div className="w-full h-full flex items-center justify-center p-10 bg-slate-50 dark:bg-slate-900" data-testid="encrypted-screen">
        <div className="text-center max-w-md">
           <div className="text-5xl mb-4">🔒</div>
           <h2 className="text-xl font-bold text-slate-900 dark:text-white mb-2">Encrypted Note</h2>
           <p className="text-slate-500 dark:text-slate-400 mb-6">
             The contents of this note are encrypted. To view or edit it, press <strong>Cmd+K</strong> (or Ctrl+K), search for <strong>Decrypt Note</strong>, and enter your password.
           </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col w-full h-full bg-transparent relative">
      {/* Header / Tabs */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-slate-200/50 dark:border-slate-700/50">
        <button
          onClick={() => setMode('write')}
          className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-all duration-200 ${
            mode === 'write'
              ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm ring-1 ring-slate-200 dark:ring-slate-600'
              : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Write
        </button>
        <button
          onClick={() => setMode('preview')}
          className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-all duration-200 ${
            mode === 'preview'
              ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm ring-1 ring-slate-200 dark:ring-slate-600'
              : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Preview
        </button>

        {mode === 'write' && (
          <div role="toolbar" aria-label="Formatting" className="flex flex-wrap items-center gap-1 ml-2 pl-3 border-l border-slate-200 dark:border-slate-700">
            {TOOLBAR.map((item) => (
              <button
                key={item.label}
                type="button"
                title={item.label}
                aria-label={item.label}
                // Keep the textarea's focus and selection.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormat(item.format)}
                className={`min-w-8 px-2 py-1.5 rounded-lg text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors ${item.className ?? ''}`}
              >
                {item.icon}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Editor Content */}
      <div className="flex-1 relative overflow-hidden">
        {mode === 'write' ? (
          <>
            <textarea
              ref={textareaRef}
              value={value}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              onBlur={() => setTimeout(() => setSlashMenuOpen(false), 150)}
              className="absolute inset-0 w-full h-full bg-transparent p-10 text-slate-900 dark:text-slate-100 text-lg leading-loose resize-none outline-none font-mono selection:bg-blue-500/30 placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-colors duration-200"
              placeholder="Start writing your note in Markdown..."
              spellCheck={false}
            />
            {slashMenuOpen && filteredCommands.length > 0 && (
              <div
                className="absolute z-50 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-xl rounded-lg overflow-hidden w-64 max-h-64 overflow-y-auto top-10 left-10"
              >
                <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 p-2 border-b border-slate-100 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50">
                   Slash Commands
                </div>
                {filteredCommands.map((cmd, idx) => (
                  <button
                    key={cmd.label}
                    onClick={() => insertCommand(cmd)}
                    className={`w-full text-left px-4 py-2 flex items-center gap-3 transition-colors ${idx === slashIndex ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-300' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700/50'}`}
                  >
                    <span className="text-lg w-6 text-center">{cmd.icon}</span>
                    <span className="font-medium text-sm">{cmd.label}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <div
            className="absolute inset-0 w-full h-full overflow-y-auto p-10 leading-loose prose prose-slate dark:prose-invert max-w-none transition-colors duration-200"
          >
            <ReactMarkdown>{value || ''}</ReactMarkdown>
          </div>
        )}
      </div>
    </div>
  )
}
