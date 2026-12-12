import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { settleProps } from '../services/propService.js'
import { fetchESPNScoreboard, findESPNMatchForGame, fetchFootballBoxAndParticipants } from '../services/espnService.js'
import { stripAccents } from '../utils/name.js'

// Map prop market_key → actual value from a parsed ESPN football box line.
// Keep in sync with the NCAAF branch of enrichLockedPicksWithLiveStats in
// propService.js. Only the four markets the Odds API actually publishes for
// college are mapped; an unmapped market is skipped rather than guessed at.
const MARKET_STAT_MAP = {
  player_pass_yds: (s) => s.pass_yd,
  player_rush_yds: (s) => s.rush_yd,
  player_reception_yds: (s) => s.rec_yd,
  player_receptions: (s) => s.rec,
  // Anytime TD. Rushing + receiving + returns/defence, matching how a
  // sportsbook grades it and how the NFL map (propService) already does.
  //
  // pass_td is DELIBERATELY excluded: throwing a touchdown is not scoring
  // one, and including it would pay out every quarterback in the country.
  //
  // return_td covers kick returns, punt returns, pick-sixes and fumble
  // returns. The NFL map's comment warns that leaving returns out "silently
  // under-graded return specialists", so college grades them too rather than
  // repeating that.
  player_anytime_td: (s) => (s.rush_td || 0) + (s.rec_td || 0) + (s.return_td || 0),
}

// Each game costs one scoreboard lookup plus one summary fetch. ESPN
// per-host blocked the server on 2026-08-26 over call volume, so the
// backlog is drained a slice at a time rather than in one burst. At a
// 15-minute cadence this still clears a full Saturday slate well before
// anyone looks on Sunday.
const MAX_GAMES_PER_RUN = 12

function normalizePlayerName(name) {
  // stripAccents FIRST so diacritics collapse to their ASCII base before the
  // [^a-z\s] regex would strip them entirely — the same trap that silently
  // stopped "Ekéler" matching "Ekeler" in the NFL job.
  return stripAccents(name || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Auto-settle NCAAF player props from ESPN box scores.
 *
 * Unlike NFL — which reads Sleeper's nfl_player_stats table — college has no
 * player-stats table of its own, so stats come straight from the ESPN game
 * summary. That means a per-GAME fetch, so props are grouped by game and only
 * a slice of games is processed per run.
 *
 * A prop whose game is final but whose player has no box line is left alone
 * rather than settled at zero: ESPN can publish a summary before the player
 * grids are populated, and a wrong settlement is far worse than a late one.
 */
// ESPN's play-by-play names players as "#8 N.Harbor", so participation is
// keyed on first initial + surname rather than a full name. Collisions are
// possible in principle (two N.Harbors in one game); the fallback when a key
// does not match is a void, which is the safe direction.
function pbpKey(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean)
  if (parts.length < 2) return ''
  const last = parts[parts.length - 1]
  return `${parts[0][0]}.${last}`.toLowerCase().replace(/['\u2019]/g, '')
}

export async function settleNCAAFProps() {
  const { data: sport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_ncaaf')
    .single()
  if (!sport) return

  // Ask ONLY for markets we can actually map. Without this the query was
  // dominated by rows it could never settle: of 1,271 unsettled NCAAF props
  // on final games, 1,014 were player_anytime_td, which has no entry in
  // MARKET_STAT_MAP and so is skipped every single run. They are never
  // picked either — zero prop_picks exist on NCAAF anytime_td — so they are
  // pure ballast that permanently crowds out real work.
  //
  // That is what left Darian Mensah's 268.5 pass-yards line locked while
  // 269.5, 270.5 and 271.5 on the same player and game settled: with a
  // .limit(500) over 1,271 rows the job saw an arbitrary slice, and most of
  // every slice was anytime_td.
  //
  // The explicit .order() matters for the same reason. An unordered limit in
  // PostgREST returns an ARBITRARY subset, so a row can lose the draw
  // forever. Oldest first means the backlog drains in a defined order and
  // nothing can starve.
  const settleableMarkets = Object.keys(MARKET_STAT_MAP)
  const { data: props, error } = await supabase
    .from('player_props')
    .select('id, player_name, market_key, line, game_id, games!inner(id, status, home_team, away_team, starts_at)')
    .eq('sport_id', sport.id)
    .in('status', ['locked', 'published'])
    .in('market_key', settleableMarkets)
    .eq('games.status', 'final')
    .order('id')
    .limit(500)

  if (error) {
    logger.error({ error }, 'Failed to fetch unsettled NCAAF props')
    return
  }
  if (!props?.length) return

  // Group by game so one ESPN fetch serves every prop on that game.
  const byGame = new Map()
  for (const p of props) {
    if (!byGame.has(p.game_id)) byGame.set(p.game_id, { game: p.games, props: [] })
    byGame.get(p.game_id).props.push(p)
  }

  // Newest games first. The query has no ordering of its own, so slicing the
  // first N games meant reprocessing the SAME N every run — games whose props
  // cannot settle (see the unmatched note below) blocked everything behind
  // them permanently. Observed 2026-09-08: settlement parked at 600/150 with
  // 35 games still queued, including one finished hours earlier whose stats
  // were sitting right there in the box score.
  //
  // Recency ordering also matches what people care about: the game someone
  // just watched settles before a slate from last week.
  const slice = [...byGame.values()]
    .sort((a, b) => new Date(b.game.starts_at) - new Date(a.game.starts_at))
    .slice(0, MAX_GAMES_PER_RUN)
  const skippedGames = byGame.size - slice.length

  // Resolve ESPN event ids from ONE scoreboard per date rather than calling
  // findESPNEventId per game. That helper re-downloads the full scoreboard on
  // every call — for NCAAF that is groups=80&limit=500, hundreds of games, and
  // it tries two dates — so a 12-game slice was ~24 heavy fetches and took
  // over two minutes. A Saturday slate shares two or three dates between all
  // its games, so this collapses to two or three fetches.
  const eventIdByGame = new Map()
  const dates = new Set()
  for (const { game } of slice) {
    const d = new Date(game.starts_at)
    // Same two candidates findESPNEventId uses: a late kickoff lands on the
    // next UTC day while ESPN files it under the US calendar date.
    dates.add(d.toISOString().slice(0, 10).replace(/-/g, ''))
    dates.add(new Date(d.getTime() - 86400000).toISOString().slice(0, 10).replace(/-/g, ''))
  }

  const espnEvents = []
  for (const dateStr of dates) {
    try {
      const evs = await fetchESPNScoreboard('americanfootball_ncaaf', dateStr)
      espnEvents.push(...(evs || []))
    } catch (err) {
      logger.warn({ err: err.message, dateStr }, 'NCAAF scoreboard fetch failed')
    }
  }
  for (const { game } of slice) {
    const hit = findESPNMatchForGame(espnEvents.filter((e) => e.espnId), game)
    if (hit) eventIdByGame.set(game.id, hit.espnId)
  }

  const settlements = []
  let gamesDone = 0
  let noBoxScore = 0
  const unmatched = []

  for (const { game, props: gameProps } of slice) {
    let statsByName = {}
    let participants = new Set()
    try {
      const espnEventId = eventIdByGame.get(game.id)
      if (!espnEventId) {
        noBoxScore++
        continue
      }
      const box = await fetchFootballBoxAndParticipants('americanfootball_ncaaf', espnEventId)
      statsByName = box.stats
      participants = box.participants
    } catch (err) {
      logger.warn({ err: err.message, gameId: game.id }, 'NCAAF box score fetch failed')
      continue
    }

    if (!Object.keys(statsByName).length) {
      noBoxScore++
      continue
    }
    gamesDone++

    for (const prop of gameProps) {
      const statFn = MARKET_STAT_MAP[prop.market_key]
      if (!statFn) continue

      let s = statsByName[normalizePlayerName(prop.player_name)]
      if (!s) {
        // Player has no box line. Common and legitimate: a backup listed in
        // the props who never took a snap has no ESPN row at all. Recorded
        // so a systematic name mismatch shows up as a pattern in the logs
        // rather than as props that quietly never settle.
        unmatched.push(prop.player_name)

        // ANYTIME TD only: settle it as a push rather than leaving it.
        //
        // We only reach this loop once the box score came back POPULATED, so
        // an absent player is one who recorded nothing — not a summary ESPN
        // has yet to fill in. Same reasoning, and the same resolution, as
        // settleNFLProps: a push with a null actualValue is the signal
        // settleProps already looks for, returning the risked points and
        // sending the "didn't play — your pick was pushed" notice. It also
        // matches the book convention, which voids an anytime-TD bet on a
        // player who never takes the field rather than grading it a loss.
        //
        // Scoped to this market deliberately. Anytime TD is ~80% of all
        // college props (1,014 of 1,271 unsettled), so leaving no-shows
        // locked would rebuild the backlog that was starving this job in the
        // first place. The yards and receptions markets are low volume and
        // draining fine, so their long-standing "leave it alone" behaviour is
        // left exactly as it was rather than quietly re-graded tonight.
        // Absent from the box score means one of two things that settle in
        // OPPOSITE directions, and a football box score cannot tell them
        // apart: it only lists players who recorded a counting stat, so a
        // receiver who played and caught nothing has no row either.
        //
        //   played, recorded nothing -> 0, which grades UNDER
        //   never dressed            -> void
        //
        // The play-by-play separates them. Nyck Harbor had no row in
        // Tennessee at South Carolina on 2026-10-24 yet was targeted on an
        // incomplete deep pass and drew a holding penalty — he played, so his
        // reception_yds 43.5 and receptions 2.5/3.5 are all unders, and
        // pushing them would have handed back three stakes that were won.
        //
        // This used to push ONLY anytime_td and abandon every other market,
        // which left 165 yards/receptions props locked forever, 8 of them
        // carrying user picks.
        //
        // Absence from the play-by-play is treated as not having played. A
        // player can take the field without ever being named (a blocking TE
        // with no targets), so that direction errs toward a void — the
        // book convention, and the conservative mistake of the two.
        if (participants.has(pbpKey(prop.player_name))) {
          s = {} // played; nothing in this category is a genuine zero
        } else {
          settlements.push({ propId: prop.id, outcome: 'push', actualValue: null })
          continue
        }
      }

      const actualValue = statFn(s) || 0
      let outcome
      if (actualValue > prop.line) outcome = 'over'
      else if (actualValue < prop.line) outcome = 'under'
      else outcome = 'push'

      settlements.push({ propId: prop.id, outcome, actualValue })
    }
  }

  if (!settlements.length) {
    if (noBoxScore || unmatched.length) {
      logger.info({ noBoxScore, unmatched: unmatched.slice(0, 10) }, 'NCAAF prop settlement found nothing to settle')
    }
    return
  }

  const results = await settleProps(settlements)
  const totalScored = results.reduce((sum, r) => sum + (r.scored || 0), 0)
  logger.info({
    settled: settlements.length,
    picksScored: totalScored,
    gamesProcessed: gamesDone,
    gamesDeferred: skippedGames,
    noBoxScore,
    unmatchedPlayers: unmatched.length,
    unmatchedSample: unmatched.slice(0, 10),
  }, 'Auto-settled NCAAF player props')
}
