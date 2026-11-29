// Reading ESPN's injury prose, because the status field alone cannot answer
// "can this player play tonight?".
//
// Two failures, same root cause, both documented in the session that produced
// this file:
//
//   - Stephen Curry sat the first night of a back-to-back. ESPN kept
//     publishing "Curry (rest) won't play Sunday against the Clippers" on
//     Monday, so every pool filtering on status === 'Out' hid a healthy
//     player from Monday's slate.
//   - Tyler Herro was ruled out an hour before a Saturday tip while the
//     roster feed still said Day-To-Day, so he stayed pickable at $8,700 and
//     the user who took him got no warning and a guaranteed zero.
//
// Status is wrong in both directions. The comment is what carries the fact,
// and crucially it NAMES the game it refers to — which is the only way to
// tell a ruling about tonight from a stale one about last night.
//
// NOTE: the per-team roster endpoint (/teams/{id}/roster) returns these
// comments EMPTY. Only the league-wide /{sport}/injuries endpoint and the
// per-athlete core API carry shortComment/longComment.

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

// Phrases that state a player is not playing. Taken from a survey of all 112
// live NBA injury comments rather than guessed:
//   "Herro (foot) has been ruled out for Saturday's game against the Thunder."
//   "Jakucionis (ankle) is out for Saturday's game against the Thunder."
//   "Kuzma has been ruled out for Saturday's game against the Thunder due to..."
//
// The negative availability forms are listed explicitly rather than matching
// on 'available', because "is expected to be available for Saturday's game"
// says the opposite. LeBron James ("won't be available for Saturday's game
// against the Rockets") was the miss that added them.
const OUT_PHRASES = [
  'ruled out',
  'is out for',
  'has been declared out',
  'will not play',
  "won't play",
  'will not suit up',
  "won't suit up",
  'will not be available',
  "won't be available",
  'is not available',
  "isn't available",
  'unavailable for',
  'will miss',
  'will sit out',
  'has been downgraded to out',
  'listed as out',
  'is doubtful',
]

// A comment written AFTER the game is a recap, not a ruling, and recaps name
// the same weekday. Myles Turner "did not return to Saturday's 119-111 win
// over the Thunder" — he played 15 minutes. A final score, or language about
// leaving a game in progress, means the player was in it.
const RECAP_MARKERS = [
  'did not return',
  'win over',
  'loss to',
  'left the game',
  'exited the game',
  'was injured during',
  'in the first half',
  'in the second half',
  'at halftime',
]
const SCORE_PATTERN = /\b\d{2,3}-\d{2,3}\b/

/** Weekday name for a YYYY-MM-DD sports day, parsed TZ-free. */
export function weekdayForGameDate(gameDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(gameDate || ''))
  if (!m) return null
  // Noon UTC so no timezone can push this onto the neighbouring day. The
  // sports day is already the US calendar day ESPN's prose refers to.
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12))
  return WEEKDAYS[d.getUTCDay()] || null
}

/**
 * True when this injury comment rules the player out of the game on
 * `gameDate` specifically.
 *
 * Deliberately conservative — it requires all three of:
 *   1. a phrase that means he is not playing,
 *   2. the weekday of THIS game, so last night's ruling cannot leak into
 *      tonight's pool (the Curry case), and
 *   3. no sign of a post-game recap, so a player who left a game early is
 *      not read as having been held out of it (the Turner case).
 *
 * A comment with no weekday ("will miss at least four weeks") returns false.
 * Those are long-term absences that ESPN already reports as status Out, which
 * every caller checks separately via isUnavailable().
 */
export function isRuledOutForGame(comment, gameDate) {
  const text = String(comment || '').toLowerCase()
  if (!text) return false

  const weekday = weekdayForGameDate(gameDate)
  if (!weekday || !text.includes(weekday)) return false

  if (SCORE_PATTERN.test(text)) return false
  if (RECAP_MARKERS.some((m) => text.includes(m))) return false

  return OUT_PHRASES.some((p) => text.includes(p))
}
