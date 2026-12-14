import type { ThemeId } from '../store/appStore';

export interface ThemeSwatch {
  id: ThemeId;
  bg: string;
  fg: string;
}

export const THEME_SWATCHES: readonly ThemeSwatch[] = [
  { id: 'light', bg: '#ffffff', fg: '#111827' },
  { id: 'paper', bg: '#faf7f0', fg: '#1f1c17' },
  { id: 'sepia', bg: '#f3e8d2', fg: '#2b2115' },
  { id: 'dark', bg: '#111215', fg: '#f1f3f7' },
];
