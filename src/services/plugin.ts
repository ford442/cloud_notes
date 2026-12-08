import type { CommandItem } from '../components/editor/slash-command';
import type { ActionItem } from '../components/CommandPalette';
import type { Note, CloudItemMeta } from './api';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { EditorMode } from '../app/AppTypes';

export interface DialogRequest {
  type: 'alert' | 'confirm' | 'prompt';
  message: string;
  defaultValue?: string;
}

export type DialogHandler = (request: DialogRequest) => Promise<string | boolean | undefined | null>;

export interface PluginContext {
  registerCommand: (command: CommandItem) => void;
  registerCommandProvider: (provider: () => CommandItem[]) => void;
  registerAction: (action: ActionItem) => void;
  getCurrentNote: () => Note | null;
  getAllNotes: () => CloudItemMeta[];
  updateNote: (updates: Partial<Note>) => Promise<void>;
  createNote: (note: Partial<Note>) => Promise<void>;
  deleteNote: (id: string) => Promise<void>;
  navigateTo: (id: string) => void;
  getCanvasAPI: () => ExcalidrawImperativeAPI | null;
  setMode: (mode: EditorMode) => void;
  setFocusMode: (enabled: boolean) => void;
  alert: (message: string) => Promise<void>;
  confirm: (message: string) => Promise<boolean>;
  prompt: (message: string, defaultValue?: string) => Promise<string | null>;
}

export interface Plugin {
  id: string;
  name: string;
  init: (context: PluginContext) => void;
  /**
   * Called by `PluginRegistry.unregister`, before the registry drops the plugin's commands,
   * command providers and palette actions. Use it to release anything `init` set up outside
   * the registry (timers, listeners).
   */
  destroy?: (context: PluginContext) => void;
}

/** What one plugin has registered, so `unregister` can drop exactly that. */
interface PluginRegistrations {
  context: PluginContext;
  commandKeys: Set<string>;
  providers: Set<() => CommandItem[]>;
  actionIds: Set<string>;
}

class PluginRegistryService {
  private plugins: Map<string, Plugin> = new Map();
  private registrations: Map<string, PluginRegistrations> = new Map();
  private commands: Map<string, CommandItem> = new Map();
  private commandProviders: (() => CommandItem[])[] = [];
  private actions: Map<string, ActionItem> = new Map();

  // Callbacks provided by App
  private noteGetter: () => Note | null = () => null;
  private allNotesGetter: () => CloudItemMeta[] = () => [];
  private noteUpdater: (updates: Partial<Note>) => Promise<void> | void = () => {};
  public noteCreator: (note: Partial<Note>) => Promise<void> | void = () => {};
  private noteDeleter: (id: string) => Promise<void> = async () => {};
  private navigator: (id: string) => void = () => {};
  private modeSetter: (mode: EditorMode) => void = () => {};
  private focusModeSetter: (enabled: boolean) => void = () => {};
  private canvasAPI: ExcalidrawImperativeAPI | null = null;
  private dialogHandler: DialogHandler = async () => null;

  setDialogHandler(handler: DialogHandler) {
    this.dialogHandler = handler;
  }

  async alert(message: string): Promise<void> {
    await this.dialogHandler({ type: 'alert', message });
  }

  async confirm(message: string): Promise<boolean> {
    const result = await this.dialogHandler({ type: 'confirm', message });
    return result === true;
  }

  async prompt(message: string, defaultValue?: string): Promise<string | null> {
    const result = await this.dialogHandler({ type: 'prompt', message, defaultValue });
    return typeof result === 'string' ? result : null;
  }

  setNoteGetter(getter: () => Note | null) {
    this.noteGetter = getter;
  }

  setAllNotesGetter(getter: () => CloudItemMeta[]) {
    this.allNotesGetter = getter;
  }

  setNoteUpdater(updater: (updates: Partial<Note>) => Promise<void> | void) {
    this.noteUpdater = updater;
  }

  setNoteCreator(creator: (note: Partial<Note>) => Promise<void> | void) {
    this.noteCreator = creator;
  }

  setNoteDeleter(deleter: (id: string) => Promise<void>) {
    this.noteDeleter = deleter;
  }

  setNavigator(navigator: (id: string) => void) {
    this.navigator = navigator;
  }

  setModeSetter(setter: (mode: EditorMode) => void) {
    this.modeSetter = setter;
  }

  setFocusModeSetter(setter: (enabled: boolean) => void) {
    this.focusModeSetter = setter;
  }

  setCanvasAPI(api: ExcalidrawImperativeAPI | null) {
    this.canvasAPI = api;
  }

  getCurrentNote(): Note | null {
    return this.noteGetter();
  }

  async updateNote(updates: Partial<Note>): Promise<void> {
    await this.noteUpdater(updates);
  }

  register(plugin: Plugin) {
    if (this.plugins.has(plugin.id)) {
      console.warn(`Plugin ${plugin.id} is already registered.`);
      return;
    }
    this.plugins.set(plugin.id, plugin);
    this.initPlugin(plugin);
  }

  /**
   * Removes a plugin: runs its `destroy` hook, then drops every command, command provider and
   * palette action it registered. Returns false if the id was not registered.
   */
  unregister(id: string): boolean {
    const plugin = this.plugins.get(id);
    if (!plugin) return false;
    const owned = this.registrations.get(id);

    if (plugin.destroy && owned) {
      try {
        plugin.destroy(owned.context);
      } catch (e) {
        console.error(`Plugin ${id} failed to destroy cleanly:`, e);
      }
    }

    if (owned) {
      owned.commandKeys.forEach(key => this.commands.delete(key));
      owned.actionIds.forEach(actionId => this.actions.delete(actionId));
      this.commandProviders = this.commandProviders.filter(p => !owned.providers.has(p));
    }
    this.registrations.delete(id);
    this.plugins.delete(id);
    return true;
  }

  private initPlugin(plugin: Plugin) {
    const owned = {
      commandKeys: new Set<string>(),
      providers: new Set<() => CommandItem[]>(),
      actionIds: new Set<string>(),
    };
    const context: PluginContext = {
      registerCommand: (cmd) => {
        const commandKey = `${plugin.id}:${cmd.section ?? 'general'}:${cmd.title}`;
        if (this.commands.has(commandKey)) {
          console.warn(`Command ${commandKey} is already registered.`);
          return;
        }
        this.commands.set(commandKey, cmd);
        owned.commandKeys.add(commandKey);
      },
      registerCommandProvider: (provider) => {
        this.commandProviders.push(provider);
        owned.providers.add(provider);
      },
      registerAction: (action) => {
        if (this.actions.has(action.id)) {
          console.warn(`Action ${action.id} is already registered.`);
          return;
        }
        this.actions.set(action.id, action);
        owned.actionIds.add(action.id);
      },
      getCurrentNote: () => this.noteGetter(),
      getAllNotes: () => this.allNotesGetter(),
      updateNote: async (updates: Partial<Note>) => { await this.noteUpdater(updates); },
      createNote: async (note) => { await this.noteCreator(note); },
      deleteNote: (id) => this.noteDeleter(id),
      navigateTo: (id) => this.navigator(id),
      getCanvasAPI: () => this.canvasAPI,
      setMode: (mode) => this.modeSetter(mode),
      setFocusMode: (enabled) => this.focusModeSetter(enabled),
      alert: (msg) => this.alert(msg),
      confirm: (msg) => this.confirm(msg),
      prompt: (msg, def) => this.prompt(msg, def)
    };

    this.registrations.set(plugin.id, { context, ...owned });

    try {
      plugin.init(context);
      console.log(`Plugin loaded: ${plugin.name}`);
    } catch (e) {
      console.error(`Failed to load plugin ${plugin.id}:`, e);
    }
  }

  getSlashCommands(): CommandItem[] {
    const dynamicCommands = this.commandProviders.flatMap(provider => provider());
    return [...Array.from(this.commands.values()), ...dynamicCommands];
  }

  getActions(): ActionItem[] {
    return Array.from(this.actions.values());
  }

  registerAll(plugins: Plugin[]) {
    plugins.forEach(p => this.register(p));
  }
}

export const PluginRegistry = new PluginRegistryService();
