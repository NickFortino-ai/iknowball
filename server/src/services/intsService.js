import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { fetchAll } from '../utils/fetchAll.js'

/**
 * Score every ints_picks row. Reads idp_int from nfl_player_stats for each
 * (player, season, week) and writes the live count back to the pick.
 * Idempotent — only updates when the value has changed. Called from the NFL
 * stats sync loop alongside the Sacks Contest scorer.
 */
export async function scoreAllIntsPicks() {
  // Paged too: this table accumulates every pick from every league, every
  // week, so it outgrows the cap as well — and an unread pick is simply
  // never scored.
  const picks = await fetchAll(
    supabase
      .from('ints_picks')
      .select('id, sleeper_player_id, season, week, ints')
      .order('id', { ascending: true }),
  )
  if (!picks?.length) return { scored: 0 }

  const playerIds = [...new Set(picks.map((p) => p.sleeper_player_id))]
  const seasons = [...new Set(picks.map((p) => p.season))]

  // fetchAll with an explicit order. A plain select here silently returns
  // only the first 1,000 rows, and this query asks for one row per PICKED
  // player per week — so it grows past the cap partway through the season
  // and then keeps growing. On 2026-12-07 the Interceptions Contest crossed
  // it at 1,094 rows: the 94 that were dropped were the most recent weeks,
  // every pick in them missed the lookup, and the scorer wrote a 0 over a
  // real interception. Alex Anzalone's week-13 pick read 1 on Sunday and 0
  // on Monday night.
  //
  // The zero is the dangerous part. A missing stat row and a genuine zero
  // are indistinguishable downstream (`|| 0`), so truncation does not fail
  // loudly — it quietly unscores whoever fell off the end. Postgres gives
  // no stable order without ORDER BY, so .order('id') is what makes the
  // paging deterministic rather than reshuffling rows between pages.
  const statRows = await fetchAll(
    supabase
      .from('nfl_player_stats')
      .select('player_id, season, week, idp_int')
      .in('player_id', playerIds)
      .in('season', seasons)
      .order('id', { ascending: true }),
  )
  const statMap = {}
  for (const s of statRows || []) {
    statMap[`${s.player_id}|${s.season}|${s.week}`] = Number(s.idp_int) || 0
  }

  let scored = 0
  for (const p of picks) {
    const live = statMap[`${p.sleeper_player_id}|${p.season}|${p.week}`] || 0
    const current = Number(p.ints) || 0
    if (live !== current) {
      const { error } = await supabase
        .from('ints_picks')
        .update({ ints: live, scored_at: new Date().toISOString() })
        .eq('id', p.id)
      if (!error) scored++
    }
  }
  if (scored > 0) logger.info({ scored }, 'Interceptions Contest picks scored')
  return { scored }
}
