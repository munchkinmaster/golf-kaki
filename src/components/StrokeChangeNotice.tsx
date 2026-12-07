import { TriangleAlert, X } from 'lucide-react-native';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { StrokeChange } from '../lib/strokeChangeNotices';
import { colors, getFontFamily, radius, spacing } from '../theme/tokens';

type Player = { playerId: string; name: string };

/**
 * Says out loud that a pair's strokes changed mid-round when this phone didn't
 * change them (see lib/strokeChangeNotices.ts) — which pair, from what, to
 * what — so a wrong value gets caught on the hole it happens, not worked out
 * later from the leaderboard moving.
 */
export function StrokeChangeNotice({
  changes,
  roster,
  viewerId,
  canFix,
  onOpenLobby,
  onDismiss,
}: {
  changes: StrokeChange[];
  roster: Player[];
  viewerId: string | null;
  canFix: boolean;
  onOpenLobby: () => void;
  onDismiss: () => void;
}) {
  if (changes.length === 0) return null;

  const nameOf = (id: string) => (id === viewerId ? 'you' : (roster.find((p) => p.playerId === id)?.name ?? 'someone'));
  const lines = changes.map((c) => {
    const [a, b] = c.pairKey.split(':') as [string, string];
    const pair = capitalize(`${nameOf(a)} and ${nameOf(b)}`);
    return `${pair} went from ${describe(c.from, nameOf(a), nameOf(b))} to ${describe(c.to, nameOf(a), nameOf(b))}.`;
  });
  const tail = canFix ? 'Not right? Tap to fix it in the Lobby.' : 'Not right? Ask the host to fix it in the Lobby.';

  return (
    <Pressable style={styles.banner} onPress={onOpenLobby} accessibilityRole="button">
      <TriangleAlert size={15} color={colors.statusWarning} style={styles.icon} />
      <Text style={styles.text}>
        <Text style={styles.lead}>Strokes changed</Text>
        {` — ${lines.join(' ')} ${tail}`}
      </Text>
      <Pressable onPress={onDismiss} hitSlop={14} accessibilityRole="button" accessibilityLabel="Dismiss" style={styles.dismiss}>
        <X size={16} color={colors.textSecondary} />
      </Pressable>
    </Pressable>
  );
}

/** "no strokes" / "you giving 6" / "航超Kaki giving 6" — positive = a gives b. */
function describe(signed: number, aName: string, bName: string): string {
  if (signed === 0) return 'no strokes';
  return `${signed > 0 ? aName : bName} giving ${Math.abs(signed)}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing[2] + 1,
    padding: spacing[3] - 1,
    marginBottom: spacing[3],
    backgroundColor: colors.surfaceRaised,
    borderWidth: 1,
    borderColor: colors.borderDefault,
    borderRadius: radius.md,
  },
  icon: {
    flexShrink: 0,
    marginTop: 1,
  },
  text: {
    flex: 1,
    fontFamily: getFontFamily('body', '400'),
    fontSize: 12,
    color: colors.textSecondary,
    lineHeight: 17,
  },
  lead: {
    fontFamily: getFontFamily('body', '600'),
    color: colors.textPrimary,
  },
  dismiss: {
    flexShrink: 0,
  },
});
