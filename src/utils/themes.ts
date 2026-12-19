export type ThemeMode = 'dark' | 'light';

export type StudioThemeId =
  | 'studio-black'
  | 'vector'
  | 'obsidian-amber'
  | 'cobalt-ice'
  | 'british-emerald'
  | 'crimson-tape'
  | 'graphite-mono';

export interface StudioThemeSpec {
  id: StudioThemeId;
  name: string;
  tagline: string;
  accentPrimary: string;
  accentPrimaryHover: string;
  accentSecondary: string;
  accentPrimaryRgb: string;
  accentSecondaryRgb: string;
}

export const STUDIO_THEMES: StudioThemeSpec[] = [
  {
    id: 'studio-black',
    name: 'Studio Black',
    tagline: 'Graphite, brushed silver and walnut with cyan and amber lights',
    accentPrimary: '#52DFE6',
    accentPrimaryHover: '#A1F7F4',
    accentSecondary: '#F2AA50',
    accentPrimaryRgb: '82, 223, 230',
    accentSecondaryRgb: '242, 170, 80',
  },
  {
    id: 'vector',
    name: 'Vector',
    tagline: 'Midnight navy, sharp edges, lime controls and cyan detail',
    accentPrimary: '#CCFF00',
    accentPrimaryHover: '#E0FF66',
    accentSecondary: '#25E7E0',
    accentPrimaryRgb: '204, 255, 0',
    accentSecondaryRgb: '37, 231, 224',
  },
  {
    id: 'obsidian-amber',
    name: 'Obsidian Amber',
    tagline: 'MONOLITH signature warm gold & studio cyan LED',
    accentPrimary: '#E59A3C',
    accentPrimaryHover: '#EEAA54',
    accentSecondary: '#38B2C4',
    accentPrimaryRgb: '229, 154, 60',
    accentSecondaryRgb: '56, 178, 196',
  },
  {
    id: 'cobalt-ice',
    name: 'Cobalt Ice',
    tagline: 'Precision mastering steel blue & glacial aqua',
    accentPrimary: '#3B82F6',
    accentPrimaryHover: '#60A5FA',
    accentSecondary: '#22D3EE',
    accentPrimaryRgb: '59, 130, 246',
    accentSecondaryRgb: '34, 211, 238',
  },
  {
    id: 'british-emerald',
    name: 'British Console',
    tagline: 'Classic mixing desk emerald green & amber cue',
    accentPrimary: '#22C55E',
    accentPrimaryHover: '#4ADE80',
    accentSecondary: '#EAB308',
    accentPrimaryRgb: '34, 197, 94',
    accentSecondaryRgb: '234, 179, 8',
  },
  {
    id: 'crimson-tape',
    name: 'Analog Tape',
    tagline: 'Tape transport VU crimson & copper bias',
    accentPrimary: '#EF4444',
    accentPrimaryHover: '#F87171',
    accentSecondary: '#F59E0B',
    accentPrimaryRgb: '239, 68, 68',
    accentSecondaryRgb: '245, 158, 11',
  },
  {
    id: 'graphite-mono',
    name: 'Graphite Pro',
    tagline: 'Neutral architectural silver & mint telemetry',
    accentPrimary: '#94A3B8',
    accentPrimaryHover: '#CBD5E1',
    accentSecondary: '#2DD4BF',
    accentPrimaryRgb: '148, 163, 184',
    accentSecondaryRgb: '45, 212, 191',
  },
];

const DEFAULT_THEME: StudioThemeId = 'studio-black';
const STORAGE_MODE_KEY = 'monolith.theme.mode';
const STORAGE_THEME_KEY = 'monolith.theme.id';

export function getStudioThemeSpec(themeId: StudioThemeId): StudioThemeSpec {
  return STUDIO_THEMES.find((t) => t.id === themeId) ?? STUDIO_THEMES.find((t) => t.id === DEFAULT_THEME)!;
}

export function loadSavedThemePrefs(): { mode: ThemeMode; themeId: StudioThemeId } {
  try {
    if (typeof localStorage === 'undefined') {
      return { mode: 'dark', themeId: DEFAULT_THEME };
    }
    // Adopt the new default once on upgrade. Subsequent user choices persist.
    if (localStorage.getItem('monolith.theme.studioBlackDefault') !== '1') {
      saveThemePrefs('dark', DEFAULT_THEME);
      localStorage.setItem('monolith.theme.studioBlackDefault', '1');
    }
    const rawMode = localStorage.getItem(STORAGE_MODE_KEY);
    const rawTheme = localStorage.getItem(STORAGE_THEME_KEY);
    const mode: ThemeMode = rawMode === 'light' ? 'light' : 'dark';
    const validTheme = STUDIO_THEMES.some((t) => t.id === rawTheme);
    const themeId: StudioThemeId = validTheme
      ? (rawTheme as StudioThemeId)
      : DEFAULT_THEME;
    return { mode, themeId };
  } catch {
    return { mode: 'dark', themeId: DEFAULT_THEME };
  }
}

export function saveThemePrefs(mode: ThemeMode, themeId: StudioThemeId): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_MODE_KEY, mode);
    localStorage.setItem(STORAGE_THEME_KEY, themeId);
  } catch {
    // Ignore storage restriction failures
  }
}

export function applyThemeToDocument(mode: ThemeMode, themeId: StudioThemeId): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const spec = getStudioThemeSpec(themeId);
  root.dataset.themeMode = mode;
  root.dataset.studioTheme = spec.id;
  root.style.colorScheme = mode;
  root.style.setProperty('--mono-accent', spec.accentPrimary);
  root.style.setProperty('--mono-accent-hover', spec.accentPrimaryHover);
  root.style.setProperty('--mono-accent-2', spec.accentSecondary);
  root.style.setProperty('--mono-accent-rgb', spec.accentPrimaryRgb);
  root.style.setProperty('--mono-accent2-rgb', spec.accentSecondaryRgb);
  root.style.setProperty('--color-amber-led', spec.accentPrimary);
  root.style.setProperty('--color-cyan-led', spec.accentSecondary);
}
