// What to call each fantasy playoff game.
//
// Shared by PlayoffBracket (column headers over the bracket) and
// FantasyMatchup's All Matchups list (a banner per game). These were going to
// be two copies of the same tables, which is exactly the mirror that rots —
// the consolation table has already been wrong once and would have had to be
// fixed in both places.
//
// Everything keys on `bracket_position`, matching BRACKET_DEFS on the server,
// never on a round index.

// Column headers above a bracket round. Plural, because a column holds
// several games.
export const ROUND_LABELS = {
  4: { 1: 'Semifinals', 2: 'Championship' },
  6: { 1: 'Wild Card', 2: 'Semifinals', 3: 'Championship' },
  8: { 1: 'Quarterfinals', 2: 'Semifinals', 3: 'Championship' },
}

// Consolation games labelled by what each one DECIDES, keyed on
// bracket_position to match BRACKET_DEFS on the server.
//
// These used to be labelled off the round index, which was wrong twice
// over: it printed "Consolation R2" — an internal index with no meaning to
// a player — and in an 8-team bracket it called BOTH round-3 consolation
// games "3rd Place", because the 5th-place game (bp 11) shares that round
// with the real one (bp 10).
//
// 6-team: bp5 is the two wild-card losers, and nothing advances out of it
// (the server's `winners` map has no entry for 5), so it decides 5th.
// bp7 takes the two semifinal losers and decides 3rd.
export const CONSOLATION_LABELS = {
  4: { 4: '3rd Place' },
  6: { 5: '5th Place', 7: '3rd Place' },
  8: { 7: 'Consolation Semifinal', 8: 'Consolation Semifinal', 10: '3rd Place', 11: '5th Place' },
}

// Opening-round names for a SINGLE game, where the column header would read
// plural. The round before the final is always "Championship Semifinal"
// regardless of size, so it isn't listed here.
const OPENING_ROUND_LABELS = {
  4: {},
  6: { 1: 'Wild Card' },
  8: { 1: 'Quarterfinal' },
}

/** The final round number for a bracket of this size. */
function championshipRound(playoffTeams) {
  const rounds = Object.keys(ROUND_LABELS[playoffTeams] || {}).map(Number)
  return rounds.length ? Math.max(...rounds) : 0
}

/**
 * Name one game, for a banner over a single matchup.
 *
 * Singular where the column header is plural ("Championship Semifinal", not
 * "Semifinals"), and named for what the game DECIDES rather than where it
 * sits — "5th Place" tells a manager why it matters, "Consolation R2" does
 * not. Returns null when there is nothing meaningful to say, so the caller
 * can render no banner at all rather than an empty bar.
 */
export function playoffMatchupLabel({ playoffTeams, round, bracketPosition, isConsolation }) {
  if (!playoffTeams || !round) return null

  if (isConsolation) {
    return CONSOLATION_LABELS[playoffTeams]?.[bracketPosition] || 'Consolation'
  }

  const finalRound = championshipRound(playoffTeams)
  if (!finalRound) return null
  if (round >= finalRound) return 'Championship'
  if (round === finalRound - 1) return 'Championship Semifinal'
  return OPENING_ROUND_LABELS[playoffTeams]?.[round] || null
}
