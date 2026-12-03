// Mission progress: which missions are unlocked and the best result for each.

export interface MissionRecord {
  completed: boolean;
  bestEnding?: 'promotion' | 'recognition' | 'demotion';
  bestRank?: number; // 0..5 stars
  bestTime?: number; // seconds
  ghost?: boolean;
}

interface SaveData {
  missions: Record<string, MissionRecord>;
  seenIntro: boolean;
  totalCookies: number;
}

const KEY = 'elf.save.v2';

const ENDINGS = ['promotion', 'recognition', 'demotion'] as const;

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Rebuild the save from storage field by field, dropping anything malformed. */
function sanitize(raw: unknown): SaveData {
  const out: SaveData = { missions: {}, seenIntro: false, totalCookies: 0 };
  if (!raw || typeof raw !== 'object') return out;
  const src = raw as Record<string, unknown>;
  out.seenIntro = src.seenIntro === true;
  out.totalCookies = num(src.totalCookies) ?? 0;
  const missions = src.missions;
  if (missions && typeof missions === 'object') {
    for (const [id, r] of Object.entries(missions as Record<string, unknown>)) {
      if (!r || typeof r !== 'object') continue;
      const m = r as Record<string, unknown>;
      out.missions[id] = {
        completed: m.completed === true,
        bestEnding: ENDINGS.find((e) => e === m.bestEnding),
        bestRank: num(m.bestRank),
        bestTime: num(m.bestTime),
        ghost: m.ghost === true,
      };
    }
  }
  return out;
}

function load(): SaveData {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return sanitize(JSON.parse(raw));
  } catch { /* storage unavailable or corrupt */ }
  return { missions: {}, seenIntro: false, totalCookies: 0 };
}

export const save: SaveData = load();

export function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(save)); } catch { /* ignore */ }
}

export function recordMission(id: string, rec: MissionRecord) {
  const prev = save.missions[id];
  const order = { promotion: 3, recognition: 2, demotion: 1 } as const;
  const better = (a?: MissionRecord['bestEnding'], b?: MissionRecord['bestEnding']) =>
    (a ? order[a] : 0) >= (b ? order[b] : 0) ? a : b;
  save.missions[id] = {
    completed: (prev?.completed ?? false) || rec.completed,
    bestEnding: better(rec.bestEnding, prev?.bestEnding),
    bestRank: Math.max(prev?.bestRank ?? 0, rec.bestRank ?? 0),
    bestTime: rec.completed
      ? Math.min(prev?.bestTime ?? Infinity, rec.bestTime ?? Infinity)
      : prev?.bestTime,
    ghost: (prev?.ghost ?? false) || (rec.ghost ?? false),
  };
  persist();
}
