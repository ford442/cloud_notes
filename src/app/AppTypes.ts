export const EDITOR_MODES = ['simple', 'rich', 'graph', 'canvas', 'flashcards', 'tasks', 'named-notes', 'music', 'playlists', 'mod-songs', 'presets', 'textures', 'library-browser', 'effects-media'] as const;
export type EditorMode = typeof EDITOR_MODES[number];
