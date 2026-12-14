import { useEffect, useMemo, useState } from 'react';
import type { SyncConflict, ConflictChoice } from '../services/api';
import { applyMergeSegments, buildMergeSegments, type HunkSide, type MergeSegment } from '../utils/merge';

interface ConflictDialogProps {
  conflicts: SyncConflict[];
  /** Resolve the first conflict in the list. */
  onResolve: (conflict: SyncConflict, choice: ConflictChoice) => Promise<void>;
  /** Close without choosing: each remaining conflict keeps a `-conflict-` backup. */
  onDismiss: () => void;
}

type Tab = 'merge' | 'local' | 'remote' | 'base';

export const ConflictDialog = ({ conflicts, onResolve, onDismiss }: ConflictDialogProps) => {
  const conflict = conflicts[0];
  const [segments, setSegments] = useState<MergeSegment[]>([]);
  const [merged, setMerged] = useState('');
  const [edited, setEdited] = useState(false);
  const [tab, setTab] = useState<Tab>('merge');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!conflict) return;
    const segs = buildMergeSegments(conflict.localContent, conflict.remoteContent, conflict.baseContent);
    setSegments(segs);
    setMerged(applyMergeSegments(segs));
    setEdited(false);
    setTab('merge');
  }, [conflict]);

  const hunkCount = useMemo(() => segments.filter(s => s.kind === 'hunk').length, [segments]);

  if (!conflict) return null;

  const choose = (index: number, side: HunkSide) => {
    const next = segments.map((s, i) => (i === index && s.kind === 'hunk' ? { ...s, choice: side } : s));
    setSegments(next);
    setMerged(applyMergeSegments(next));
    setEdited(false);
  };

  const run = async (choice: ConflictChoice) => {
    setBusy(true);
    try {
      await onResolve(conflict, choice);
    } finally {
      setBusy(false);
    }
  };

  const tabs: { id: Tab; label: string }[] = [
    { id: 'merge', label: `Merge (${hunkCount} ${hunkCount === 1 ? 'change' : 'changes'})` },
    { id: 'local', label: 'This device' },
    { id: 'remote', label: 'Server' },
    ...(conflict.baseContent !== undefined ? [{ id: 'base' as Tab, label: 'Last synced' }] : []),
  ];

  const pre = 'whitespace-pre-wrap break-words font-mono text-xs p-3 rounded-lg';

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Resolve sync conflict">
      <div className="bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-2xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col">
        <div className="p-4 border-b border-slate-200 dark:border-slate-700">
          <h2 className="text-lg font-bold">Sync conflict: {conflict.title}</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            This note changed here and on the server since the last sync.
            {conflicts.length > 1 && ` ${conflicts.length - 1} more after this one.`}
          </p>
          <div className="flex gap-1 mt-3">
            {tabs.map(t => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-3 py-1.5 rounded-lg text-sm ${tab === t.id ? 'bg-slate-200 dark:bg-slate-600 font-semibold' : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700'}`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4 space-y-2">
          {tab === 'merge' && (
            <>
              {segments.map((s, i) =>
                s.kind === 'same' ? (
                  <pre key={i} className={`${pre} text-slate-500 dark:text-slate-400`}>{s.text}</pre>
                ) : (
                  <div key={i} className="grid grid-cols-1 md:grid-cols-2 gap-2 border border-amber-300 dark:border-amber-700 rounded-lg p-2" data-testid="conflict-hunk">
                    {(['local', 'remote'] as const).map(side => (
                      <div key={side}>
                        <div className="text-xs font-semibold mb-1">{side === 'local' ? 'This device' : 'Server'}</div>
                        <pre className={`${pre} ${side === 'local' ? 'bg-green-50 dark:bg-green-900/30' : 'bg-blue-50 dark:bg-blue-900/30'}`}>
                          {(side === 'local' ? s.local : s.remote) || '(nothing)'}
                        </pre>
                      </div>
                    ))}
                    <div className="md:col-span-2 flex gap-2 text-xs">
                      {(['local', 'remote', 'both'] as const).map(side => (
                        <label key={side} className="flex items-center gap-1 cursor-pointer">
                          <input type="radio" name={`hunk-${i}`} checked={s.choice === side} onChange={() => choose(i, side)} />
                          {side === 'local' ? 'Use this device' : side === 'remote' ? 'Use server' : 'Keep both'}
                        </label>
                      ))}
                    </div>
                  </div>
                ),
              )}
              <div className="pt-2">
                <div className="text-xs font-semibold mb-1">Merged result{edited ? ' (edited)' : ''}</div>
                <textarea
                  aria-label="Merged result"
                  value={merged}
                  onChange={e => { setMerged(e.target.value); setEdited(true); }}
                  className="w-full h-48 font-mono text-xs p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                />
              </div>
            </>
          )}
          {tab === 'local' && <pre className={`${pre} bg-slate-50 dark:bg-slate-900`}>{conflict.localContent}</pre>}
          {tab === 'remote' && <pre className={`${pre} bg-slate-50 dark:bg-slate-900`}>{conflict.remoteContent}</pre>}
          {tab === 'base' && <pre className={`${pre} bg-slate-50 dark:bg-slate-900`}>{conflict.baseContent}</pre>}
        </div>

        <div className="p-4 border-t border-slate-200 dark:border-slate-700 flex flex-wrap gap-2 justify-end">
          <button disabled={busy} onClick={onDismiss} className="px-4 py-2 rounded-lg text-sm text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700" title="Keeps your version as a separate conflict copy and takes the server's">
            Decide later
          </button>
          <button disabled={busy} onClick={() => run({ kind: 'remote' })} className="px-4 py-2 rounded-lg text-sm bg-slate-200 dark:bg-slate-600">
            Keep server
          </button>
          <button disabled={busy} onClick={() => run({ kind: 'local' })} className="px-4 py-2 rounded-lg text-sm bg-slate-200 dark:bg-slate-600">
            Keep this device
          </button>
          <button disabled={busy} onClick={() => run({ kind: 'merge', content: merged })} className="px-4 py-2 rounded-lg text-sm bg-blue-600 text-white font-semibold">
            Save merge
          </button>
        </div>
      </div>
    </div>
  );
};
