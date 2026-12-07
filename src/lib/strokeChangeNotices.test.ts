import { describe, expect, it } from 'vitest';

import { detectStrokeChanges, mergeStrokeChanges } from './strokeChangeNotices';

const PAIR = 'kaki:host';

describe('detectStrokeChanges', () => {
  it('flags a deal that dropped to 0 without this phone changing it (2026-12-06, PJ5N)', () => {
    expect(detectStrokeChanges({ [PAIR]: -6 }, { [PAIR]: 0 }, new Map())).toEqual([{ pairKey: PAIR, from: -6, to: 0 }]);
  });

  it('stays quiet about a change this phone made itself', () => {
    expect(detectStrokeChanges({ [PAIR]: 0 }, { [PAIR]: -6 }, new Map([[PAIR, -6]]))).toEqual([]);
  });

  it('stays quiet when nothing moved, or a pair is seen for the first time', () => {
    expect(detectStrokeChanges({ [PAIR]: -6 }, { [PAIR]: -6 }, new Map())).toEqual([]);
    expect(detectStrokeChanges({}, { [PAIR]: -6 }, new Map())).toEqual([]);
  });
});

describe('mergeStrokeChanges', () => {
  it('keeps the original starting value across repeated changes', () => {
    const once = mergeStrokeChanges([], [{ pairKey: PAIR, from: -6, to: 0 }]);
    expect(mergeStrokeChanges(once, [{ pairKey: PAIR, from: 0, to: 3 }])).toEqual([{ pairKey: PAIR, from: -6, to: 3 }]);
  });

  it('drops a pair that was changed back to where it started', () => {
    const once = mergeStrokeChanges([], [{ pairKey: PAIR, from: -6, to: 0 }]);
    expect(mergeStrokeChanges(once, [{ pairKey: PAIR, from: 0, to: -6 }])).toEqual([]);
  });
});
