// Pure logic for Hall of Fame city. Erasable TS only (no enums) so
// `node --experimental-strip-types --test` can import it directly.

export interface HofEntry {
  id: string;
  rank: number;
  display_name: string;
  topic: string;
  score: number;
  required: number;
  review_line: string;
  photo_url: string | null;
  avatar_seed: string;
  scenario: { id: string; name: string };
  is_seed: boolean;
  created_at: string;
}

export type DistrictId = 'skyline' | 'downtown' | 'midtown' | 'alley' | 'outer';

export interface District { id: DistrictId; label: string; sub: string; z: number; }

export const DISTRICTS: District[] = [
  { id: 'skyline', label: 'Skyline Tower', sub: 'Ranks 1–3 · the crown', z: 0 },
  { id: 'downtown', label: 'Downtown Avenue', sub: 'Ranks 4–25 · stacked facades', z: -140 },
  { id: 'midtown', label: 'Midtown Streets', sub: 'Ranks 26–100 · posters & taxis', z: -320 },
  { id: 'alley', label: 'The Alley', sub: 'Fresh off the rope · newest 20', z: -470 },
  { id: 'outer', label: 'Outer Blocks', sub: 'Ranks 101–500 · distant windows', z: -600 },
];

export function districtForRank(rank: number): DistrictId {
  if (rank <= 3) return 'skyline';
  if (rank <= 25) return 'downtown';
  if (rank <= 100) return 'midtown';
  return 'outer';
}

/** Alley shows newest 20 regardless of rank; ordering is by created_at desc. */
export function alleyEntries(entries: HofEntry[], newest: HofEntry[]): HofEntry[] {
  const sorted = [...newest].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return sorted.slice(0, 20);
}

export function newestIds(entries: HofEntry[]): Set<string> {
  return new Set(alleyEntries(entries, entries).map((e) => e.id));
}

/** Deterministic PRNG from a string seed (avatar colours/layout). */
export function seedHash(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface AvatarSpec {
  bg: string; skin: string; hair: string; accent: string;
  hairStyle: number; glasses: boolean; smile: number; blush: boolean;
}

const SKINS = ['#F1C27D', '#E0AC69', '#C68642', '#8D5524', '#FFDBAC', '#F5D7B1'];
const HAIRS = ['#1A1210', '#3B2314', '#7A4A21', '#C9A227', '#5B5B5B', '#BB2649', '#2EC4B6'];
const BGS = ['#241227', '#12202B', '#2B1212', '#12261B', '#1B1B2E', '#2E1B12'];
const ACCENTS = ['#BB2649', '#D8B36A', '#2EC4B6', '#7C6FF0', '#FF8A3D'];

export function avatarForSeed(seed: string): AvatarSpec {
  const rnd = mulberry32(seedHash(seed || 'guest'));
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
  return {
    bg: pick(BGS), skin: pick(SKINS), hair: pick(HAIRS), accent: pick(ACCENTS),
    hairStyle: Math.floor(rnd() * 4), glasses: rnd() > 0.62,
    smile: rnd(), blush: rnd() > 0.55,
  };
}

/** LRU cache with fixed capacity; get() refreshes recency. */
export class LruCache<V> {
  private map = new Map<string, V>();
  private capacity: number;
  constructor(capacity: number) { this.capacity = capacity; }
  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) { this.map.delete(key); this.map.set(key, v); }
    return v;
  }
  set(key: string, value: V): string[] {
    const evicted: string[] = [];
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const first = this.map.keys().next().value as string;
      this.map.delete(first); evicted.push(first);
    }
    return evicted;
  }
  has(key: string): boolean { return this.map.has(key); }
  delete(key: string): boolean { return this.map.delete(key); }
  get size(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  keys(): string[] { return [...this.map.keys()]; }
}

export interface CameraStop { z: number; entryId: string | null; label: string; }

export function stopForEntry(entry: HofEntry): number {
  const d = DISTRICTS.find((x) => x.id === districtForRank(entry.rank));
  const base = d ? d.z : 0;
  if (entry.rank <= 3) return (entry.rank - 1) * -18;
  if (entry.rank <= 25) return base - (entry.rank - 4) * 6;
  if (entry.rank <= 100) return base - (entry.rank - 26) * 2.4;
  return base - Math.min(400, (entry.rank - 101) * 0.8);
}

export function planStops(entries: HofEntry[]): CameraStop[] {
  const stops: CameraStop[] = DISTRICTS.map((d) => ({ z: d.z, entryId: null, label: d.label }));
  return stops;
}

export function clampZ(z: number): number {
  return Math.max(DISTRICTS[DISTRICTS.length - 1].z - 40, Math.min(44, z));
}

export function searchEntries(entries: HofEntry[], query: string, limit = 8): HofEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const starts: HofEntry[] = []; const contains: HofEntry[] = []; const topic: HofEntry[] = [];
  for (const e of entries) {
    const name = e.display_name.toLowerCase();
    if (name.startsWith(q)) starts.push(e);
    else if (name.includes(q)) contains.push(e);
    else if (e.topic.toLowerCase().includes(q)) topic.push(e);
  }
  const byRank = (a: HofEntry, b: HofEntry) => a.rank - b.rank;
  return [...starts.sort(byRank), ...contains.sort(byRank), ...topic.sort(byRank)].slice(0, limit);
}

/** Merge a cursor-paginated page into the existing list, deduped by id, rank-sorted. */
export function mergeCursorPage(existing: HofEntry[], page: HofEntry[]): HofEntry[] {
  const seen = new Set(existing.map((e) => e.id));
  const out = [...existing];
  for (const e of page) if (!seen.has(e.id)) { seen.add(e.id); out.push(e); }
  out.sort((a, b) => a.rank - b.rank);
  return out;
}

export function ownerEntryId(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('entry');
    if (fromQuery) return fromQuery;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('larp.hof.owner.')) return k.slice('larp.hof.owner.'.length);
    }
  } catch { /* storage unavailable */ }
  return null;
}

export function isNewId(prev: HofEntry[], next: HofEntry[]): HofEntry[] {
  const ids = new Set(prev.map((e) => e.id));
  return next.filter((e) => !ids.has(e.id));
}
