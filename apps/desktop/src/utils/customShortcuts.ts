export const FILE_SHORTCUTS = [
  { id: 'open_default', defaultCombo: 'Ctrl+Shift+O', labelKey: 'app_shell.open_with_default_app' },
  { id: 'reveal_file', defaultCombo: 'Ctrl+Shift+R', labelKey: 'explorer.reveal_in_system' },
  { id: 'copy_path', defaultCombo: 'Ctrl+Shift+P', labelKey: 'menu.copy_path' },
  { id: 'copy_name', defaultCombo: 'Ctrl+Shift+N', labelKey: 'menu.copy_name' },
  { id: 'toggle_favorite', defaultCombo: 'Ctrl+Shift+D', labelKey: 'home.favorite_add' },
] as const;

export const CUSTOM_SHORTCUTS_PREF_KEY = 'shortcuts.overrides';

export type CustomShortcutActionId =
  | 'command_palette'
  | 'open_file'
  | typeof FILE_SHORTCUTS[number]['id']
  | 'properties'
  | 'reload_tab'
  | 'close_tab'
  | 'reopen_closed_tab'
  | 'return_to_folder'
  | 'shortcuts_help'
  | 'open_settings';

export interface CustomShortcutDef {
  id: CustomShortcutActionId;
  defaultCombo: string;
  labelKey: string;
}

export const CUSTOM_SHORTCUT_DEFS: CustomShortcutDef[] = [
  { id: 'command_palette', defaultCombo: 'Ctrl+K', labelKey: 'key_bindings.action_palette' },
  { id: 'open_file', defaultCombo: 'Ctrl+O', labelKey: 'key_bindings.action_open_file' },
  ...FILE_SHORTCUTS,
  { id: 'properties', defaultCombo: 'Alt+Enter', labelKey: 'menu.document_properties' },
  { id: 'reload_tab', defaultCombo: 'Ctrl+R', labelKey: 'key_bindings.action_reload_tab' },
  { id: 'close_tab', defaultCombo: 'Ctrl+W', labelKey: 'key_bindings.action_close_tab' },
  {
    id: 'reopen_closed_tab',
    defaultCombo: 'Ctrl+Shift+T',
    labelKey: 'key_bindings.action_reopen_closed',
  },
  {
    id: 'return_to_folder',
    defaultCombo: 'Ctrl+Shift+E',
    labelKey: 'key_bindings.action_return_to_folder',
  },
  { id: 'shortcuts_help', defaultCombo: 'Ctrl+/', labelKey: 'key_bindings.action_shortcuts_help' },
  { id: 'open_settings', defaultCombo: 'Ctrl+,', labelKey: 'key_bindings.action_open_settings' },
];

export type ShortcutOverrides = Partial<Record<CustomShortcutActionId, string>>;

const VALID_ACTION_IDS = new Set<string>(CUSTOM_SHORTCUT_DEFS.map((d) => d.id));

/** System & navigation keys that may never be overridden (ADR-011 Hard Reserved). */
const HARD_RESERVED = new Set<string>([
  'Alt+F4',
  'Ctrl+Alt+Delete',
  'Tab',
  'Shift+Tab',
  'Escape',
  'Enter',
]);

/**
 * Fixed (non-customizable) app shortcuts. Custom actions match at the shell
 * layer before viewer handlers, so rebinding onto one of these would silently
 * shadow find/print/goto/etc. in every viewer (QA-05). The snapshot hotkey is
 * itself customizable elsewhere; only its default is listed here.
 */
const FIXED_APP_SHORTCUTS = new Set<string>([
  'Ctrl+PageUp',
  'Ctrl+PageDown',
  'Ctrl+F',
  'Ctrl+P',
  'Ctrl+B',
  'Ctrl+G',
  'Ctrl+D',
  'Ctrl+E',
  'Ctrl+N',
  'Ctrl+Shift+N',
  'Ctrl+S',
  'Ctrl+Shift+S',
  'Ctrl+0',
  'Ctrl+=',
  'Ctrl+-',
  'Alt+L',
  'Alt+Shift+S',
  'F2',
  'F3',
  'F5',
]);

const HARD_RESERVED_LOWER = new Set(Array.from(HARD_RESERVED, (k) => k.toLowerCase()));
const FIXED_APP_SHORTCUTS_LOWER = new Set(Array.from(FIXED_APP_SHORTCUTS, (k) => k.toLowerCase()));

function isReserved(combo: string): boolean {
  const lower = combo.toLowerCase();
  return HARD_RESERVED_LOWER.has(lower) ||
    FIXED_APP_SHORTCUTS_LOWER.has(lower) ||
    (!/^(Ctrl|Alt)\+/i.test(combo) && !/^F([1-9]|12)$/i.test(combo)) ||
    /^(Ctrl\+(Shift\+)?(Tab|[1-9]|[ACVXYZ]|Arrow\w+)|Alt\+Arrow\w+|F10|F11)$/i.test(combo);
}

const MODIFIER_ONLY_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'AltGraph']);

const KEY_CODE_ALIASES: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Space: 'Space',
};

/**
 * Formats a `KeyboardEvent` into a canonical shortcut string (e.g. `Ctrl+Shift+K`).
 * Returns `null` for modifier-only presses, IME composing keys, or `AltGraph` (ADR-011).
 */
export function formatShortcutFromEvent(
  event: Pick<
    KeyboardEvent,
    'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'key' | 'code' | 'isComposing' | 'getModifierState'
  >,
): string | null {
  if (event.isComposing || event.key === 'Process') return null;
  if (MODIFIER_ONLY_KEYS.has(event.key)) return null;
  // Exclude AltGraph (Ctrl+Alt on non-US keyboards) so printable symbols are never hijacked.
  if (event.getModifierState?.('AltGraph')) return null;

  const mods: string[] = [];
  if (event.ctrlKey || event.metaKey) mods.push('Ctrl');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');

  let key = event.key;
  if (KEY_CODE_ALIASES[event.code]) {
    key = KEY_CODE_ALIASES[event.code];
  } else if (/^Key([A-Z])$/.test(event.code)) {
    key = event.code.slice(3);
  } else if (/^Digit([0-9])$/.test(event.code)) {
    key = event.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/i.test(event.key)) {
    key = event.key.toUpperCase();
  } else if (key.length === 1) {
    key = key.toUpperCase();
  }

  if (!key) return null;
  return [...mods, key].join('+');
}

export function getEffectiveShortcut(
  actionId: CustomShortcutActionId,
  overrides: ShortcutOverrides,
): string {
  const def = CUSTOM_SHORTCUT_DEFS.find((d) => d.id === actionId);
  if (overrides[actionId]) return overrides[actionId];
  const combo = def?.defaultCombo ?? '';
  // A binding saved before a new default was introduced keeps priority.
  if (FILE_SHORTCUTS.some(item => item.id === actionId) &&
      Object.values(overrides).some(value => value.toLowerCase() === combo.toLowerCase())) return '';
  return combo;
}

export type ShortcutConflict =
  | { kind: 'reserved' }
  | { kind: 'duplicate'; actionId: CustomShortcutActionId };

export function detectShortcutConflict(
  actionId: CustomShortcutActionId,
  combo: string,
  overrides: ShortcutOverrides,
): ShortcutConflict | null {
  if (isReserved(combo)) {
    return { kind: 'reserved' };
  }
  const normalized = combo.toLowerCase();
  for (const def of CUSTOM_SHORTCUT_DEFS) {
    if (def.id === actionId) continue;
    const other = getEffectiveShortcut(def.id, overrides);
    if (other.toLowerCase() === normalized) {
      return { kind: 'duplicate', actionId: def.id };
    }
  }
  return null;
}

export function parseShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: ShortcutOverrides = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_ACTION_IDS.has(k) || typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed || trimmed.length > 40 || isReserved(trimmed)) continue;
    out[k as CustomShortcutActionId] = trimmed;
  }
  return out;
}

export function matchesActionShortcut(
  event: KeyboardEvent,
  actionId: CustomShortcutActionId,
  overrides: ShortcutOverrides,
): boolean {
  const pressed = formatShortcutFromEvent(event);
  if (!pressed || isReserved(pressed)) return false;
  return pressed.toLowerCase() === getEffectiveShortcut(actionId, overrides).toLowerCase();
}
