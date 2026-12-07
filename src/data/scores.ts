/**
 * Live-round scoring: hole-by-hole gross scores (`scores`), the mid-round
 * back-9 re-strike write (`game_matchups.back_nine_strokes`), and finishing a
 * match. Pairwise stroke *deals* themselves (front-9 config, ledger fallback)
 * stay in data/matches.ts (fetchMatchups/upsertMatchup) — this module only
 * adds the one game_matchups column those didn't need yet.
 */

import type { HoleScoreMap } from './round';
import { withRetry } from '../lib/retry';
import { supabase } from '../lib/supabase';

export type ScoreMap = HoleScoreMap;

/** Every score row recorded for this match so far, folded into a sparse per-player/per-hole map. */
export async function fetchScores(matchId: string): Promise<ScoreMap> {
  return withRetry(() => fetchScoresOnce(matchId));
}

async function fetchScoresOnce(matchId: string): Promise<ScoreMap> {
  const { data, error } = await supabase.from('scores').select('player_id, hole_number, gross_strokes').eq('match_id', matchId);
  if (error) throw error;

  const scores: ScoreMap = {};
  for (const row of data as { player_id: string; hole_number: number; gross_strokes: number }[]) {
    (scores[row.player_id] ??= {})[row.hole_number] = row.gross_strokes;
  }
  return scores;
}

/** Upsert on (match_id, player_id, hole_number) — safe to retry blindly. */
export async function saveScore(matchId: string, playerId: string, holeNumber: number, grossStrokes: number): Promise<void> {
  await withRetry(async () => {
    const { error } = await supabase
      .from('scores')
      .upsert(
        { match_id: matchId, player_id: playerId, hole_number: holeNumber, gross_strokes: grossStrokes },
        { onConflict: 'match_id,player_id,hole_number' },
      );
    if (error) throw error;
  });
}

/**
 * Persists one pair's re-struck back-9 deal. `playerAId` < `playerBId`
 * (canonical order), and both stroke values use the column's sign convention:
 * positive = a gives b.
 *
 * An existing row only has `back_nine_strokes` changed — its front-9 deal is
 * whatever the Lobby saved, and this must not touch it.
 *
 * With no row yet, the row is created with `frontNineStrokes`: the front-9
 * deal the round has actually been playing to, which useLiveRound seeds from
 * the kaki ledger when a pair has no row. This used to leave the column out
 * and let its `default 0` fill in — so on 2026-12-06 (PJ5N), a pair that had
 * no row when the round started played the front 9 on its carried-over 6
 * strokes, and the moment hole 9 was scored this write created the row with a
 * front-9 deal of 0. Every screen then re-read 0: the stroke flags vanished,
 * the front 9's wins and losses were re-decided at scratch, and the host had
 * to set 6 again by hand in the in-round Lobby.
 *
 * Idempotent — safe to retry or to have two clients race on it (both derive
 * the same front-9 seed).
 */
export async function upsertMatchupBackNine(
  matchId: string,
  playerAId: string,
  playerBId: string,
  backNineStrokes: number,
  frontNineStrokes: number,
): Promise<void> {
  await withRetry(async () => {
    const { data, error } = await supabase
      .from('game_matchups')
      .update({ back_nine_strokes: backNineStrokes })
      .eq('match_id', matchId)
      .eq('player_a_id', playerAId)
      .eq('player_b_id', playerBId)
      .select('id');
    if (error) throw error;
    if ((data ?? []).length > 0) return;

    const { error: insertError } = await supabase
      .from('game_matchups')
      .upsert(
        { match_id: matchId, player_a_id: playerAId, player_b_id: playerBId, front_nine_strokes: frontNineStrokes, back_nine_strokes: backNineStrokes },
        { onConflict: 'match_id,player_a_id,player_b_id' },
      );
    if (insertError) throw insertError;
  });
}

export type LedgerDeal = { playerAId: string; playerBId: string; netStrokesPer9: number };

/**
 * Atomically flips the match to 'finished' and settles every pairwise
 * carry-forward deal into kaki_relationships, in one DB transaction (the
 * `finish_match` RPC — see its migration comment for why this can't be two
 * separate calls). Host-only; enforced inside the RPC itself, not by RLS,
 * since the function runs security definer to get past kaki_relationships'
 * participants-only write policy. Idempotent to retry: re-running just
 * re-applies the same deals and a fresh finished_at.
 */
export async function finishMatchAndSettleLedger(matchId: string, deals: LedgerDeal[]): Promise<string> {
  return withRetry(async () => {
    const { data, error } = await supabase.rpc('finish_match', {
      p_match_id: matchId,
      p_deals: deals.map((d) => ({ player_a_id: d.playerAId, player_b_id: d.playerBId, net_strokes_per_9: d.netStrokesPer9 })),
    });
    if (error) throw error;
    return data as string;
  });
}
