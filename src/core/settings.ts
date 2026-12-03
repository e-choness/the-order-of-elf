// Persistent player settings (localStorage, wrapped so private windows still work).

export type Quality = 'low' | 'medium' | 'high' | 'ultra';

export interface Settings {
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  sensitivity: number;
  invertY: boolean;
  fov: number;
  quality: Quality;
  subtitles: boolean;
  subtitleSize: 'small' | 'medium' | 'large';
  reduceMotion: boolean;
  headBob: boolean;
  showVisionCones: boolean;
  crouchToggle: boolean;
}

const KEY = 'elf.settings.v2';

export const defaultSettings: Settings = {
  masterVolume: 0.8,
  musicVolume: 0.55,
  sfxVolume: 0.9,
  sensitivity: 1,
  invertY: false,
  fov: 78,
  quality: 'high',
  subtitles: true,
  subtitleSize: 'medium',
  reduceMotion: false,
  headBob: true,
  showVisionCones: true,
  crouchToggle: true,
};

const RANGES: Partial<Record<keyof Settings, [number, number]>> = {
  masterVolume: [0, 1], musicVolume: [0, 1], sfxVolume: [0, 1], sensitivity: [0.2, 3], fov: [60, 100],
};
const CHOICES: Partial<Record<keyof Settings, readonly string[]>> = {
  quality: ['low', 'medium', 'high', 'ultra'],
  subtitleSize: ['small', 'medium', 'large'],
};

/** Keep only known keys with the right type and range, so stale or hand-edited storage can't break the game. */
function sanitize(raw: unknown): Settings {
  const out = { ...defaultSettings };
  if (!raw || typeof raw !== 'object') return out;
  const src = raw as Record<string, unknown>;
  for (const k of Object.keys(defaultSettings) as (keyof Settings)[]) {
    const v = src[k];
    const def = defaultSettings[k];
    if (typeof v !== typeof def) continue;
    if (typeof v === 'number') {
      const r = RANGES[k];
      if (!Number.isFinite(v)) continue;
      (out as Record<string, unknown>)[k] = r ? Math.min(r[1], Math.max(r[0], v)) : v;
    } else if (typeof v === 'string') {
      if (CHOICES[k]?.includes(v)) (out as Record<string, unknown>)[k] = v;
    } else {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return sanitize(JSON.parse(raw));
  } catch { /* storage unavailable or corrupt */ }
  return { ...defaultSettings };
}

type Listener = (s: Settings) => void;
const listeners = new Set<Listener>();

export const settings: Settings = load();

export function updateSettings(patch: Partial<Settings>) {
  Object.assign(settings, patch);
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  listeners.forEach((l) => l(settings));
}

export function onSettings(l: Listener) {
  listeners.add(l);
  return () => listeners.delete(l);
}
