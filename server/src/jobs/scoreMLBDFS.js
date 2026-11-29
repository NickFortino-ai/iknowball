import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { generateMLBSalaries, isTwoWayPlayer, pitcherIdSuffix, refreshMLBInjuries } from '../services/mlbDfsService.js'
import { todaySportsDay, tomorrowSportsDay, yesterdaySportsDay, leagueStartSportsDay } from '../utils/sportsDay.js'
import { hasGamesOnDate } from '../utils/hasGamesOnDate.js'

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'

/**
 * True if mlb_dfs_salaries for the date is missing OR ESPN's scoreboard
 * shows more games than we have distinct game start times for. Catches
 * the case where MLB schedules a make-up doubleheader after we already
 * generated salaries for the date.
 */
async function mlbSalariesAreStale(date, season) {
  const { count: existing } = await supabase
    .from('mlb_dfs_salaries')
    .select('id', { count: 'exact', head: true })
    .eq('game_date', date)
    .eq('season', season)
  if (!existing || existing === 0) return true

  let espnEvents = []
  try {
    const dateStr = date.replace(/-/g, '')
    const res = await fetch(`${ESPN_BASE}/baseball/mlb/scoreboard?dates=${dateStr}`)
    if (!res.ok) return false
    const data = await res.json()
    espnEvents = data.events || []
  } catch (_) {
    return false
  }
  if (espnEvents.length === 0) return false

  // Compare kickoff sets — see scoreNBADFS for rationale.
  const { data: rows } = await supabase
    .from('mlb_dfs_salaries')
    .select('game_starts_at')
    .eq('game_date', date)
    .eq('season', season)
  const norm = (s) => s ? new Date(s).getTime() : null
  const ours = new Set((rows || []).map((r) => norm(r.game_starts_at)).filter(Boolean))
  const espn = new Set(espnEvents.map((e) => norm(e.date)).filter(Boolean))
  if (ours.size !== espn.size) return true
  for (const k of espn) if (!ours.has(k)) return true
  return false
}

/**
 * MLB DFS fantasy points formula (batters):
 * Single: 3, Double: 5, Triple: 8, HR: 10
 * RBI: 2, Run: 2, Walk: 2, SB: 5, Strikeout: -0.5
 */
function calculateMLBBatterPoints(stats) {
  const singles = Math.max(0, (stats.hits || 0) - (stats.doubles || 0) - (stats.triples || 0) - (stats.home_runs || 0))
  return singles * 3
    + (stats.doubles || 0) * 5
    + (stats.triples || 0) * 8
    + (stats.home_runs || 0) * 10
    + (stats.rbis || 0) * 2
    + (stats.runs || 0) * 2
    + (stats.walks || 0) * 2
    + (stats.stolen_bases || 0) * 5
    - (stats.strikeouts || 0) * 0.5
}

/**
 * MLB DFS fantasy points formula (pitchers):
 * IP: 3 per inning, K: 2, W: 5, SV: 5, ER: -2, BB: -0.5, H: -0.5
 */
function calculateMLBPitcherPoints(stats) {
  return (stats.innings_pitched || 0) * 3
    + (stats.strikeouts || 0) * 2
    + (stats.wins || 0) * 5
    + (stats.saves || 0) * 5
    - (stats.earned_runs || 0) * 2
    - (stats.walks || 0) * 0.5
    - (stats.hits_allowed || 0) * 0.5
}

function calculateMLBFantasyPoints(stats) {
  if (stats.is_pitcher) return calculateMLBPitcherPoints(stats)
  return calculateMLBBatterPoints(stats)
}

/**
 * Fetch player box score stats from ESPN for MLB games on a given date.
 * Exported so the player-prop live-score enrichment can fall back to a direct
 * ESPN fetch when the mlb_dfs_player_stats table isn't populated for today.
 */
// Helper: timeout-bounded fetch. ESPN's endpoints sometimes hang for
// minutes under load; without a bound, a single slow call can prevent
// the rest of the scrape pass from running and leave the late games of
// the slate unprocessed even though every cron tick reattempts them.
async function timedFetch(url, timeoutMs = 8000) {
  const ctrl = new AbortController()
  const id = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: ctrl.signal })
  } finally {
    clearTimeout(id)
  }
}

export async function fetchCompletedGameStats(date) {
  const dateStr = date.replace(/-/g, '')
  // Skip the ESPN round trip when our own schedule shows no games for
  // this sport. These jobs run on a fixed cadence year-round, so in the
  // offseason every cycle was a wasted request. See hasGamesOnDate.
  if (!(await hasGamesOnDate('baseball_mlb', date))) {
    return { playerStats: [], allFinal: true, hasGames: false, coveredTeams: new Set() }
  }
  let events
  try {
    const res = await timedFetch(`${ESPN_BASE}/baseball/mlb/scoreboard?dates=${dateStr}`)
    if (!res.ok) throw new Error(`ESPN returned ${res.status}`)
    const data = await res.json()
    events = data.events || []
  } catch (err) {
    logger.error({ err, date }, 'Failed to fetch ESPN MLB scoreboard for DFS scoring')
    return { playerStats: [], allFinal: false, hasGames: false, coveredTeams: new Set() }
  }
  logger.info({ date, eventCount: events.length }, 'MLB scrape: scoreboard fetched')

  if (!events.length) return { playerStats: [], allFinal: true, hasGames: false, coveredTeams: new Set() }

  let allFinal = true
  const playerStats = []
  // Team abbreviations whose box score we actually parsed — see the matching
  // comment in scoreNBADFS. A batter with no AB and a pitcher with no IP are
  // both skipped above, so "absent from playerStats" covers bench players as
  // well as unscraped games, and only this set tells them apart.
  const coveredTeams = new Set()

  for (const event of events) {
    // Each game is wrapped so a malformed box score never kills the scrape.
    try {
    const competition = event.competitions?.[0]
    if (!competition) continue

    const statusType = competition.status?.type?.name || event.status?.type?.name
    // Broaden FINAL detection — ESPN uses STATUS_FINAL for typical games
    // but also variants like STATUS_FINAL_PEN, STATUS_FINAL_GAME_1 (DH),
    // STATUS_FINAL_NIGHT, etc. Anything containing 'FINAL' is good.
    const isFinal = !!statusType && statusType.includes('FINAL')
    const isLive = ['STATUS_IN_PROGRESS', 'STATUS_END_PERIOD'].includes(statusType)

    if (!isFinal && !isLive) {
      allFinal = false
      logger.debug({ gameId: event.id, statusType, date }, 'MLB game skipped — not final/live')
      continue
    }
    if (!isFinal) allFinal = false

    // Fetch box score
    const gameId = event.id
    let boxScore
    try {
      const res = await timedFetch(`${ESPN_BASE}/baseball/mlb/summary?event=${gameId}`)
      if (!res.ok) {
        logger.warn({ gameId, status: res.status, date }, 'ESPN MLB summary returned non-OK, skipping game')
        continue
      }
      boxScore = await res.json()
    } catch (err) {
      logger.warn({ err: err.name === 'AbortError' ? 'timeout' : err.message, gameId, date }, 'ESPN MLB summary fetch failed, skipping game')
      continue
    }
    logger.info({ gameId, date }, 'MLB scrape: processing box score')

    // Extract batting + pitching stats from box score.
    //
    // ESPN's `statGroup.name` is actually null in the live response — the
    // groups are only identifiable by their header columns (AB for
    // batting, IP for pitching). Match by header. Track per-team whether
    // we've already processed a batting / pitching group so that the
    // occasional second season-splits group ESPN emits doesn't overwrite
    // the real per-game row via the espnPlayerId dedup downstream.
    for (const team of boxScore.boxscore?.players || []) {
      const teamAbbrev = team.team?.abbreviation
      if (teamAbbrev) coveredTeams.add(String(teamAbbrev).toUpperCase())
      let battingProcessed = false
      let pitchingProcessed = false
      for (const statGroup of team.statistics || []) {
        const headers = statGroup.labels || []

        const looksBatting = statGroup.name === 'batting' || headers.includes('AB')
        const looksPitching = statGroup.name === 'pitching' || headers.includes('IP')
        const isBattingGroup = looksBatting && !battingProcessed
        const isPitchingGroup = looksPitching && !pitchingProcessed
        if (isBattingGroup) battingProcessed = true
        if (isPitchingGroup) pitchingProcessed = true

        if (isBattingGroup) {
          for (const athlete of statGroup.athletes || []) {
            const espnId = athlete.athlete?.id
            const name = athlete.athlete?.displayName
            if (!espnId || !name) continue

            const rawStats = athlete.stats || []
            const statMap = {}
            headers.forEach((h, i) => { statMap[h] = rawStats[i] })

            const ab = parseInt(statMap['AB']) || 0
            if (ab === 0 && !statMap['AB']) continue

            playerStats.push({
              espnPlayerId: espnId,
              playerName: name,
              stats: {
                at_bats: ab,
                hits: parseInt(statMap['H']) || 0,
                runs: parseInt(statMap['R']) || 0,
                home_runs: parseInt(statMap['HR']) || 0,
                rbis: parseInt(statMap['RBI']) || 0,
                stolen_bases: parseInt(statMap['SB']) || 0,
                walks: parseInt(statMap['BB']) || 0,
                strikeouts: parseInt(statMap['K'] || statMap['SO']) || 0,
                doubles: parseInt(statMap['2B']) || 0,
                triples: parseInt(statMap['3B']) || 0,
                total_bases: parseInt(statMap['TB']) || 0,
                is_pitcher: false,
              },
            })
          }
        }

        if (isPitchingGroup) {
          for (const athlete of statGroup.athletes || []) {
            const espnId = athlete.athlete?.id
            const name = athlete.athlete?.displayName
            if (!espnId || !name) continue

            const rawStats = athlete.stats || []
            const statMap = {}
            headers.forEach((h, i) => { statMap[h] = rawStats[i] })

            const ip = parseFloat(statMap['IP']) || 0
            if (ip === 0) continue

            // Two-way players (Ohtani) appear in BOTH batting and pitching
            // groups when they bat + pitch the same game. Tag the pitcher
            // stats row with the -P suffix so it survives the composite-key
            // dedupe below and matches the salaries table's pitcher entry.
            const statsEspnId = isTwoWayPlayer(name) ? pitcherIdSuffix(espnId) : espnId

            playerStats.push({
              espnPlayerId: statsEspnId,
              playerName: name,
              stats: {
                innings_pitched: ip,
                hits_allowed: parseInt(statMap['H']) || 0,
                earned_runs: parseInt(statMap['ER']) || 0,
                walks: parseInt(statMap['BB']) || 0,
                strikeouts: parseInt(statMap['K'] || statMap['SO']) || 0,
                wins: parseInt(statMap['W']) || 0,
                losses: parseInt(statMap['L']) || 0,
                saves: parseInt(statMap['SV']) || 0,
                is_pitcher: true,
              },
            })
          }
        }
      }
    }
    } catch (err) {
      logger.error({ err, gameId: event?.id, date }, 'MLB box-score processing threw for game, skipping')
      continue
    }
  }

  return { playerStats, allFinal, hasGames: true, coveredTeams }
}

/**
 * Store MLB player stats and calculate fantasy points.
 */
export async function upsertPlayerStats(playerStats, date, season) {
  if (!playerStats.length) return

  // Deduplicate by (espn_player_id, is_pitcher). Two-way players like
  // Ohtani contribute both a batter row and a pitcher row (the pitcher
  // row's espnPlayerId is already -P suffixed at extraction time, so they
  // never collide here — but keying on is_pitcher too is the right
  // invariant in case ESPN ever lists a non-tagged duplicate).
  const deduped = new Map()
  for (const p of playerStats) {
    const key = `${p.espnPlayerId}|${p.stats.is_pitcher ? 'P' : 'B'}`
    deduped.set(key, p)
  }

  const rows = [...deduped.values()].map((p) => {
    const s = p.stats
    return {
      espn_player_id: p.espnPlayerId,
      player_name: p.playerName,
      game_date: date,
      season,
      is_pitcher: s.is_pitcher || false,
      // Batting fields (0 for pitchers)
      at_bats: s.at_bats || 0,
      hits: s.hits || 0,
      runs: s.runs || 0,
      home_runs: s.home_runs || 0,
      rbis: s.rbis || 0,
      stolen_bases: s.stolen_bases || 0,
      walks: s.walks || 0,
      strikeouts: s.strikeouts || 0,
      doubles: s.doubles || 0,
      triples: s.triples || 0,
      total_bases: s.total_bases || 0,
      // Pitching fields (0 for batters)
      innings_pitched: s.innings_pitched || 0,
      hits_allowed: s.hits_allowed || 0,
      earned_runs: s.earned_runs || 0,
      wins: s.wins || 0,
      losses: s.losses || 0,
      saves: s.saves || 0,
      fantasy_points: calculateMLBFantasyPoints(s),
      updated_at: new Date().toISOString(),
    }
  })

  // Doubleheader dedupe: when a team plays two games same date, a player
  // shows up twice with the same (espn_player_id, game_date, season)
  // conflict key. Postgres refuses to update the same target row twice
  // in one upsert, so the whole chunk 400s and we fall back to per-row
  // (which then silently overwrites game 1 with game 2). Merge the two
  // rows into a single summed row so both games' production counts.
  const SUMMABLE = [
    'at_bats','hits','runs','home_runs','rbis','stolen_bases','walks','strikeouts',
    'doubles','triples','total_bases',
    'innings_pitched','hits_allowed','earned_runs','wins','losses','saves',
  ]
  const byKey = new Map()
  let dupeCount = 0
  for (const row of rows) {
    const key = `${row.espn_player_id}|${row.game_date}|${row.season}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, row)
      continue
    }
    dupeCount++
    for (const k of SUMMABLE) existing[k] = (existing[k] || 0) + (row[k] || 0)
    existing.fantasy_points = calculateMLBFantasyPoints(existing)
    existing.updated_at = row.updated_at
  }
  if (dupeCount) logger.info({ dupeCount, date }, 'MLB stat dedupe merged doubleheader rows')
  const dedupedRows = Array.from(byKey.values())

  // Try a chunked upsert first for speed. If it fails (typically a
  // single bad row poisoning the whole chunk via duplicate conflict
  // key or constraint violation), fall back to per-row so the good
  // rows still land AND we learn which row was the offender. Without
  // this fallback a single bad row silently strands the entire late
  // half of a daily slate.
  const CHUNK = 100
  for (let i = 0; i < dedupedRows.length; i += CHUNK) {
    const chunk = dedupedRows.slice(i, i + CHUNK)
    const { error } = await supabase
      .from('mlb_dfs_player_stats')
      .upsert(chunk, { onConflict: 'espn_player_id,game_date,season' })

    if (error) {
      logger.error({ error: error.message || error, offset: i, chunkSize: chunk.length }, 'MLB stat chunk upsert failed — falling back to per-row')
      for (const row of chunk) {
        const { error: rowErr } = await supabase
          .from('mlb_dfs_player_stats')
          .upsert(row, { onConflict: 'espn_player_id,game_date,season' })
        if (rowErr) {
          logger.error({ error: rowErr.message || rowErr, row: { espn_player_id: row.espn_player_id, player_name: row.player_name, is_pitcher: row.is_pitcher } }, 'MLB stat row upsert failed')
        }
      }
      continue
    }
  }

  logger.info({ count: dedupedRows.length, date }, 'Upserted MLB DFS player stats')
}

/**
 * Score all MLB DFS rosters for the given date.
 */
export async function scoreRosters(date, season, allFinal = false) {
  const { data: stats } = await supabase
    .from('mlb_dfs_player_stats')
    .select('espn_player_id, fantasy_points')
    .eq('game_date', date)
    .eq('season', season)

  if (!stats?.length) return

  const statsMap = {}
  for (const s of stats) {
    statsMap[s.espn_player_id] = Number(s.fantasy_points)
  }

  const { data: rosters } = await supabase
    .from('mlb_dfs_rosters')
    .select('id, league_id, user_id, mlb_dfs_roster_slots(id, espn_player_id)')
    .eq('game_date', date)
    .eq('season', season)

  if (!rosters?.length) return

  for (const roster of rosters) {
    let rosterTotal = 0
    for (const slot of roster.mlb_dfs_roster_slots || []) {
      const pts = statsMap[slot.espn_player_id] || 0
      rosterTotal += pts
      await supabase
        .from('mlb_dfs_roster_slots')
        .update({ points_earned: pts })
        .eq('id', slot.id)
    }

    await supabase
      .from('mlb_dfs_rosters')
      .update({ total_points: rosterTotal })
      .eq('id', roster.id)
  }

  // Aggregate nightly results per league
  const leagueRosters = {}
  for (const r of rosters) {
    if (!leagueRosters[r.league_id]) leagueRosters[r.league_id] = []
    const total = (r.mlb_dfs_roster_slots || []).reduce((sum, s) => sum + (statsMap[s.espn_player_id] || 0), 0)
    leagueRosters[r.league_id].push({ userId: r.user_id, totalPoints: total })
  }

  for (const [leagueId, entries] of Object.entries(leagueRosters)) {
    entries.sort((a, b) => b.totalPoints - a.totalPoints)

    const results = entries.map((e, i) => ({
      league_id: leagueId,
      user_id: e.userId,
      game_date: date,
      season,
      total_points: e.totalPoints,
      night_rank: i + 1,
      is_night_winner: allFinal && i === 0,
    }))

    const { error } = await supabase
      .from('mlb_dfs_nightly_results')
      .upsert(results, { onConflict: 'league_id,user_id,game_date,season' })

    if (error) logger.error({ error, leagueId, date }, 'Failed to upsert MLB DFS nightly results')
  }

  logger.info({ rosters: rosters.length, date }, 'Scored MLB DFS rosters')
}

/**
 * Tighten joins_locked_at for MLB DFS + Strikeouts + HR Derby leagues to
 * the first pitch of their start date. All three pull from MLB games, so
 * the same first-pitch lookup works. The Members→Standings tab flip is
 * gated on this lock being in the past, so without this the contest
 * formats stay on "Members" for ~24h after start (end-of-sports-day PT
 * default from create-league).
 */
async function tightenMLBJoinLocks() {
  const { data: leagues } = await supabase
    .from('leagues')
    .select('id, format, starts_at, joins_locked_at')
    .in('format', ['mlb_dfs', 'strikeouts', 'hr_derby'])
    .in('status', ['open', 'active'])

  if (!leagues?.length) return

  for (const league of leagues) {
    if (!league.starts_at) continue
    const startDate = leagueStartSportsDay(league.starts_at)

    const { data: firstGame } = await supabase
      .from('mlb_dfs_salaries')
      .select('game_starts_at')
      .eq('game_date', startDate)
      .not('game_starts_at', 'is', null)
      .order('game_starts_at', { ascending: true })
      .limit(1)
      .maybeSingle()

    if (!firstGame?.game_starts_at) continue

    const firstPitch = new Date(firstGame.game_starts_at)
    const currentLock = league.joins_locked_at ? new Date(league.joins_locked_at) : null
    if (!currentLock || currentLock > firstPitch) {
      await supabase
        .from('leagues')
        .update({ joins_locked_at: firstPitch.toISOString() })
        .eq('id', league.id)

      logger.info({ leagueId: league.id, format: league.format, firstPitch: firstPitch.toISOString() }, 'Tightened MLB join lock to first pitch')
    }
  }
}

/**
 * Score Strikeouts Contest picks: pull strikeouts from mlb_dfs_player_stats
 * (pitcher rows only) into strikeouts_picks. Mirrors HR Derby scoring.
 */
async function scoreStrikeoutsPicks(date) {
  const { data: picks } = await supabase
    .from('strikeouts_picks')
    .select('id, espn_player_id')
    .eq('game_date', date)

  if (!picks?.length) return

  const espnIds = [...new Set(picks.map((p) => p.espn_player_id))]
  const { data: stats } = await supabase
    .from('mlb_dfs_player_stats')
    .select('espn_player_id, strikeouts, is_pitcher')
    .eq('game_date', date)
    .in('espn_player_id', espnIds)

  if (!stats?.length) return

  // Pitcher rows only — a hitter can also have a `strikeouts` value (Ks at
  // the plate) but those aren't what this contest tracks.
  const kMap = {}
  for (const s of stats) {
    if (s.is_pitcher) kMap[s.espn_player_id] = s.strikeouts || 0
  }

  for (const pick of picks) {
    const ks = kMap[pick.espn_player_id]
    if (ks === undefined) continue
    await supabase
      .from('strikeouts_picks')
      .update({ strikeouts: ks })
      .eq('id', pick.id)
  }

  logger.info({ date, picks: picks.length }, 'Scored Strikeouts Contest picks')
}

/**
 * Score HR Derby picks: pull home_runs from mlb_dfs_player_stats into hr_derby_picks.
 */
async function scoreHRDerbyPicks(date) {
  // Get all hr_derby_picks for this date. Include current home_runs so we
  // can log any change — makes retroactive drops (stat corrections, ESPN
  // data flips, doubleheader dedupe re-runs) traceable instead of silent.
  const { data: picks } = await supabase
    .from('hr_derby_picks')
    .select('id, user_id, league_id, player_name, espn_player_id, home_runs')
    .eq('game_date', date)

  if (!picks?.length) return

  // Get HR stats for all relevant players on this date
  const espnIds = [...new Set(picks.map((p) => p.espn_player_id))]
  const { data: stats } = await supabase
    .from('mlb_dfs_player_stats')
    .select('espn_player_id, home_runs')
    .eq('game_date', date)
    .in('espn_player_id', espnIds)

  if (!stats?.length) return

  const hrMap = {}
  for (const s of stats) {
    hrMap[s.espn_player_id] = s.home_runs || 0
  }

  // Update each pick with the player's HR count. Log every DECREASE
  // loudly — the field is monotonic in the happy path (bats can only
  // ADD HRs during a game), so any drop points at either a stat
  // correction, ESPN data glitch, or a dedupe re-run issue and deserves
  // to be visible in Render logs for post-mortem.
  let updated = 0
  let decreases = 0
  for (const pick of picks) {
    const hrs = hrMap[pick.espn_player_id]
    if (hrs === undefined) continue
    const prev = pick.home_runs || 0
    if (prev === hrs) continue
    if (hrs < prev) {
      decreases++
      logger.warn({
        date, pickId: pick.id, userId: pick.user_id, leagueId: pick.league_id,
        playerName: pick.player_name, espnPlayerId: pick.espn_player_id,
        prevHRs: prev, newHRs: hrs, delta: hrs - prev,
      }, 'HR Derby pick home_runs DECREASED — investigate')
    }
    await supabase
      .from('hr_derby_picks')
      .update({ home_runs: hrs })
      .eq('id', pick.id)
    updated++
  }

  logger.info({ date, picks: picks.length, updated, decreases }, 'Scored HR Derby picks')
}

/**
 * Main job: generate MLB salaries for today/tomorrow, score games.
 */
export async function scoreMLBDFS() {
  const today = todaySportsDay()
  const season = 2026

  // Refresh today's salaries if missing or if MLB added a game we
  // didn't have when we last generated.
  if (await mlbSalariesAreStale(today, season)) {
    try {
      await generateMLBSalaries(today, season)
    } catch (err) {
      logger.error({ err }, 'Failed to generate MLB DFS salaries')
    }
  }
  // Always refresh injury fields — staleness check only fires on game-time
  // changes, so without this the morning-fetched injury status sticks for
  // the whole day even after ESPN clears it.
  try {
    await refreshMLBInjuries(today, season)
  } catch (err) {
    logger.error({ err }, 'Failed to refresh MLB DFS injuries (today)')
  }

  // Same for tomorrow.
  const tomorrow = tomorrowSportsDay()

  if (await mlbSalariesAreStale(tomorrow, season)) {
    try {
      await generateMLBSalaries(tomorrow, season)
    } catch (err) {
      logger.error({ err }, 'Failed to generate tomorrow MLB DFS salaries')
    }
  }
  try {
    await refreshMLBInjuries(tomorrow, season)
  } catch (err) {
    logger.error({ err }, 'Failed to refresh MLB DFS injuries (tomorrow)')
  }

  // Tighten join locks to first pitch once salaries exist
  await tightenMLBJoinLocks()

  // Score today's games
  const { playerStats, allFinal, hasGames } = await fetchCompletedGameStats(today)

  if (!hasGames) {
    logger.debug({ date: today }, 'No MLB games today for DFS scoring')
    return
  }

  if (playerStats.length > 0) {
    await upsertPlayerStats(playerStats, today, season)
    await scoreRosters(today, season, allFinal)
    await scoreHRDerbyPicks(today)
    await scoreStrikeoutsPicks(today)
    logger.info({ date: today, players: playerStats.length, allFinal }, 'MLB DFS scoring pass complete')
  }

  // Always re-scrape yesterday too. West Coast late games (Ohtani, etc.)
  // often finish after midnight ET and ESPN rolls them off today's
  // scoreboard before we get a full stat line — re-running yesterday
  // catches those late-finishing pitcher Ks. Previously this branch was
  // gated on yesterdayWinners=0, which meant once a winner was awarded
  // the picks could be frozen with a stale K count.
  const yesterdayStr = yesterdaySportsDay()

  try {
    const yester = await fetchCompletedGameStats(yesterdayStr)
    if (yester.playerStats.length > 0) {
      await upsertPlayerStats(yester.playerStats, yesterdayStr, season)
      await scoreRosters(yesterdayStr, season, yester.allFinal)
      await scoreHRDerbyPicks(yesterdayStr)
      await scoreStrikeoutsPicks(yesterdayStr)
      logger.info({ date: yesterdayStr, players: yester.playerStats.length, allFinal: yester.allFinal }, 'Re-scored yesterday MLB DFS games')
    }
  } catch (err) {
    logger.error({ err, date: yesterdayStr }, 'Failed yesterday re-scrape pass')
  }

}
