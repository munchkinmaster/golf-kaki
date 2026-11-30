/**
 * Tournament (stroke play + optional Skins) creation and lobby fetch.
 *
 * S1–S3 (Format/Course/Rules) are still pure local TournamentDraftContext
 * state — nothing about them can change once the tournament exists (see the
 * locked-screen banners on those three), so there's nothing to sync there.
 * From S4 onward, the picture is different: the FIRST player the host
 * invites creates the real tournament + match + host row right there (see
 * createTournament, called from TournamentPlayersScreen) — every invite
 * after that, and the tee/handicap/Skins edits, go live immediately via the
 * functions below, so an invited player can actually see and accept before
 * the host ever reaches S6b. A host who never invites anyone keeps the old
 * single-shot path: everything commits at S6b's "Create tournament" tap.
 *
 * See the migration comment in 20260810120000_tournament_stroke_play.sql for
 * the schema (`tournaments` + `matches.tournament_id` + match_players'
 * tee/handicap columns + `matches.game_settings` for side-game config), and
 * 20260813120000_tournament_player_self_service.sql for match_players.
 * skins_opt_in and the host-can-edit-any-seat policy that the live-edit
 * functions below depend on.
 */

import type { TeeColor } from './courses';
import { computeDifferentialForPlayer } from './handicap';
import { generateMatchCodePreview } from './matches';
import type { MatchStatus } from './matches';
import { deriveRoundStatus } from './multiRound';
import type { TournamentRoundStatus } from './multiRound';
import { localDateString } from './roundDates';
import type { SideGameSettings, SkinsConfig } from './skins';
import { isTransientError, sleep, withRetry } from '../lib/retry';
import { supabase } from '../lib/supabase';

export type TournamentPlayAs = 'individual' | 'team';
export type TournamentRoundStructure = 'single' | 'multi';
export type TournamentStandingsBasis = 'nett' | 'gross' | 'both';
export type TournamentTieBreakRule = 'countback' | 'shared_place';
/** Mirrors tournaments.standings_mode — only 'aggregate' is wired; 'best_n' is MR1's SOON option. */
export type TournamentStandingsMode = 'aggregate' | 'best_n';
export type { TournamentRoundStatus };
/**
 * Mirrors tournaments.scoring_format (widened to include 'stableford' by
 * 20260827120000_tournament_stableford_format.sql). Now the SAME set of
 * values as TournamentDraftContext's TournamentFormat, so draft.format can
 * be passed straight through at the createTournament call site with no
 * narrowing.
 */
export type TournamentScoringFormat = 'stroke_play' | 'system_36' | 'stableford';

export { generateMatchCodePreview as generateTournamentCodePreview };

export type CreateTournamentPlayer = {
  id: string;
  isHost: boolean;
  status: 'joined' | 'invited';
  handicapIndex: number | null;
  teeColor: TeeColor;
  playingHandicap: number;
  handicapOverride: boolean;
};

/** One MR2 schedule row. Round 1's planned course is the course actually created for it; later rounds' are optional until MR11 confirms them on the day. */
export type TournamentRoundPlan = {
  /** Local calendar date, YYYY-MM-DD (tournament_rounds.round_date). */
  date: string;
  plannedCourseId: string | null;
  plannedComboId: string | null;
  defaultTee: TeeColor | null;
};

export type CreateTournamentParams = {
  hostId: string;
  /** Client-side preview code (see generateMatchCodePreview) so the UI can show/share it before the row exists — same pattern as createMatch's matchCode. */
  tournamentCode: string;
  name: string;
  playAs: TournamentPlayAs;
  roundStructure: TournamentRoundStructure;
  scoringFormat: TournamentScoringFormat;
  standingsBasis: TournamentStandingsBasis;
  handicapAllowancePct: number;
  tieBreakRule: TournamentTieBreakRule;
  courseId: string;
  comboId: string;
  /** Shotgun start — mirrors matches.start_hole. */
  startHole: number;
  players: CreateTournamentPlayer[];
  sideGames: SkinsConfig[];
  /** MR2's schedule, Round 1 first — its length is the tournament's rounds_count. Omitted = a single round today on `courseId`/`comboId` (the single-round wizard). */
  rounds?: TournamentRoundPlan[];
  standingsMode?: TournamentStandingsMode;
};

/**
 * Creates the tournament + its Round 1 match + one
 * match_players row per player currently in `params.players`. Called from
 * two places: TournamentPlayersScreen the moment the host's first invite
 * goes out (players = [host, thatFriend]), or TournamentPreRoundScreen's
 * "Create tournament" for a host who never invited anyone (players =
 * [host]). Two retry reasons, same shape as createMatch: a tournament_code
 * collision (rare, gets a fresh code) or a transient network error (same
 * code, retried after a backoff) — anything else rethrows immediately. The
 * match + match_players insert only runs once the tournament row is
 * actually committed, and is retried on its own (transient-only, via
 * withRetry) rather than looping back into the code dance — a fresh
 * tournament_code retry after that point would leave an orphaned tournament
 * row behind.
 */
export async function createTournament(params: CreateTournamentParams): Promise<{ tournamentId: string; matchId: string; tournamentCode: string }> {
  let code = params.tournamentCode;
  const maxAttempts = 5;
  const rounds: TournamentRoundPlan[] = params.rounds ?? [
    { date: localDateString(), plannedCourseId: params.courseId, plannedComboId: params.comboId, defaultTee: null },
  ];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { data, error } = await supabase
      .from('tournaments')
      .insert({
        host_id: params.hostId,
        name: params.name,
        tournament_code: code,
        play_as: params.playAs,
        round_structure: params.roundStructure,
        scoring_format: params.scoringFormat,
        standings_basis: params.standingsBasis,
        handicap_allowance_pct: params.handicapAllowancePct,
        tie_break_rule: params.tieBreakRule,
        rounds_count: rounds.length,
        standings_mode: params.standingsMode ?? 'aggregate',
      })
      .select('id')
      .single();

    if (!error) {
      const tournamentId = (data as { id: string }).id;
      // Pass the CODE THAT ACTUALLY GOT INSERTED, not params.tournamentCode —
      // a collision retry above reassigns the local `code` var to a fresh
      // value, but params (the caller's original argument) never sees that
      // update, so using params.tournamentCode here could mint a match_code
      // that doesn't match the tournament players were actually invited to.
      const matchId = await createTournamentMatch(tournamentId, code, params);
      await createTournamentRounds(tournamentId, matchId, rounds);
      return { tournamentId, matchId, tournamentCode: code };
    }

    const isLastAttempt = attempt === maxAttempts - 1;
    if (error.code === '23505') {
      if (isLastAttempt) throw error;
      code = generateMatchCodePreview();
      continue;
    }
    if (isTransientError(error) && !isLastAttempt) {
      await sleep(400 * 2 ** attempt + Math.random() * 400);
      continue;
    }
    throw error;
  }

  throw new Error('Could not create tournament — please try again.');
}

async function createTournamentMatch(tournamentId: string, tournamentCode: string, params: CreateTournamentParams): Promise<string> {
  return withRetry(async () => {
    const gameSettings: SideGameSettings = { sideGames: params.sideGames };
    // Skins participation lives on match_players.skins_opt_in, not in this
    // jsonb blob (see the module comment) — seed it from whatever the S5
    // config's participantIds were at creation time. No skins game yet?
    // Every row just keeps the column's true default, which is inert until
    // one exists.
    const skinsParticipantIds = params.sideGames.find((g) => g.type === 'skins')?.participantIds ?? null;

    const { data, error } = await supabase
      .from('matches')
      .insert({
        host_id: params.hostId,
        course_id: params.courseId,
        combo_id: params.comboId,
        // Always 18 for this flow — S2 only ever resolves an 18-hole combo.
        // strokes_basis is a Kaki Match Play concept (per-pair restrike at the
        // turn) with no meaning for stroke play/Skins; set to a value that
        // satisfies the shared check constraint and is otherwise unused here.
        holes_to_play: 18,
        strokes_basis: 18,
        start_hole: params.startHole,
        match_name: params.name,
        // Mirrors tournaments.scoring_format — game_mode is the free-text
        // column useLiveRound-adjacent code already keys off, so a
        // System 36 tournament's match carries 'system_36' straight
        // through rather than the two columns disagreeing.
        game_mode: params.scoringFormat,
        golfer_count: params.players.length,
        tournament_id: tournamentId,
        game_settings: gameSettings,
        // Mirrors tournaments.tournament_code — findMatchByCode/joinMatchByCode
        // (JoinGameScreen) only ever look up matches.match_code, so without this
        // the match would get column's own random default (generate_match_code()),
        // completely unrelated to the code actually shown/shared as the
        // tournament's invite code, and "Join a game" would never find it.
        match_code: tournamentCode,
      })
      .select('id')
      .single();
    if (error) throw error;
    const matchId = (data as { id: string }).id;

    const { error: playersError } = await supabase.from('match_players').upsert(
      params.players.map((p) => ({
        match_id: matchId,
        player_id: p.id,
        is_host: p.isHost,
        handicap_at_time: p.handicapIndex,
        status: p.status,
        tee_color: p.teeColor,
        playing_handicap: p.playingHandicap,
        handicap_override: p.handicapOverride,
        ...(skinsParticipantIds ? { skins_opt_in: skinsParticipantIds.includes(p.id) } : {}),
      })),
      { onConflict: 'match_id,player_id', ignoreDuplicates: true },
    );
    if (playersError) throw playersError;

    return matchId;
  });
}

/** Writes MR2's schedule — Round 1 linked to the match just created, later rounds left match-less until MR11 sets them up. Its own withRetry (transient-only) for the same reason createTournamentMatch has one; upsert-ignore keeps a retry after a lost response idempotent. */
async function createTournamentRounds(tournamentId: string, round1MatchId: string, rounds: TournamentRoundPlan[]): Promise<void> {
  return withRetry(async () => {
    const { error } = await supabase.from('tournament_rounds').upsert(
      rounds.map((r, i) => ({
        tournament_id: tournamentId,
        round_index: i + 1,
        round_date: r.date,
        planned_course_id: r.plannedCourseId,
        planned_combo_id: r.plannedComboId,
        default_tee: r.defaultTee,
        match_id: i === 0 ? round1MatchId : null,
      })),
      { onConflict: 'tournament_id,round_index', ignoreDuplicates: true },
    );
    if (error) throw error;
  });
}

/**
 * matches.golfer_count is set once at createTournamentMatch time, from
 * whatever the roster size happened to be when the FIRST invite went out
 * (host + that one friend = 2). Every invite after that is a live insert
 * (inviteTournamentPlayer below) that never touched golfer_count — so a
 * host who invites a 3rd, 4th friend keeps growing match_players while the
 * capacity column stays stuck at 2. joinMatchByCode/findMatchByCode's "is
 * this match full" check reads golfer_count as the seat cap, so once the
 * stale cap is reached, a genuinely-invited player (or anyone joining by
 * code) gets a spurious "This match is full." even though the host clearly
 * meant to seat more people. Confirmed live: a 2-cap tournament ended up
 * with 3 match_players rows and the 3rd join threw exactly that error.
 * Re-synced to the live match_players count after every invite/remove so
 * the cap always matches the actual roster, not a stale creation-time snapshot.
 */
async function syncTournamentGolferCount(matchId: string): Promise<void> {
  const { count, error: countError } = await supabase
    .from('match_players')
    .select('*', { count: 'exact', head: true })
    .eq('match_id', matchId);
  if (countError) throw countError;
  const { error } = await supabase
    .from('matches')
    .update({ golfer_count: count ?? 0 })
    .eq('id', matchId);
  if (error) throw error;
}

/** Invites one more player to an already-created tournament — TournamentPlayersScreen's 2nd+ Add, once the first invite already created the shell. A real live insert, not local draft state, so the invitee sees it immediately. */
export async function inviteTournamentPlayer(matchId: string, player: CreateTournamentPlayer): Promise<void> {
  return withRetry(async () => {
    const { error } = await supabase.from('match_players').insert({
      match_id: matchId,
      player_id: player.id,
      is_host: player.isHost,
      handicap_at_time: player.handicapIndex,
      status: player.status,
      tee_color: player.teeColor,
      playing_handicap: player.playingHandicap,
      handicap_override: player.handicapOverride,
      // Left at the column default (true) — the host can opt them out from
      // S5's "who's in" list or the lobby's Skins sheet afterward.
    });
    if (error) throw error;
    await syncTournamentGolferCount(matchId);
  });
}

export type TournamentPlayerSeatPatch = { teeColor?: TeeColor; playingHandicap?: number; handicapOverride?: boolean };

/** Edits one player's tee/handicap on an already-created tournament. The host editing anyone (TournamentPlayersScreen once the shell exists, or S6c) rides the host-can-update-any-seat policy; a player editing their own seat rides the pre-existing self-row policy. */
export async function updateTournamentPlayerSeat(matchId: string, playerId: string, patch: TournamentPlayerSeatPatch): Promise<void> {
  return withRetry(async () => {
    const dbPatch: Record<string, unknown> = {};
    if (patch.teeColor !== undefined) dbPatch.tee_color = patch.teeColor;
    if (patch.playingHandicap !== undefined) dbPatch.playing_handicap = patch.playingHandicap;
    if (patch.handicapOverride !== undefined) dbPatch.handicap_override = patch.handicapOverride;
    if (Object.keys(dbPatch).length === 0) return;
    const { error } = await supabase.from('match_players').update(dbPatch).eq('match_id', matchId).eq('player_id', playerId);
    if (error) throw error;
  });
}

/** Records the moment a player tapped "Save & review" on hole 18 (TournamentScorecardScreen's terminal CTA) — the one deliberate "I'm done" signal in this flow, and what the Finish screen's "Confirm scores" list actually keys off (not raw hole-completeness, which stays true even while a player is still tinkering with earlier holes). Idempotent — re-tapping (e.g. navigating back to hole 18 and forward again) just re-sets the same-shaped timestamp. Rides the same self-or-host write boundary as editing scores (match_players' existing self/host update policies), so the host confirming a card on someone else's behalf while entering it for them works the same way. */
export async function confirmTournamentCard(matchId: string, playerId: string): Promise<void> {
  return withRetry(async () => {
    const { error } = await supabase.from('match_players').update({ card_confirmed_at: new Date().toISOString() }).eq('match_id', matchId).eq('player_id', playerId);
    if (error) throw error;
  });
}

/** Replaces matches.game_settings.sideGames wholesale — used once the tournament shell already exists and the host edits/removes a side game from S5. Skins' participantIds rides along for SkinsConfig shape-compatibility, but match_players.skins_opt_in (see setSkinsParticipant) is what fetchTournamentLobby actually reads back for who's in. */
export async function updateTournamentSideGames(matchId: string, sideGames: SkinsConfig[]): Promise<void> {
  return withRetry(async () => {
    const gameSettings: SideGameSettings = { sideGames };
    const { error } = await supabase.from('matches').update({ game_settings: gameSettings }).eq('id', matchId);
    if (error) throw error;
  });
}

/** Flips one player's Skins participation — host-only in the UI (S5's "who's in" list, S6b's pill row, S6c's sheet), riding the same host-update-any-seat policy as tee/handicap edits. */
export async function setSkinsParticipant(matchId: string, playerId: string, optedIn: boolean): Promise<void> {
  return withRetry(async () => {
    const { error } = await supabase.from('match_players').update({ skins_opt_in: optedIn }).eq('match_id', matchId).eq('player_id', playerId);
    if (error) throw error;
  });
}

/**
 * Flips a tournament round to finished AND records every eligible player's
 * handicap differential in the same server-side transaction, via the
 * finish_tournament_round() RPC (20260827130000_atomic_finish_tournament_round.sql)
 * — the tournament-flow sibling of Kaki Match Play's finish_match. Skins'
 * pot still stays display-only (per product decision — see
 * skins.ts's computeSkinsStandings' netDollars, rendered on S10 but never
 * written to a ledger); this only closes the handicap gap.
 *
 * Previously a plain matches.status update, which meant a player's
 * differential only ever got written by THEIR OWN client, self-scoped, the
 * next time they personally opened a screen for that round
 * (recalculateAndSaveHandicap) — silently never, if they never did. Now the
 * finishing host's client computes every seated player's differential
 * client-side (their scores/course/rating data are all readable by any
 * match participant) and the RPC writes the whole roster's rows — and
 * recomputes each affected player's Handicap Index — atomically. The
 * self-scoped recalc on each of the 5 tournament screens (useTournamentRound)
 * stays in place too, as a harmless idempotent backstop, not the primary path.
 *
 * Host-only via the RPC's own auth.uid() check (security definer, so RLS on
 * matches/handicap_differentials/profiles doesn't gate this — see the
 * migration's comment). Idempotent — retrying just re-sets the same
 * status/timestamp and no-ops the differential upserts on conflict.
 */
export async function finishTournamentRound(matchId: string): Promise<void> {
  return withRetry(async () => {
    const { data: seatedRows, error: seatedError } = await supabase
      .from('match_players')
      .select('player_id')
      .eq('match_id', matchId)
      .eq('status', 'joined');
    if (seatedError) throw seatedError;
    const playerIds = (seatedRows as { player_id: string }[]).map((r) => r.player_id);

    // requireFinished:false — this runs WHILE finishing the round, before
    // matches.status has flipped in the DB, so the usual "only recalc an
    // already-finished match" gate would wrongly reject every player here.
    const differentials = (
      await Promise.all(
        playerIds.map(async (playerId) => {
          const differential = await computeDifferentialForPlayer(playerId, matchId, { requireFinished: false });
          return differential === null ? null : { player_id: playerId, differential };
        }),
      )
    ).filter((d): d is { player_id: string; differential: number } => d !== null);

    const { error } = await supabase.rpc('finish_tournament_round', { p_match_id: matchId, p_differentials: differentials });
    if (error) throw error;
  });
}

export type TournamentLobbyPlayer = {
  id: string;
  name: string;
  handicapIndex: number | null;
  isHost: boolean;
  status: 'joined' | 'invited';
  teeColor: TeeColor;
  playingHandicap: number;
  handicapOverride: boolean;
  /** Set the moment this player tapped "Save & review" on hole 18 (see confirmTournamentCard) — the Finish screen's "Confirm scores" list keys off this, not raw hole-completeness, since a card stays editable pre-finish regardless of whether every hole happens to have a value. Null = not yet confirmed. */
  cardConfirmedAt: string | null;
};

export type TournamentLobby = {
  tournamentId: string;
  matchId: string;
  hostId: string;
  name: string;
  tournamentCode: string;
  scoringFormat: TournamentScoringFormat;
  standingsBasis: TournamentStandingsBasis;
  handicapAllowancePct: number;
  tieBreakRule: TournamentTieBreakRule;
  roundsCount: number;
  /** Which round of the tournament this match is (1 for a single-round tournament). */
  roundIndex: number;
  standingsMode: TournamentStandingsMode;
  matchStatus: MatchStatus;
  thru: number;
  /** Any score entered for this round yet — MR6a/MR6b lock tee and Play HC from the first score (the DB enforces the same, see 20261029130000_lock_seat_after_first_score.sql). */
  hasScores: boolean;
  courseId: string;
  comboId: string;
  /** Shotgun start — mirrors matches.start_hole. Needed to build the round's actual tee-off order (buildPlayOrder) for live scoring. */
  startHole: number;
  players: TournamentLobbyPlayer[];
  sideGames: SkinsConfig[];
};

type TournamentRow = {
  id: string;
  host_id: string;
  name: string;
  tournament_code: string;
  scoring_format: TournamentScoringFormat;
  standings_basis: TournamentStandingsBasis;
  handicap_allowance_pct: number;
  tie_break_rule: TournamentTieBreakRule;
  rounds_count: number;
  standings_mode: TournamentStandingsMode;
};

type MatchRow = {
  id: string;
  status: MatchStatus;
  thru: number;
  course_id: string;
  combo_id: string;
  start_hole: number;
  game_settings: SideGameSettings | null;
};

type PlayerRow = {
  player_id: string;
  is_host: boolean;
  handicap_at_time: number | null;
  status: 'joined' | 'invited';
  tee_color: TeeColor | null;
  playing_handicap: number | null;
  handicap_override: boolean;
  skins_opt_in: boolean;
  card_confirmed_at: string | null;
  profiles: { display_name: string };
};

/** Everyone's current state for one round's pre-round/in-round lobby (S6b's post-creation view and S6c) — a plain fetch-on-mount, not a realtime subscription (that lands with live scoring in a later phase). `matchId` picks the round: a multi-round tournament has one match per set-up round, so filtering on tournament_id alone no longer identifies a single row. */
export async function fetchTournamentLobby(tournamentId: string, matchId: string): Promise<TournamentLobby> {
  return withRetry(async () => {
    const { data: tData, error: tError } = await supabase
      .from('tournaments')
      .select('id, host_id, name, tournament_code, scoring_format, standings_basis, handicap_allowance_pct, tie_break_rule, rounds_count, standings_mode')
      .eq('id', tournamentId)
      .single();
    if (tError) throw tError;
    const tournament = tData as TournamentRow;

    const { data: mData, error: mError } = await supabase
      .from('matches')
      .select('id, status, thru, course_id, combo_id, start_hole, game_settings')
      .eq('id', matchId)
      .eq('tournament_id', tournamentId)
      .single();
    if (mError) throw mError;
    const match = mData as MatchRow;

    const { data: playerRows, error: pError } = await supabase
      .from('match_players')
      .select('player_id, is_host, handicap_at_time, status, tee_color, playing_handicap, handicap_override, skins_opt_in, card_confirmed_at, profiles ( display_name )')
      .eq('match_id', match.id)
      // Seats are inserted together and share joined_at — tie-break so the order is stable (see fetchMatchLobby).
      .order('joined_at')
      .order('is_host', { ascending: false })
      .order('player_id');
    if (pError) throw pError;
    const rows = playerRows as unknown as PlayerRow[];

    const { count: scoreCount, error: sError } = await supabase.from('scores').select('id', { count: 'exact', head: true }).eq('match_id', match.id);
    if (sError) throw sError;

    const { data: rData, error: rError } = await supabase.from('tournament_rounds').select('round_index').eq('match_id', match.id).maybeSingle();
    if (rError) throw rError;

    const players: TournamentLobbyPlayer[] = rows.map((row) => ({
      id: row.player_id,
      name: row.profiles.display_name,
      handicapIndex: row.handicap_at_time,
      isHost: row.is_host,
      status: row.status,
      teeColor: row.tee_color ?? 'white',
      playingHandicap: row.playing_handicap ?? 0,
      handicapOverride: row.handicap_override,
      cardConfirmedAt: row.card_confirmed_at,
    }));

    // participantIds is authoritative from match_players.skins_opt_in, not
    // whatever's stored in game_settings (which may be a stale snapshot from
    // creation time or an earlier edit) — see the module comment.
    const storedSideGames = match.game_settings?.sideGames ?? [];
    const sideGames: SkinsConfig[] = storedSideGames.map((g) =>
      g.type === 'skins' ? { ...g, participantIds: rows.filter((r) => r.skins_opt_in).map((r) => r.player_id) } : g,
    );

    return {
      tournamentId: tournament.id,
      matchId: match.id,
      hostId: tournament.host_id,
      name: tournament.name,
      tournamentCode: tournament.tournament_code,
      scoringFormat: tournament.scoring_format,
      standingsBasis: tournament.standings_basis,
      handicapAllowancePct: tournament.handicap_allowance_pct,
      tieBreakRule: tournament.tie_break_rule,
      roundsCount: tournament.rounds_count,
      roundIndex: (rData as { round_index: number } | null)?.round_index ?? 1,
      standingsMode: tournament.standings_mode,
      matchStatus: match.status,
      thru: match.thru,
      hasScores: (scoreCount ?? 0) > 0,
      courseId: match.course_id,
      comboId: match.combo_id,
      startHole: match.start_hole,
      players,
      sideGames,
    };
  });
}

export type TournamentRound = {
  index: number;
  /** YYYY-MM-DD, local calendar day. */
  date: string;
  status: TournamentRoundStatus;
  plannedCourseId: string | null;
  plannedComboId: string | null;
  defaultTee: TeeColor | null;
  /** Null until the round is set up (Round 1 at creation, later rounds at MR11). */
  matchId: string | null;
  /** The course actually being played — null while planned. */
  courseId: string | null;
  comboId: string | null;
  /** Shotgun start of the set-up round's match (1 while planned). */
  startHole: number;
  thru: number;
  /** MR11 footer / MR13 "changed on the day" — the set-up course differs from the planned one. */
  changedOnTheDay: boolean;
};

type RoundRow = {
  round_index: number;
  round_date: string;
  planned_course_id: string | null;
  planned_combo_id: string | null;
  default_tee: TeeColor | null;
  match_id: string | null;
  matches: { status: MatchStatus; course_id: string; combo_id: string; thru: number; start_hole: number } | null;
};

/** MR2/MR6's schedule — every round of the tournament, Round 1 first, with its match's live state folded in. */
export async function fetchTournamentRounds(tournamentId: string): Promise<TournamentRound[]> {
  return withRetry(async () => {
    const { data, error } = await supabase
      .from('tournament_rounds')
      .select('round_index, round_date, planned_course_id, planned_combo_id, default_tee, match_id, matches ( status, course_id, combo_id, thru, start_hole )')
      .eq('tournament_id', tournamentId)
      .order('round_index');
    if (error) throw error;

    return (data as unknown as RoundRow[]).map((row) => {
      const match = row.matches;
      return {
        index: row.round_index,
        date: row.round_date,
        status: deriveRoundStatus(match?.status ?? null),
        plannedCourseId: row.planned_course_id,
        plannedComboId: row.planned_combo_id,
        defaultTee: row.default_tee,
        matchId: row.match_id,
        courseId: match?.course_id ?? null,
        comboId: match?.combo_id ?? null,
        startHole: match?.start_hole ?? 1,
        thru: match?.thru ?? 0,
        changedOnTheDay:
          match !== null && row.planned_course_id !== null && (match.course_id !== row.planned_course_id || match.combo_id !== row.planned_combo_id),
      };
    });
  });
}

/** Each player's CURRENT Handicap Index (profiles.handicap) — MR11 seats a later round off the index as it stands that day, not Round 1's snapshot. */
export async function fetchHandicapIndexes(playerIds: string[]): Promise<Record<string, number | null>> {
  if (playerIds.length === 0) return {};
  return withRetry(async () => {
    const { data, error } = await supabase.from('profiles').select('id, handicap').in('id', playerIds);
    if (error) throw error;
    return Object.fromEntries((data as { id: string; handicap: number | null }[]).map((r) => [r.id, r.handicap === null ? null : Number(r.handicap)]));
  });
}

export type SetupRoundPlayer = { playerId: string; handicapIndex: number | null; teeColor: TeeColor; playingHandicap: number };

/**
 * MR11 "Confirm & Next" — creates (or, before its first score, rewrites) a
 * later round's match on the confirmed course, seated with only the players
 * who are playing. One transaction via setup_tournament_round()
 * (20261029140000_setup_tournament_round.sql). Returns the round's match id.
 */
export async function setupTournamentRound(params: {
  tournamentId: string;
  roundIndex: number;
  courseId: string;
  comboId: string;
  startHole: number;
  players: SetupRoundPlayer[];
}): Promise<string> {
  return withRetry(async () => {
    const { data, error } = await supabase.rpc('setup_tournament_round', {
      p_tournament_id: params.tournamentId,
      p_round_index: params.roundIndex,
      p_course_id: params.courseId,
      p_combo_id: params.comboId,
      p_start_hole: params.startHole,
      p_players: params.players.map((p) => ({
        player_id: p.playerId,
        handicap_index: p.handicapIndex,
        tee_color: p.teeColor,
        playing_handicap: p.playingHandicap,
      })),
    });
    if (error) throw error;
    return data as string;
  });
}

/** Host removes a player before the round starts (S4's tap-to-cancel and S6b's swipe-to-remove, for someone already persisted — the common case pre-shell is still just editing local draft state). */
export async function removeTournamentPlayer(matchId: string, playerId: string): Promise<void> {
  return withRetry(async () => {
    const { error } = await supabase.from('match_players').delete().eq('match_id', matchId).eq('player_id', playerId);
    if (error) throw error;
    // Frees the seat back up — see syncTournamentGolferCount's comment above
    // inviteTournamentPlayer for why this can't be left at its creation-time value.
    await syncTournamentGolferCount(matchId);
  });
}
