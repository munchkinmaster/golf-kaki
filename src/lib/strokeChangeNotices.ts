/**
 * "Your strokes just changed" notices for a live round.
 *
 * A pair's front-9 deal should only change mid-round when someone edits it in
 * the in-round Lobby. When it changes any other way it changes every hole's
 * stroke flags, wins and losses, and money at once — and on 2026-12-06 (PJ5N)
 * it dropped from 6 to 0 at the turn without a word, and the host only worked
 * it out from the leaderboard moving. So any change this phone didn't make
 * itself is now announced, saying from what to what, until it's dismissed.
 *
 * Shared per match rather than per screen: useLiveRound runs once per mounted
 * round screen (Scorecard, Leaderboard, Lobby…), each detecting the same
 * change from the same broadcast. One list means one notice, and dismissing it
 * on the Scorecard also clears it from the Leaderboard.
 */

/** Positive = the pair's player A gives player B (game_matchups' sign convention). Keyed by pairKey. */
export type SignedDeals = Record<string, number>;

export type StrokeChange = { pairKey: string; from: number; to: number };

/**
 * Pairs whose deal moved between two readings, skipping any whose new value
 * this phone wrote itself. A pair missing from `prev` is new, not changed.
 */
export function detectStrokeChanges(prev: SignedDeals, next: SignedDeals, ownWrites: ReadonlyMap<string, number>): StrokeChange[] {
  return Object.entries(next)
    .filter(([key, to]) => prev[key] !== undefined && prev[key] !== to && ownWrites.get(key) !== to)
    .map(([key, to]) => ({ pairKey: key, from: prev[key]!, to }));
}

/**
 * Folds new changes into the current list, one entry per pair: a second change
 * keeps the original "from" (6 → 0 → 3 reads as 6 → 3), and a pair changed
 * back to where it started drops out.
 */
export function mergeStrokeChanges(current: StrokeChange[], incoming: StrokeChange[]): StrokeChange[] {
  const byPair = new Map(current.map((c) => [c.pairKey, c]));
  incoming.forEach((c) => {
    const from = byPair.get(c.pairKey)?.from ?? c.from;
    if (from === c.to) byPair.delete(c.pairKey);
    else byPair.set(c.pairKey, { pairKey: c.pairKey, from, to: c.to });
  });
  return [...byPair.values()];
}

type MatchNotices = { changes: StrokeChange[]; ownWrites: Map<string, number>; listeners: Set<() => void> };

const store = new Map<string, MatchNotices>();
const EMPTY: StrokeChange[] = [];

function entry(matchId: string): MatchNotices {
  let e = store.get(matchId);
  if (!e) {
    e = { changes: EMPTY, ownWrites: new Map(), listeners: new Set() };
    store.set(matchId, e);
  }
  return e;
}

function emit(e: MatchNotices) {
  e.listeners.forEach((l) => l());
}

/** Records a deal this phone just wrote, so it isn't announced back to the person who made it. */
export function recordOwnStrokeWrite(matchId: string, pairKey: string, signed: number) {
  entry(matchId).ownWrites.set(pairKey, signed);
}

export function ownStrokeWrites(matchId: string): ReadonlyMap<string, number> {
  return entry(matchId).ownWrites;
}

export function addStrokeChanges(matchId: string, incoming: StrokeChange[]) {
  if (incoming.length === 0) return;
  const e = entry(matchId);
  e.changes = mergeStrokeChanges(e.changes, incoming);
  emit(e);
}

export function dismissStrokeChanges(matchId: string) {
  const e = entry(matchId);
  if (e.changes.length === 0) return;
  e.changes = EMPTY;
  emit(e);
}

export function getStrokeChanges(matchId: string): StrokeChange[] {
  return store.get(matchId)?.changes ?? EMPTY;
}

export function subscribeStrokeChanges(matchId: string, listener: () => void): () => void {
  const e = entry(matchId);
  e.listeners.add(listener);
  return () => e.listeners.delete(listener);
}
