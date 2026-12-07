import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fake game_matchups table: just enough of supabase-js's query builder for
// upsertMatchupBackNine's update-then-insert.
const mocks = vi.hoisted(() => {
  type Row = { match_id: string; player_a_id: string; player_b_id: string; front_nine_strokes: number; back_nine_strokes: number | null };
  const state = { rows: [] as Row[] };
  const matches = (row: Row, filters: Record<string, string>) =>
    Object.entries(filters).every(([col, v]) => (row as Record<string, unknown>)[col] === v);

  const supabase = {
    from: () => ({
      update: (patch: Partial<Row>) => {
        const filters: Record<string, string> = {};
        const builder = {
          eq: (col: string, v: string) => {
            filters[col] = v;
            return builder;
          },
          select: async () => {
            const hit = state.rows.filter((r) => matches(r, filters));
            hit.forEach((r) => Object.assign(r, patch));
            return { data: hit.map(() => ({ id: 'x' })), error: null };
          },
        };
        return builder;
      },
      upsert: async (row: Partial<Row>) => {
        const existing = state.rows.find(
          (r) => r.match_id === row.match_id && r.player_a_id === row.player_a_id && r.player_b_id === row.player_b_id,
        );
        // Like Postgres: a column left out of the insert gets its default.
        if (existing) Object.assign(existing, row);
        else state.rows.push({ front_nine_strokes: 0, back_nine_strokes: null, ...row } as Row);
        return { error: null };
      },
    }),
  };
  return { state, supabase };
});

vi.mock('../lib/supabase', () => ({ supabase: mocks.supabase }));

import { upsertMatchupBackNine } from './scores';

const KAKI = '83ef1334';
const HOST = 'ae17bcbc';

beforeEach(() => {
  mocks.state.rows = [];
});

describe('upsertMatchupBackNine', () => {
  it('creates a missing row with the front-9 deal the round played to, not 0 (2026-12-06, PJ5N)', async () => {
    // No row at kickoff, so the front 9 ran on the ledger's 6 (host gives Kaki).
    await upsertMatchupBackNine('m', KAKI, HOST, -7, -6);
    expect(mocks.state.rows).toEqual([{ match_id: 'm', player_a_id: KAKI, player_b_id: HOST, front_nine_strokes: -6, back_nine_strokes: -7 }]);
  });

  it('leaves an existing row’s front-9 deal alone', async () => {
    mocks.state.rows = [{ match_id: 'm', player_a_id: KAKI, player_b_id: HOST, front_nine_strokes: -6, back_nine_strokes: null }];
    // Even if this phone's front-9 view is stale, only the back 9 is written.
    await upsertMatchupBackNine('m', KAKI, HOST, -7, 0);
    expect(mocks.state.rows).toEqual([{ match_id: 'm', player_a_id: KAKI, player_b_id: HOST, front_nine_strokes: -6, back_nine_strokes: -7 }]);
  });
});
