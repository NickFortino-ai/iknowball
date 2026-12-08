import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { fetchAll } from '../utils/fetchAll.js'

/**
 * Score every tackles_picks row using TOTAL tackles:
 *   total = idp_tkl_solo + (0.5 * idp_tkl_ast)
 * This matches the industry-standard "tackles" stat that ESPN/NFL/PFF
 * publish — solo tackles plus half-credit for assisted. Half-tackles
 * fit because tackles_picks.tackles is NUMERIC.
 *
 * Idempotent — only updates when the value has changed. Called from
 * the NFL stats sync loop alongside the other single-stat scorers.
 */
export async function scoreAllTacklesPicks() {
  // Paged too: this table accumulates every pick from every league, every
  // week, so it outgrows the cap as well — and an unread pick is simply
  // never scored.
  const picks = await fetchAll(
    supabase
      .from('tackles_picks')
      .select('id, sleeper_player_id, season, week, tackles')
      .order('id', { ascending: true }),
  )
  if (!picks?.length) return { scored: 0 }

  const playerIds = [...new Set(picks.map((p) => p.sleeper_player_id))]
  const seasons = [...new Set(picks.map((p) => p.season))]

  // fetchAll with an explicit order: one row per picked player per week
  // crosses Supabase's silent 1,000-row cap partway through a season, and a
  // dropped stat row is indistinguishable from a genuine zero — so the
  // scorer writes 0 over real production. That is exactly what hit the
  // Interceptions Contest on 2026-12-07; see intsService for the full note.
  const statRows = await fetchAll(
    supabase
      .from('nfl_player_stats')
      .select('player_id, season, week, idp_tkl_solo, idp_tkl_ast')
      .in('player_id', playerIds)
      .in('season', seasons)
      .order('id', { ascending: true }),
  )
  const statMap = {}
  for (const s of statRows || []) {
    const solo = Number(s.idp_tkl_solo) || 0
    const ast = Number(s.idp_tkl_ast) || 0
    statMap[`${s.player_id}|${s.season}|${s.week}`] = solo + 0.5 * ast
  }

  let scored = 0
  for (const p of picks) {
    const live = statMap[`${p.sleeper_player_id}|${p.season}|${p.week}`] || 0
    const current = Number(p.tackles) || 0
    if (live !== current) {
      const { error } = await supabase
        .from('tackles_picks')
        .update({ tackles: live, scored_at: new Date().toISOString() })
        .eq('id', p.id)
      if (!error) scored++
    }
  }
  if (scored > 0) logger.info({ scored }, 'Tackles Contest picks scored')
  return { scored }
}
