import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { isRuledOutForGame } from '../utils/injuryComment.js'
import { fetchGameLog, calcWeightedFppg, fetchDefensiveRankings, applyDefensiveAdjustment } from '../utils/dfsAlgorithm.js'
import { writeEspnBlurb } from './playerBlurbService.js'
import { fetchAll } from '../utils/fetchAll.js'

const NBA_SLOTS = ['PG1', 'PG2', 'SG1', 'SG2', 'SF1', 'SF2', 'PF1', 'PF2', 'C']

// Map slot to eligible positions
const SLOT_POSITIONS = {
  PG1: ['PG', 'PG/SG'],
  PG2: ['PG', 'PG/SG'],
  SG1: ['SG', 'PG/SG', 'SG/SF'],
  SG2: ['SG', 'PG/SG', 'SG/SF'],
  SF1: ['SF', 'SG/SF', 'SF/PF'],
  SF2: ['SF', 'SG/SF', 'SF/PF'],
  PF1: ['PF', 'SF/PF', 'PF/C'],
  PF2: ['PF', 'SF/PF', 'PF/C'],
  C: ['C', 'PF/C'],
}

/**
 * Calculate NBA fantasy points from a stat line.
 */
export function calculateNBAFantasyPoints(stats) {
  let pts = 0
  pts += (stats.points || 0) * 1
  pts += (stats.rebounds || 0) * 1.2
  pts += (stats.assists || 0) * 1.5
  pts += (stats.steals || 0) * 3
  pts += (stats.blocks || 0) * 3
  pts += (stats.turnovers || 0) * -1
  pts += (stats.three_pointers_made || 0) * 0.5

  // Double-double bonus
  const statCats = [stats.points || 0, stats.rebounds || 0, stats.assists || 0, stats.steals || 0, stats.blocks || 0]
  const doubleDigitCats = statCats.filter((v) => v >= 10).length
  if (doubleDigitCats >= 3) pts += 3 // triple-double
  else if (doubleDigitCats >= 2) pts += 1.5 // double-double

  return Math.round(pts * 100) / 100
}

/**
 * Get player pool with salaries for a given date.
 */
export async function getNBAPlayerPool(date) {
  const { data, error } = await supabase
    .from('nba_dfs_salaries')
    .select('*')
    .eq('game_date', date)
    .order('salary', { ascending: false })

  if (error) throw error
  if (!data?.length) return []

  // Apply position overrides
  const { data: overrides } = await supabase
    .from('player_position_overrides')
    .select('player_name, position, team')

  if (overrides?.length) {
    const overrideMap = {}
    // Team-scoped rows win over name-only rows so two players sharing a
    // name can be overridden independently. Name-only rows keep applying
    // to every match, which is the historical behaviour.
    for (const o of overrides) {
      const n = o.player_name.toLowerCase()
      if (o.team) overrideMap[`${n}|${o.team.toLowerCase()}`] = o.position
      else overrideMap[n] = o.position
    }
    for (const player of data) {
      const pn = player.player_name.toLowerCase()
      const override = (player.team ? overrideMap[`${pn}|${player.team.toLowerCase()}`] : null)
        ?? overrideMap[pn]
      if (override) player.position = override
    }
  }

  // A player ESPN has ruled out of THIS game while still listing him
  // Day-To-Day is, for every purpose a pool serves, Out. Promoted here rather
  // than written to the row because two jobs write injury_status —
  // refreshNBAInjuries from the roster feed and syncInjuries from team_intel
  // — and they would take turns undoing each other. injury_detail has a
  // single writer, so deriving from it at read time is stable.
  //
  // isRuledOutForGame requires the comment to name THIS game's weekday, so a
  // ruling about last night cannot hide a healthy player from tonight's pool.
  for (const player of data) {
    if (player.injury_status === 'Out') continue
    if (isRuledOutForGame(player.injury_detail, date)) {
      player.ruled_out = true
      player.injury_status = 'Out'
    }
  }

  // Attach live game period/clock from games table
  const { data: sportRow } = await supabase.from('sports').select('id').eq('key', 'basketball_nba').single()
  if (sportRow) {
    const { data: liveGames } = await supabase
      .from('games')
      .select('starts_at, period, clock, status, home_team, away_team')
      .eq('sport_id', sportRow.id)
      .in('status', ['live', 'final'])

    if (liveGames?.length) {
      const gameMap = {}
      for (const g of liveGames) {
        gameMap[g.home_team] = g
        gameMap[g.away_team] = g
      }
      for (const player of data) {
        const game = gameMap[player.team]
        if (game) {
          player.game_period = game.period
          player.game_clock = game.clock
          player.game_status = game.status
        }
      }
    }
  }

  return data
}

/**
 * Get user's NBA DFS roster for a specific date.
 */
export async function getNBADFSRoster(leagueId, userId, date, season) {
  const { data: roster } = await supabase
    .from('nba_dfs_rosters')
    .select('*, nba_dfs_roster_slots(*)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('game_date', date)
    .eq('season', season)
    .maybeSingle()

  return roster
}

/**
 * Save/update an NBA DFS roster.
 */
export async function saveNBADFSRoster(leagueId, userId, date, season, slots, salaryCap) {
  if (!slots || slots.length === 0) {
    const err = new Error('Roster cannot be empty')
    err.status = 400
    throw err
  }

  for (const slot of slots) {
    if (!NBA_SLOTS.includes(slot.roster_slot)) {
      const err = new Error(`Invalid roster slot: ${slot.roster_slot}`)
      err.status = 400
      throw err
    }

    // Validate position eligibility
    const eligible = SLOT_POSITIONS[slot.roster_slot] || []
    const playerPos = slot.position || ''
    const positionParts = playerPos.split('/')
    const isEligible = eligible.some((e) => {
      if (e.includes('/')) return e === playerPos
      return positionParts.includes(e)
    })

    if (!isEligible && playerPos) {
      const err = new Error(`${slot.player_name} (${playerPos}) is not eligible for ${slot.roster_slot}`)
      err.status = 400
      throw err
    }
  }

  // Check for duplicate slots
  const slotNames = slots.map((s) => s.roster_slot)
  if (new Set(slotNames).size !== slotNames.length) {
    const err = new Error('Duplicate roster slots')
    err.status = 400
    throw err
  }

  // Calculate total salary
  const totalSalary = slots.reduce((sum, s) => sum + s.salary, 0)
  if (totalSalary > salaryCap) {
    const err = new Error(`Roster exceeds salary cap ($${totalSalary.toLocaleString()} > $${salaryCap.toLocaleString()})`)
    err.status = 400
    throw err
  }

  // Upsert roster
  const { data: roster, error: rosterError } = await supabase
    .from('nba_dfs_rosters')
    .upsert({
      league_id: leagueId,
      user_id: userId,
      game_date: date,
      season,
      total_salary: totalSalary,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'league_id,user_id,game_date,season' })
    .select()
    .single()

  if (rosterError) throw rosterError

  // Delete existing unlocked slots and re-insert
  await supabase
    .from('nba_dfs_roster_slots')
    .delete()
    .eq('roster_id', roster.id)
    .eq('is_locked', false)

  const slotRows = slots
    .filter((s) => !s.is_locked)
    .map((s) => ({
      roster_id: roster.id,
      player_name: s.player_name,
      espn_player_id: s.espn_player_id || null,
      roster_slot: s.roster_slot,
      salary: s.salary,
    }))

  if (slotRows.length > 0) {
    const { error: slotsError } = await supabase
      .from('nba_dfs_roster_slots')
      .upsert(slotRows, { onConflict: 'roster_id,roster_slot' })

    if (slotsError) throw slotsError
  }

  return getNBADFSRoster(leagueId, userId, date, season)
}

/**
 * Get NBA DFS standings for a league.
 */
export async function getNBADFSStandings(leagueId) {
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('champion_metric, season')
    .eq('league_id', leagueId)
    .single()

  // fetchAll pages past the 1000-row cap — a full-season NBA DFS league
  // with enough members × nights crosses 1000 mid-season and a plain
  // .select() silently drops the oldest rows, undercounting every user.
  const results = await fetchAll(
    supabase
      .from('nba_dfs_nightly_results')
      .select('user_id, game_date, total_points, night_rank, is_night_winner, users(id, username, display_name, avatar_url, avatar_emoji)')
      .eq('league_id', leagueId)
      .order('game_date', { ascending: true })
  )

  const userMap = {}
  for (const r of (results || [])) {
    if (!userMap[r.user_id]) {
      userMap[r.user_id] = { user: r.users, totalPoints: 0, nightlyWins: 0, nights: [] }
    }
    userMap[r.user_id].totalPoints += Number(r.total_points)
    if (r.is_night_winner) userMap[r.user_id].nightlyWins++
    userMap[r.user_id].nights.push({
      date: r.game_date,
      points: r.total_points,
      rank: r.night_rank,
      isWinner: r.is_night_winner,
    })
  }

  const standings = Object.values(userMap)
  if (settings?.champion_metric === 'most_wins') {
    standings.sort((a, b) => b.nightlyWins - a.nightlyWins || b.totalPoints - a.totalPoints)
  } else {
    standings.sort((a, b) => b.totalPoints - a.totalPoints)
  }

  return {
    standings: standings.map((s, i) => ({ ...s, rank: i + 1 })),
    championMetric: settings?.champion_metric || 'total_points',
  }
}

/**
 * Get nightly results for a specific date.
 */
export async function getNBANightlyResults(leagueId, date) {
  const { data, error } = await supabase
    .from('nba_dfs_nightly_results')
    .select('*, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', leagueId)
    .eq('game_date', date)
    .order('night_rank', { ascending: true })

  if (error) throw error
  return data || []
}

/**
 * Admin: set/update NBA DFS salaries for a date.
 */
export async function setNBASalaries(salaries) {
  const { error } = await supabase
    .from('nba_dfs_salaries')
    .upsert(salaries, { onConflict: 'espn_player_id,game_date,season' })

  if (error) throw error
  return { updated: salaries.length }
}

// ESPN publishes injury PROSE in exactly one place per sport: the league-wide
// /{sport}/injuries endpoint. The per-team roster feed we build salaries from
// returns `shortComment` empty on every entry — verified against all five
// flagged Bucks on 2026-11-28 — which is why injury_detail has been null on
// every NBA salary row ever written, and why nothing downstream could tell a
// player ruled out an hour before tip from one who was merely day-to-day.
//
// One call covers all 30 teams. The entries carry no athlete.id, only a
// playercard link with the id in its path, so pull it from there.
async function fetchNbaInjuryComments() {
  const comments = new Map()
  try {
    const res = await fetch('https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries')
    if (!res.ok) return comments
    const data = await res.json()
    for (const team of data.injuries || []) {
      for (const entry of team.injuries || []) {
        const href = (entry.athlete?.links || []).map((l) => l.href).find((h) => /\/id\/\d+\//.test(h || ''))
        const id = href ? (href.match(/\/id\/(\d+)\//) || [])[1] : null
        if (!id) continue
        const comment = entry.shortComment || entry.longComment || null
        if (comment) comments.set(String(id), comment)
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'ESPN league-wide NBA injuries fetch failed; injury comments unavailable this pass')
  }
  return comments
}

// Refresh injury_status / injury_detail on already-generated salary rows
// without recomputing salaries. nbaSalariesAreStale only flags game-time
// changes, so once a date's salaries are written the injury fields never
// refresh from ESPN — a player tagged DTD in the morning stays DTD all
// day even after ESPN clears the injury. Same root cause as the WNBA bug.
export async function refreshNBAInjuries(date, season) {
  const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'
  const dateStr = date.replace(/-/g, '')

  let events
  try {
    const res = await fetch(`${ESPN_BASE}/basketball/nba/scoreboard?dates=${dateStr}`)
    if (!res.ok) return { refreshed: 0, reason: 'scoreboard fetch failed' }
    const data = await res.json()
    events = data.events || []
  } catch {
    return { refreshed: 0, reason: 'scoreboard fetch threw' }
  }
  if (!events.length) return { refreshed: 0, reason: 'no games' }

  const teamIds = new Set()
  for (const event of events) {
    for (const c of event.competitions?.[0]?.competitors || []) {
      if (c.team?.id) teamIds.add(c.team.id)
    }
  }
  if (!teamIds.size) return { refreshed: 0, reason: 'no team ids' }

  // Comments come from the league-wide endpoint, status from the per-team
  // roster. The roster is still the authority on WHO is flagged and who has
  // been cleared — a player absent from the injuries endpoint is healthy, and
  // only the roster loop can transition his row's status back to null.
  const comments = await fetchNbaInjuryComments()

  const injuryByPlayer = new Map()
  for (const teamId of teamIds) {
    try {
      const res = await fetch(`${ESPN_BASE}/basketball/nba/teams/${teamId}/roster`)
      if (!res.ok) continue
      const roster = await res.json()
      for (const athlete of roster.athletes || []) {
        if (!athlete.id) continue
        const injury = athlete.injuries?.[0]
        injuryByPlayer.set(String(athlete.id), {
          injury_status: injury?.status || null,
          // Keep the roster's own comment as the fallback so this never
          // regresses if ESPN starts populating it.
          injury_detail: injury
            ? (comments.get(String(athlete.id)) || injury.shortComment || null)
            : null,
        })
      }
    } catch { continue }
  }
  if (!injuryByPlayer.size) return { refreshed: 0, reason: 'no roster athletes' }

  const { data: existing } = await supabase
    .from('nba_dfs_salaries')
    .select('espn_player_id, injury_status, injury_detail')
    .eq('game_date', date)
    .eq('season', season)
    .in('espn_player_id', [...injuryByPlayer.keys()])

  let refreshed = 0
  const blurbedPlayers = new Set()
  for (const row of existing || []) {
    const next = injuryByPlayer.get(String(row.espn_player_id))
    if (!next) continue
    if (row.injury_status === next.injury_status && row.injury_detail === next.injury_detail) continue
    const { error } = await supabase
      .from('nba_dfs_salaries')
      .update(next)
      .eq('espn_player_id', row.espn_player_id)
      .eq('game_date', date)
      .eq('season', season)
    if (error) continue
    refreshed++

    // Fan ESPN's rich injury prose into player_blurbs (see WNBA equivalent
    // for full rationale). writeEspnBlurb is idempotent on content.
    if (blurbedPlayers.has(row.espn_player_id)) continue
    if (next.injury_detail) {
      await writeEspnBlurb({ playerId: row.espn_player_id, sport: 'nba', content: next.injury_detail })
      blurbedPlayers.add(row.espn_player_id)
    } else if (row.injury_status && !next.injury_status) {
      await writeEspnBlurb({ playerId: row.espn_player_id, sport: 'nba', content: 'Cleared to play.' })
      blurbedPlayers.add(row.espn_player_id)
    }
  }

  // Lingering-blurb reconcile: catches the case where a player's blurb was
  // written one day, the next day's fresh salary row was generated with
  // injury_status=null (player already cleared by then), and so the
  // row-update loop above never sees a transition to fire "Cleared to play."
  // Without this, the old "game-time decision" prose lingers on the player
  // modal for days. Scan currently-published ESPN blurbs for these players;
  // if ESPN now reports no injury and the blurb isn't already a cleared
  // notice, write one (which auto-archives the prior published row).
  const espnIds = [...injuryByPlayer.keys()]
  if (espnIds.length) {
    const { data: liveBlurbs } = await supabase
      .from('player_blurbs')
      .select('player_id, content')
      .eq('sport', 'nba')
      .eq('generated_by', 'espn')
      .eq('status', 'published')
      .in('player_id', espnIds)
    for (const b of liveBlurbs || []) {
      if (blurbedPlayers.has(b.player_id)) continue
      const espn = injuryByPlayer.get(String(b.player_id))
      if (!espn || espn.injury_status) continue // still injured — leave the blurb
      if (b.content === 'Cleared to play.') continue // already cleared
      await writeEspnBlurb({ playerId: b.player_id, sport: 'nba', content: 'Cleared to play.' })
      blurbedPlayers.add(b.player_id)
    }
  }

  if (refreshed > 0 || blurbedPlayers.size > 0) {
    logger.info({ refreshed, blurbed: blurbedPlayers.size, date }, 'NBA DFS injury statuses refreshed')
  }
  return { refreshed, blurbed: blurbedPlayers.size }
}

// Map ESPN generic positions to specific NBA positions
function mapPosition(espnPos) {
  const pos = (espnPos || '').toUpperCase()
  const map = {
    'PG': 'PG',
    'SG': 'SG',
    'SF': 'SF',
    'PF': 'PF',
    'C': 'C',
    'G': 'PG/SG',
    'F': 'SF/PF',
    'G-F': 'SG/SF',
    'F-G': 'SG/SF',
    'F-C': 'PF/C',
    'C-F': 'PF/C',
  }
  return map[pos] || pos || 'SF/PF'
}

/**
 * Fetch season averages for an ESPN player.
 * Returns { ppg, rpg, apg, spg, bpg, tpg, threes } or null.
 */
async function fetchPlayerSeasonAvgs(espnId) {
  try {
    const res = await fetch(`https://site.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/${espnId}/stats`)
    if (!res.ok) return null
    const data = await res.json()
    const avgs = data.categories?.find((c) => c.name === 'averages')
    if (!avgs?.labels || !avgs?.statistics?.length) return null

    const labels = avgs.labels
    const latest = avgs.statistics[avgs.statistics.length - 1]
    const vals = latest.stats || []

    const get = (label) => {
      const idx = labels.indexOf(label)
      return idx >= 0 ? parseFloat(vals[idx]) || 0 : 0
    }

    // 3PT is formatted as "made-attempted", extract made
    const threeStr = String(vals[labels.indexOf('3PT')] || '0')
    const threes = parseFloat(threeStr.split('-')[0]) || 0

    return {
      ppg: get('PTS'),
      rpg: get('REB'),
      apg: get('AST'),
      spg: get('STL'),
      bpg: get('BLK'),
      tpg: get('TO'),
      mpg: get('MIN'),
      threes,
      gp: get('GP'),
    }
  } catch {
    return null
  }
}

/**
 * Calculate NBA fantasy points from a single game stat map (from ESPN gamelog).
 */
function nbaGameFpts(statMap) {
  const pts = parseFloat(statMap['PTS']) || 0
  const reb = parseFloat(statMap['REB']) || 0
  const ast = parseFloat(statMap['AST']) || 0
  const stl = parseFloat(statMap['STL']) || 0
  const blk = parseFloat(statMap['BLK']) || 0
  const to = parseFloat(statMap['TO']) || 0
  const threeStr = String(statMap['3PT'] || '0')
  const threes = parseFloat(threeStr.split('-')[0]) || 0
  const min = parseInt(statMap['MIN']) || 0
  if (min === 0) return null // DNP
  return pts * 1 + reb * 1.2 + ast * 1.5 + stl * 3 + blk * 3 - to * 1 + threes * 0.5
}

/**
 * Calculate salary from fantasy points per game average.
 * $3,500 base + $130/fppg, capped at $11,000.
 */
function fantasyPointsToSalary(fppg) {
  if (!fppg || fppg <= 0) return 3500
  const salary = Math.round((3500 + fppg * 130) / 100) * 100
  return Math.max(3500, Math.min(11000, salary))
}

/**
 * Generate NBA DFS salaries from ESPN rosters for tonight's games.
 * Uses season stats for realistic pricing and includes headshots.
 */
export async function generateNBASalaries(date, season = 2026) {
  logger.info({ date, season }, 'Generating NBA DFS salaries')

  const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'
  const dateStr = date.replace(/-/g, '')

  let events
  try {
    const res = await fetch(`${ESPN_BASE}/basketball/nba/scoreboard?dates=${dateStr}`)
    if (!res.ok) throw new Error(`ESPN returned ${res.status}`)
    const data = await res.json()
    events = data.events || []
  } catch (err) {
    logger.error({ err }, 'Failed to fetch ESPN NBA scoreboard')
    throw err
  }

  if (!events.length) {
    logger.info({ date }, 'No NBA games tonight')
    return { generated: 0 }
  }

  // Fetch defensive rankings (cached 6h)
  const defRankings = await fetchDefensiveRankings('basketball/nba')

  const salaries = []

  for (const event of events) {
    const competition = event.competitions?.[0]
    if (!competition) continue

    const gameStartsAt = event.date || null

    for (const competitor of competition.competitors || []) {
      const teamAbbrev = competitor.team?.abbreviation || ''
      const isHome = competitor.homeAway === 'home'
      const opponent = competition.competitors?.find((c) => c.homeAway !== competitor.homeAway)
      const opponentAbbrev = opponent?.team?.abbreviation || ''

      const teamId = competitor.team?.id
      if (!teamId) continue

      // Fetch roster with season stats
      let roster
      try {
        const rosterRes = await fetch(`${ESPN_BASE}/basketball/nba/teams/${teamId}/roster`)
        if (!rosterRes.ok) continue
        roster = await rosterRes.json()
      } catch {
        continue
      }

      const athletes = roster.athletes || []
      for (const athlete of athletes) {
        const rawPos = athlete.position?.abbreviation || ''
        const position = mapPosition(rawPos)
        const espnId = athlete.id
        const name = athlete.displayName || athlete.fullName
        const headshot = athlete.headshot?.href || null
        const injury = athlete.injuries?.[0]
        const injuryStatus = injury?.status || null
        const injuryDetail = injury?.shortComment || null

        // Fetch season averages + game log for weighted FPPG
        const avgs = await fetchPlayerSeasonAvgs(espnId)
        let seasonFppg = 0
        if (avgs && avgs.gp >= 5) {
          seasonFppg = avgs.ppg * 1 + avgs.rpg * 1.2 + avgs.apg * 1.5
            + avgs.spg * 3 + avgs.bpg * 3 - avgs.tpg * 1
            + avgs.threes * 0.5
        }

        const gameLog = await fetchGameLog(espnId, 'basketball/nba', season)
        // starterSignal: 15 MPG → 0 (full discount), 30 MPG → 1 (no discount).
        // Heavy-minutes players who've been out are likely injury returns,
        // not benchwarmers, so we don't punish their recency gap.
        const mpg = avgs?.mpg || 0
        const starterSignal = Math.min(1, Math.max(0, (mpg - 15) / 15))
        const fppg = calcWeightedFppg(nbaGameFpts, gameLog, seasonFppg, { recentN: 10, midN: 20, starterSignal })

        let salary = fantasyPointsToSalary(fppg)
        salary = applyDefensiveAdjustment(salary, opponentAbbrev, defRankings, 30)

        salaries.push({
          player_name: name,
          team: teamAbbrev,
          position,
          espn_player_id: espnId,
          game_date: date,
          season,
          salary,                    // overwritten below if manually_set
          algorithm_salary: salary,  // always the algo-computed price for reference
          opponent: `${isHome ? 'vs' : '@'} ${opponentAbbrev}`,
          game_starts_at: gameStartsAt,
          headshot_url: headshot,
          injury_status: injuryStatus,
          injury_detail: injuryDetail,
        })
      }
    }
  }

  // Honor manual overrides — preserve admin-edited salaries across regens
  // while still refreshing algorithm_salary underneath. Mirrors the NFL/WNBA
  // pattern. Snapshot manually_set rows BEFORE the delete, then re-apply
  // their salary onto the fresh rows.
  const { data: manualRows } = await supabase
    .from('nba_dfs_salaries')
    .select('espn_player_id, salary')
    .eq('season', season)
    .eq('game_date', date)
    .eq('manually_set', true)

  if (manualRows?.length) {
    const manualMap = new Map(manualRows.map((r) => [r.espn_player_id, r.salary]))
    let preserved = 0
    for (const s of salaries) {
      if (manualMap.has(s.espn_player_id)) {
        s.salary = manualMap.get(s.espn_player_id)
        s.manually_set = true
        preserved++
      }
    }
    logger.info({ preserved, manually_set: manualRows.length, date }, 'Preserved NBA manual salary overrides')
  }

  // Clear stale entries (players whose teams aren't on the current schedule
  // — e.g. canceled/postponed games). Only delete after we have new data
  // assembled, to minimize the empty-table window. Skip if assembly failed.
  if (salaries.length > 0) {
    const { error: delErr } = await supabase
      .from('nba_dfs_salaries')
      .delete()
      .eq('game_date', date)
      .eq('season', season)
    if (delErr) logger.error({ delErr, date, season }, 'Failed to clear stale NBA salaries before regen')
  }

  // Batch upsert
  const CHUNK = 200
  let upserted = 0
  for (let i = 0; i < salaries.length; i += CHUNK) {
    const chunk = salaries.slice(i, i + CHUNK)
    const { error } = await supabase
      .from('nba_dfs_salaries')
      .upsert(chunk, { onConflict: 'espn_player_id,game_date,season' })

    if (error) {
      logger.error({ error, offset: i }, 'Failed to upsert NBA salary chunk')
    } else {
      upserted += chunk.length
    }
  }

  logger.info({ upserted, total: salaries.length, date, games: events.length }, 'NBA DFS salary generation complete')
  return { upserted, total: salaries.length, games: events.length }
}
