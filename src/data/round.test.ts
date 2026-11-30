import { describe, expect, it } from 'vitest';

import { backNineWritesNeeded } from './round';

const A = 'a-player';
const B = 'b-player';
const KEY = `${A}:${B}`;

function needed(overrides: Partial<Parameters<typeof backNineWritesNeeded>[0]> = {}) {
  return backNineWritesNeeded({
    players: [A, B],
    frontNineComplete: new Set([A, B]),
    canWrite: () => true,
    persisted: {},
    net: { [KEY]: 1 },
    lastWritten: new Map(),
    ...overrides,
  });
}

describe('backNineWritesNeeded', () => {
  it('writes a pair that has no persisted deal yet', () => {
    expect(needed()).toEqual([[A, B]]);
  });

  it('skips a pair whose persisted deal already matches', () => {
    expect(needed({ persisted: { [KEY]: 1 } })).toEqual([]);
  });

  it('waits until both front 9s are complete', () => {
    expect(needed({ frontNineComplete: new Set([A]) })).toEqual([]);
  });

  it('skips pairs this viewer may not write', () => {
    expect(needed({ canWrite: () => false })).toEqual([]);
  });

  // 2026-11-20: two phones disagreeing on the value overwrote each other
  // forever, reloading the round on every write.
  it('does not re-write a value this viewer already wrote when another phone has overwritten it', () => {
    expect(needed({ persisted: { [KEY]: 2 }, lastWritten: new Map([[KEY, 1]]) })).toEqual([]);
  });

  it('still writes a new value after a score correction changes the result', () => {
    expect(needed({ persisted: { [KEY]: 2 }, net: { [KEY]: 0 }, lastWritten: new Map([[KEY, 1]]) })).toEqual([[A, B]]);
  });
});
