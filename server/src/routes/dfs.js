import { Router } from 'express'
import { NFL_FULL_TO_ABBR, computeIdpAwareProjection, SCORING_STAT_COLUMNS } from '../services/fantasyService.js'
import { buildStarterSlots, SLOT_LABELS } from '../utils/rosterSlots.js'
import { isUnavailable } from '../utils/injuryStatus.js'
import { supabase } from '../config/supabase.js'
import { requireAuth } from '../middleware/auth.js'
import {
  getPlayerPool,
  getDFSRoster,
  saveDFSRoster,
  submitDFSRoster,
  getDFSStandings,
  getWeeklyResults,
} from '../services/dfsService.js'
import { getFantasySettings } from '../services/fantasyService.js'

// Build the H2H starter slot meta from a league's roster_slots config so
// route handlers don't bake in a fixed wr1/wr2/wr3 assumption — orphan
// slots (e.g. 'wr3' after a commissioner shrunk the league to wr=2) get
// excluded from starters cleanly. Mirrors buildH2HSlotMeta on the client.
function buildH2HSlotMeta(rosterSlots) {
  // Shared definition — utils/rosterSlots. The inline version here also had
  // no IDP slots at all, so an IDP league's defenders were counted as bench
  // in this view; going through the module fixes that as a side effect.
  const starters = buildStarterSlots(rosterSlots)
  const order = starters.map((s) => s.key)
  const labels = {}
  for (const s of starters) labels[s.key] = SLOT_LABELS[s.base]
  return { starterSet: new Set(order), slotOrder: order, slotLabels: labels }
}

const router = Router()

// ESPN's NFL abbreviations are not quite Sleeper's, and nfl_players.team holds
// Sleeper's. WSH is the only one that differs, but it differed silently: a
// lookup of gameScores['WAS'] simply missed, so all 68 Washington players got
// no opponent, no kickoff and no score — and because gameStatuses['WAS'] was
// undefined and fell back to 'pre', a permanent status of 'upcoming'. Their
// points rendered as "--" however long ago they played, and the live
// projection blend treated them as not having started.
//
// players.js carries the same alias for the same reason.
const ESPN_TO_SLEEPER_TEAM = { WSH: 'WAS' }
function normalizeTeamAbbrev(abbr) {
  if (!abbr) return abbr
  return ESPN_TO_SLEEPER_TEAM[abbr] || abbr
}

// Same failure shape as the WSH/WAS alias above, with a cause no alias can
// reach: the player has no team AT ALL.
//
// nfl_players.team goes NULL the moment Sleeper drops a released player, and a
// released player keeps sitting in whatever roster already held him — Kendre
// Miller was still Casey's RB2 in Salary and Peanut Butter after New Orleans
// cut him. `team` then resolved to '', `gameStatuses['']` missed, and the
// lookup fell back to 'pre', so the slot read 'upcoming' permanently: "1 yet
// to play" with every game of the week final, a matchup that never reached
// 'final', and a live team projection still crediting him the unplayed share
// of his week.
//
// A teamless player has no game, so there is nothing to wait for — 'post' is
// the honest answer. It also lands him on the existing `didNotPlay` path
// below (final, no stat line), which zeroes his projection.
function teamGameState(team, gameStatuses) {
  if (!team) return 'post'
  return gameStatuses[team] || 'pre'
}
router.use(requireAuth)

// Get player pool with salaries
router.get('/players', async (req, res) => {
  const { week, season, position } = req.query
  if (!week || !season) return res.status(400).json({ error: 'week and season required' })
  const data = await getPlayerPool(parseInt(week), parseInt(season), position || null)
  res.json(data)
})

// Get my DFS roster for a week
router.get('/roster', async (req, res) => {
  const { league_id, week, season } = req.query
  if (!league_id || !week || !season) return res.status(400).json({ error: 'league_id, week, and season required' })
  const data = await getDFSRoster(league_id, req.user.id, parseInt(week), parseInt(season))
  res.json(data)
})

// Save/update DFS roster
router.post('/roster', async (req, res) => {
  const { league_id, week, season, slots } = req.body
  if (!league_id || !week || !season) return res.status(400).json({ error: 'league_id, week, and season required' })

  const settings = await getFantasySettings(league_id)
  const salaryCap = settings.salary_cap || 60000

  // Per-player kickoff lock, mirroring the NBA + MLB patterns. NFL DFS
  // shipped without an active server-side lock — the vestigial
  // dfs_roster_slots.is_locked column was never written to, so a client
  // could freely swap in players whose games had already kicked off.
  // The games table carries authoritative kickoff timestamps (much
  // more precise than nfl_schedule.game_date, which is date-only).
  try {
    const weekInt = parseInt(week, 10)
    const seasonInt = parseInt(season, 10)
    const incomingSlots = slots || []
    const incomingPlayerIds = incomingSlots.map((s) => s.player_id).filter(Boolean)

    // Existing roster to preserve locked positions and to allow re-save
    // of a locked player at the same slot without false-positive rejection.
    const { getDFSRoster } = await import('../services/dfsService.js')
    const existingRoster = await getDFSRoster(league_id, req.user.id, weekInt, seasonInt)
    const existingSlots = existingRoster?.dfs_roster_slots || []
    const existingPlayerIds = existingSlots.map((s) => s.player_id).filter(Boolean)

    const allPlayerIds = [...new Set([...incomingPlayerIds, ...existingPlayerIds])]
    if (allPlayerIds.length) {
      // Player team lookup
      const { data: playerRows } = await supabase
        .from('nfl_players')
        .select('id, full_name, team')
        .in('id', allPlayerIds)
      const infoById = {}
      for (const p of playerRows || []) infoById[p.id] = { team: p.team, name: p.full_name }

      // Week's NFL kickoffs — take the earliest game per team so a
      // team playing (rare) doubleheader-adjacent circumstances still
      // locks correctly at first kickoff.
      const { data: weekSchedule } = await supabase
        .from('nfl_schedule')
        .select('game_date')
        .eq('season', seasonInt)
        .eq('week', weekInt)
        .not('game_date', 'is', null)
        .order('game_date', { ascending: true })
      if (weekSchedule?.length) {
        const rangeStart = weekSchedule[0].game_date
        const rangeEnd = weekSchedule[weekSchedule.length - 1].game_date
        // game_date is the ET calendar date, but starts_at is UTC — a Monday
        // night kickoff (00:15Z) lands on the NEXT UTC day. Ending the window
        // at rangeEnd 23:59Z silently dropped that game, so both its teams
        // had no kickoff at all and could never lock. Week 1 found 15 of 16.
        const rangeEndUtc = new Date(new Date(`${rangeEnd}T00:00:00Z`).getTime() + 2 * 86400000).toISOString()
        const { data: nflGames } = await supabase
          .from('games')
          .select('starts_at, home_team, away_team, sports!inner(key)')
          .eq('sports.key', 'americanfootball_nfl')
          .gte('starts_at', `${rangeStart}T00:00:00Z`)
          .lt('starts_at', rangeEndUtc)

        // Keyed by ABBREVIATION. games.home_team is a full display name
        // ("Seattle Seahawks") while nfl_players.team is an abbreviation
        // ("SEA"), and the lookups below use the player's value — so keying
        // this map by the raw game name meant every lookup missed and the
        // lock never fired for anyone. Reported live on 2026-09-09: Jaxon
        // Smith-Njigba was still addable midway through his own game.
        const kickoffByTeam = {}
        for (const g of nflGames || []) {
          const kt = new Date(g.starts_at).getTime()
          for (const team of [g.home_team, g.away_team]) {
            const abbr = NFL_FULL_TO_ABBR[team]
            if (!abbr) continue
            const cur = kickoffByTeam[abbr]
            if (!cur || kt < cur) kickoffByTeam[abbr] = kt
          }
        }

        const now = Date.now()

        // Existing locked slots must remain in the same slot with the
        // same player.
        for (const s of existingSlots) {
          const info = infoById[s.player_id]
          if (!info?.team) continue
          const ko = kickoffByTeam[info.team]
          if (ko && ko <= now) {
            const preserved = incomingSlots.find(
              (n) => n.roster_slot === s.roster_slot && n.player_id === s.player_id
            )
            if (!preserved) {
              return res.status(400).json({ error: `${info.name} has already played this week — cannot swap him out` })
            }
          }
        }

        // Reject newly-added players whose kickoff has passed.
        for (const s of incomingSlots) {
          const info = infoById[s.player_id]
          if (!info?.team) continue
          const ko = kickoffByTeam[info.team]
          if (ko && ko <= now) {
            const wasExisting = existingSlots.some((es) => es.player_id === s.player_id)
            if (!wasExisting) {
              return res.status(400).json({ error: `${info.name} has already played this week` })
            }
          }
        }
      }
    }
  } catch (err) {
    // Never let a lock-check error swallow a legitimate save. Log and
    // continue — the salary cap + slot validation in saveDFSRoster
    // stays authoritative for other failure modes.
    if (err.status === 400) return res.status(400).json({ error: err.message })
    // fall through to save — better to accept a save than to break the
    // format on a transient DB blip while games aren't even running.
  }

  const data = await saveDFSRoster(league_id, req.user.id, week, season, slots || [], salaryCap)
  res.json(data)
})

// Submit DFS roster — explicit "I commit to this lineup" confirmation
router.post('/roster/submit', async (req, res) => {
  const { league_id, week, season } = req.body
  if (!league_id || !week || !season) return res.status(400).json({ error: 'league_id, week, and season required' })
  try {
    const data = await submitDFSRoster(league_id, req.user.id, parseInt(week), parseInt(season))
    res.json(data)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Failed to submit roster' })
  }
})

// Get standings
router.get('/standings', async (req, res) => {
  const { league_id } = req.query
  if (!league_id) return res.status(400).json({ error: 'league_id required' })
  const data = await getDFSStandings(league_id)
  res.json(data)
})

// Get weekly results
router.get('/weekly-results', async (req, res) => {
  const { league_id, week } = req.query
  if (!league_id || !week) return res.status(400).json({ error: 'league_id and week required' })
  const data = await getWeeklyResults(league_id, parseInt(week))
  res.json(data)
})

// Playoff bracket data — returns all playoff matchups with user info
router.get('/playoff-bracket', async (req, res) => {
  const { league_id } = req.query
  if (!league_id) return res.status(400).json({ error: 'league_id required' })

  const { data: matchups, error } = await supabase
    .from('fantasy_matchups')
    .select('id, week, round, bracket_position, home_user_id, away_user_id, home_points, away_points, seed_home, seed_away, is_consolation, status')
    .eq('league_id', league_id)
    .not('round', 'is', null)
    .order('bracket_position', { ascending: true })

  if (error) throw error

  // Enrich with user data
  const userIds = [...new Set(matchups.flatMap(m => [m.home_user_id, m.away_user_id]).filter(Boolean))]
  const { data: users } = userIds.length
    ? await supabase.from('users').select('id, username, display_name, avatar_url, avatar_emoji').in('id', userIds)
    : { data: [] }
  const userMap = {}
  for (const u of users || []) userMap[u.id] = u

  // Also get fantasy_team_name from league_members
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id, fantasy_team_name')
    .eq('league_id', league_id)
  const teamNameMap = {}
  for (const m of members || []) teamNameMap[m.user_id] = m.fantasy_team_name

  // W-L records, same shape /matchup-live already sends.
  //
  // NO week cap here. This block was copied from /matchup-live, which caps at
  // the week being viewed and has a `w` in scope for it. This route has no
  // week at all — a bracket is the whole season at once — so the copied
  // `.lte('week', w)` referenced an undefined identifier and threw
  // ReferenceError on EVERY call, from da5c745f until the first league
  // actually reached its playoffs. The symptom was not a broken record: the
  // route 500'd, the client saw no data, and the Bracket tab read
  // "Playoff bracket not yet generated" on a bracket that was fully built.
  //
  // The right record for a bracket row is the full regular season, which is
  // every completed matchup, so there is nothing to cap by.
  //
  // round IS NULL keeps the playoff bracket itself out of a regular-season record.
  const { data: completed } = await supabase
    .from('fantasy_matchups')
    .select('home_user_id, away_user_id, home_points, away_points')
    .eq('league_id', league_id)
    .eq('status', 'completed')
    .is('round', null)
  const recordMap = {}
  for (const cm of completed || []) {
    if (!recordMap[cm.home_user_id]) recordMap[cm.home_user_id] = { wins: 0, losses: 0 }
    if (!recordMap[cm.away_user_id]) recordMap[cm.away_user_id] = { wins: 0, losses: 0 }
    if (cm.home_points > cm.away_points) { recordMap[cm.home_user_id].wins++; recordMap[cm.away_user_id].losses++ }
    else if (cm.away_points > cm.home_points) { recordMap[cm.away_user_id].wins++; recordMap[cm.home_user_id].losses++ }
  }

  const enriched = matchups.map(m => ({
    ...m,
    home_user: m.home_user_id ? { ...userMap[m.home_user_id], fantasy_team_name: teamNameMap[m.home_user_id], record: recordMap[m.home_user_id] || { wins: 0, losses: 0 } } : null,
    away_user: m.away_user_id ? { ...userMap[m.away_user_id], fantasy_team_name: teamNameMap[m.away_user_id], record: recordMap[m.away_user_id] || { wins: 0, losses: 0 } } : null,
  }))

  const settings = await getFantasySettings(league_id)
  res.json({
    matchups: enriched,
    playoff_teams: settings?.playoff_teams || 4,
    playoff_start_week: settings?.playoff_start_week || 15,
    championship_week: settings?.championship_week || 17,
  })
})

// Live view — all members' rosters with current points (salary cap DFS mode)
router.get('/live', async (req, res) => {
  const { league_id, week, season } = req.query
  if (!league_id || !week) return res.status(400).json({ error: 'league_id and week required' })
  const s = parseInt(season || '2026')
  const w = parseInt(week)

  // Get all members
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', league_id)

  if (!members?.length) return res.json({ members: [] })

  // Get all rosters for this week
  const { data: rosters } = await supabase
    .from('dfs_rosters')
    .select('id, user_id, total_points, dfs_roster_slots(roster_slot, player_id, salary, points_earned, is_locked)')
    .eq('league_id', league_id)
    .eq('nfl_week', w)
    .eq('season', s)

  // Load this league's scoring rules
  const { data: leagueSettings } = await supabase
    .from('fantasy_settings')
    .select('scoring_format, scoring_rules')
    .eq('league_id', league_id)
    .single()
  const { applyScoringRules, buildScoringRulesFromPreset } = await import('../services/fantasyService.js')
  const leagueRules = leagueSettings?.scoring_rules || buildScoringRulesFromPreset(leagueSettings?.scoring_format)

  const rosterMap = {}
  for (const r of rosters || []) rosterMap[r.user_id] = r

  // Collect all player IDs
  const allPlayerIds = []
  for (const r of rosters || []) {
    for (const slot of r.dfs_roster_slots || []) {
      if (slot.player_id) allPlayerIds.push(slot.player_id)
    }
  }

  // Fetch player info
  const playerMap = {}
  if (allPlayerIds.length) {
    const { data: players } = await supabase
      .from('nfl_players')
      .select('id, full_name, position, team, headshot_url, espn_id, injury_status')
      .in('id', [...new Set(allPlayerIds)])

    for (const p of players || []) playerMap[p.id] = p
  }

  // Fetch weekly stats
  const statsMap = {}
  if (allPlayerIds.length) {
    const { data: stats } = await supabase
      .from('nfl_player_stats')
      .select(`player_id, ${SCORING_STAT_COLUMNS}`)
      .eq('week', w)
      .eq('season', s)
      .in('player_id', [...new Set(allPlayerIds)])

    for (const st of stats || []) statsMap[st.player_id] = st
  }

  // Season averages for per-player projection — apply this league's custom rules
  const seasonAvgMap = {}
  if (allPlayerIds.length) {
    const { data: seasonStats } = await supabase
      .from('nfl_player_stats')
      .select(`player_id, ${SCORING_STAT_COLUMNS}`)
      .eq('season', s)
      .in('player_id', [...new Set(allPlayerIds)])
    const totals = {}
    for (const st of seasonStats || []) {
      if (!totals[st.player_id]) totals[st.player_id] = { total: 0, games: 0 }
      totals[st.player_id].total += applyScoringRules(st, leagueRules)
      totals[st.player_id].games++
    }
    for (const [pid, t] of Object.entries(totals)) {
      seasonAvgMap[pid] = t.games > 0 ? t.total / t.games : 0
    }
  }

  // Weekly projections from Sleeper — prefer over season averages for matchup context
  // leagueSettings, not settings — this handler names it leagueSettings, and
  // `settings` was never declared here at all. Optional chaining does not save
  // an undeclared identifier: it threw ReferenceError, so /dfs/live returned
  // 500 every call and the salary cap Live tab read "No rosters for this week".
  const projCol = { ppr: 'pts_ppr', half_ppr: 'pts_half_ppr', standard: 'pts_std' }[leagueSettings?.scoring_format] || 'pts_half_ppr'
  const weeklyProjMap = {}
  if (allPlayerIds.length) {
    const { data: projRows } = await supabase
      .from('nfl_player_projections')
      .select(`player_id, ${projCol}`)
      .eq('season', s)
      .eq('week', w)
      .in('player_id', [...new Set(allPlayerIds)])
    for (const p of projRows || []) {
      if (p[projCol] != null) weeklyProjMap[p.player_id] = Number(p[projCol])
    }
  }

  // Fetch NFL game statuses for this week from ESPN
  let gameStatuses = {} // team abbreviation → 'pre' | 'in' | 'post'
  let gameScores = {} // team abbreviation → { homeAbbrev, awayAbbrev, homeScore, awayScore, period, clock }
  try {
    const espnRes = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${w}&seasontype=2&dates=${s}`)
    if (espnRes.ok) {
      const espnData = await espnRes.json()
      for (const event of espnData.events || []) {
        const comp = event.competitions?.[0]
        if (!comp) continue
        const statusType = comp.status?.type?.name || event.status?.type?.name
        let state = 'pre'
        if (['STATUS_IN_PROGRESS', 'STATUS_END_PERIOD', 'STATUS_HALFTIME', 'STATUS_OVERTIME'].includes(statusType)) state = 'in'
        else if (['STATUS_FINAL', 'STATUS_FULL_TIME'].includes(statusType)) state = 'post'

        const period = comp.status?.period || null
        const clock = comp.status?.displayClock || null
        const teams = comp.competitors || []
        const homeTeam = teams.find((t) => t.homeAway === 'home')
        const awayTeam = teams.find((t) => t.homeAway === 'away')
        const homeAbbrev = normalizeTeamAbbrev(homeTeam?.team?.abbreviation)
        const awayAbbrev = normalizeTeamAbbrev(awayTeam?.team?.abbreviation)
        const homeScore = parseInt(homeTeam?.score) || 0
        const awayScore = parseInt(awayTeam?.score) || 0

        const gameInfo = { homeAbbrev, awayAbbrev, homeScore, awayScore, period, clock, state }
        if (homeAbbrev) { gameStatuses[homeAbbrev] = state; gameScores[homeAbbrev] = gameInfo }
        if (awayAbbrev) { gameStatuses[awayAbbrev] = state; gameScores[awayAbbrev] = gameInfo }
      }
    }
  } catch { /* ignore */ }

  const allStates = Object.values(gameStatuses)
  const anyLive = allStates.some((s) => s === 'in')
  const allFinal = allStates.length > 0 && allStates.every((s) => s === 'post')

  // Build response
  const result = members.map((m) => {
    const roster = rosterMap[m.user_id]
    const isMe = m.user_id === req.user.id

    const slots = (roster?.dfs_roster_slots || []).map((slot) => {
      const player = playerMap[slot.player_id] || {}
      const team = player.team || ''
      const gs = gameScores[team] || {}
      const teamState = teamGameState(team, gameStatuses)
      const status = teamState === 'in' ? 'live' : teamState === 'post' ? 'final' : 'upcoming'
      // Opponent rosters unmask slot by slot as each game kicks off. A
      // teamless player is 'final' from the moment he's rostered, which would
      // unmask that one slot before the slate starts and leak a pick, so he
      // stays hidden until the rest of the week catches up.
      const visible = isMe || allFinal || ((status === 'live' || status === 'final') && !!team)
      const stat = statsMap[slot.player_id] || null
      const hasStats = stat && (status === 'live' || status === 'final')

      return {
        roster_slot: slot.roster_slot,
        player_name: visible ? (player.full_name || '?') : '????',
        player_id: visible ? slot.player_id : null,
        headshot_url: visible ? (player.headshot_url || null) : null,
        position: visible ? (player.position || null) : null,
        injury_status: visible ? (player.injury_status || null) : null,
        salary: visible ? slot.salary : null,
        points_earned: status === 'live' || status === 'final' ? applyScoringRules(stat, leagueRules) : 0,
        projected: (() => {
          const weeklyProj = weeklyProjMap[slot.player_id]
          const proj = weeklyProj != null ? weeklyProj : (seasonAvgMap[slot.player_id] || 0)
          const currentPts = status === 'live' || status === 'final' ? applyScoringRules(stat, leagueRules) : 0
          if (status === 'final') return Math.round(currentPts * 10) / 10
          const period = gs.period ? Math.min(parseInt(gs.period, 10), 4) : 0
          const progress = status === 'live' ? Math.min(0.25 * period + 0.05, 1) : 0
          return Math.round((currentPts + proj * (1 - progress)) * 10) / 10
        })(),
        game_status: status,
        game_period: gs.period || null,
        game_clock: gs.clock || null,
        home_team: gs.homeAbbrev || null,
        away_team: gs.awayAbbrev || null,
        home_score: gs.homeScore ?? null,
        away_score: gs.awayScore ?? null,
        stats: hasStats ? {
          pass_yds: Number(stat.pass_yd) || 0,
          pass_td: stat.pass_td || 0,
          int: stat.pass_int || 0,
          rush_att: stat.rush_att || 0,
          rush_yds: Number(stat.rush_yd) || 0,
          rush_td: stat.rush_td || 0,
          rec: stat.rec || 0,
          rec_yds: Number(stat.rec_yd) || 0,
          rec_td: stat.rec_td || 0,
          fum: stat.fum_lost || 0,
          fgm: stat.fgm || 0,
          fgm_50_plus: stat.fgm_50_plus || 0,
          // Misses carry a penalty, so the stat line has to show them or the
          // total reads higher than the line explains.
          fgmiss: (stat.fgmiss_0_39 || 0) + (stat.fgmiss_40_49 || 0) + (stat.fgmiss_50_plus || 0),
          xpm: stat.xpm || 0,
          ret_yds: (Number(stat.kr_yd) || 0) + (Number(stat.pr_yd) || 0),
          idp_int_ret_yd: Number(stat.idp_int_ret_yd) || 0,
          def_td: stat.def_td || 0,
          def_int: stat.def_int || 0,
          def_sack: Number(stat.def_sack) || 0,
          def_fum_rec: stat.def_fum_rec || 0,
          def_safety: stat.def_safety || 0,
          def_pts_allowed: stat.def_pts_allowed,
          // IDP. These score in every preset, so a defender who had points and
          // no stat line looked like the points came from nowhere — the client
          // had no defensive numbers to render.
          idp_tkl_solo: stat.idp_tkl_solo || 0,
          idp_tkl_ast: stat.idp_tkl_ast || 0,
          idp_tkl_loss: stat.idp_tkl_loss || 0,
          idp_sack: Number(stat.idp_sack) || 0,
          idp_int: stat.idp_int || 0,
          idp_pass_def: stat.idp_pass_def || 0,
          idp_qb_hit: stat.idp_qb_hit || 0,
          idp_ff: stat.idp_ff || 0,
          idp_fum_rec: stat.idp_fum_rec || 0,
        } : null,
      }
    })

    const totalPoints = slots.reduce((sum, s) => sum + (s.points_earned || 0), 0)
    const totalProjected = slots.reduce((sum, s) => sum + (s.projected || 0), 0)
    const hasLive = slots.some((s) => s.game_status === 'live')
    const allDone = slots.length > 0 && slots.every((s) => s.game_status === 'final')

    return {
      user: m.users,
      user_id: m.user_id,
      total_points: totalPoints,
      projected_points: Math.round(totalProjected * 10) / 10,
      status: allDone ? 'final' : hasLive ? 'live' : 'upcoming',
      has_roster: !!roster,
      slots,
    }
  })

  result.sort((a, b) => b.total_points - a.total_points)

  res.json({ members: result, any_live: anyLive, all_final: allFinal })
})

// Live matchup view — traditional fantasy H2H with live stats
// The per-player stat line the matchup views render.
//
// Defined once because it is needed in two places that used to disagree:
// the LIVE matchup built this object, and the PAST-week matchup built none
// at all -- so looking back at a finished week gave you a points column and
// nothing explaining it. Any stat added to one view has to appear in the
// other or the same gap reopens.
function buildStatLine(stat) {
  if (!stat) return null
  return {
pass_yds: Number(stat.pass_yd) || 0,
pass_td: stat.pass_td || 0,
int: stat.pass_int || 0,
rush_att: stat.rush_att || 0,
rush_yds: Number(stat.rush_yd) || 0,
rush_td: stat.rush_td || 0,
rec: stat.rec || 0,
rec_yds: Number(stat.rec_yd) || 0,
rec_td: stat.rec_td || 0,
fum: stat.fum_lost || 0,
fgm: stat.fgm || ((stat.fgm_0_39 || 0) + (stat.fgm_40_49 || 0) + (stat.fgm_50_plus || 0)),
fgm_50_plus: stat.fgm_50_plus || 0,
// Missed kicks. They cost points (-3 / -2 / -1 by range) and appeared
// nowhere on the player card, so a kicker's total read lower than his
// visible line explained.
fgmiss: (stat.fgmiss_0_39 || 0) + (stat.fgmiss_40_49 || 0) + (stat.fgmiss_50_plus || 0),
xpm: stat.xpm || 0,
xpa: stat.xpa || 0,
// Return yardage, now that it scores.
ret_yds: (Number(stat.kr_yd) || 0) + (Number(stat.pr_yd) || 0),
idp_int_ret_yd: Number(stat.idp_int_ret_yd) || 0,
def_td: stat.def_td || 0,
def_int: stat.def_int || 0,
def_sack: Number(stat.def_sack) || 0,
def_fum_rec: stat.def_fum_rec || 0,
def_safety: stat.def_safety || 0,
  def_pts_allowed: stat.def_pts_allowed,
// IDP. These score in every preset, so a defender who had points and
// no stat line looked like the points came from nowhere — the client
// had no defensive numbers to render.
idp_tkl_solo: stat.idp_tkl_solo || 0,
idp_tkl_ast: stat.idp_tkl_ast || 0,
idp_tkl_loss: stat.idp_tkl_loss || 0,
idp_sack: Number(stat.idp_sack) || 0,
idp_int: stat.idp_int || 0,
idp_pass_def: stat.idp_pass_def || 0,
idp_qb_hit: stat.idp_qb_hit || 0,
idp_ff: stat.idp_ff || 0,
idp_fum_rec: stat.idp_fum_rec || 0,
  }
}

router.get('/matchup-live', async (req, res) => {
  const { league_id, week, season } = req.query
  if (!league_id || !week) return res.status(400).json({ error: 'league_id and week required' })
  const w = parseInt(week)
  const s = parseInt(season || '2026')

  // Get matchups for this week
  const { data: matchups } = await supabase
    .from('fantasy_matchups')
    .select('*, home_user:users!fantasy_matchups_home_user_id_fkey(id, username, display_name, avatar_url, avatar_emoji), away_user:users!fantasy_matchups_away_user_id_fkey(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', league_id)
    .eq('week', w)

  if (!matchups?.length) return res.json({ matchups: [] })

  // Get all rosters for league members
  const userIds = [...new Set(matchups.flatMap((m) => [m.home_user_id, m.away_user_id]))]

  // Fetch team names
  const { data: memberRows } = await supabase
    .from('league_members')
    .select('user_id, fantasy_team_name')
    .eq('league_id', league_id)
    .in('user_id', userIds)
  const teamNameMap = {}
  for (const m of memberRows || []) teamNameMap[m.user_id] = m.fantasy_team_name || null
  // Compute W-L records from completed matchups
  const { data: allCompleted } = await supabase
    .from('fantasy_matchups')
    .select('home_user_id, away_user_id, home_points, away_points')
    .eq('league_id', league_id)
    .eq('status', 'completed')
    .is('round', null) // regular season only
  const recordMap = {}
  for (const cm of allCompleted || []) {
    if (!recordMap[cm.home_user_id]) recordMap[cm.home_user_id] = { wins: 0, losses: 0 }
    if (!recordMap[cm.away_user_id]) recordMap[cm.away_user_id] = { wins: 0, losses: 0 }
    if (cm.home_points > cm.away_points) { recordMap[cm.home_user_id].wins++; recordMap[cm.away_user_id].losses++ }
    else if (cm.away_points > cm.home_points) { recordMap[cm.away_user_id].wins++; recordMap[cm.home_user_id].losses++ }
  }

  // Inject team names and records into matchup user objects
  for (const m of matchups) {
    if (m.home_user) {
      m.home_user.fantasy_team_name = teamNameMap[m.home_user_id] || null
      m.home_user.record = recordMap[m.home_user_id] || { wins: 0, losses: 0 }
    }
    if (m.away_user) {
      m.away_user.fantasy_team_name = teamNameMap[m.away_user_id] || null
      m.away_user.record = recordMap[m.away_user_id] || { wins: 0, losses: 0 }
    }
  }

  const { data: rosters } = await supabase
    .from('fantasy_rosters')
    .select('user_id, player_id, slot, nfl_players(id, full_name, position, team, headshot_url, injury_status, bye_week, depth_chart_order)')
    .eq('league_id', league_id)
    .in('user_id', userIds)

  // Collect all player IDs
  const allPlayerIds = (rosters || []).map((r) => r.player_id)

  // Fetch weekly stats
  const statsMap = {}
  if (allPlayerIds.length) {
    const { data: stats } = await supabase
      .from('nfl_player_stats')
      .select(`player_id, ${SCORING_STAT_COLUMNS}`)
      .eq('week', w)
      .eq('season', s)
      .in('player_id', [...new Set(allPlayerIds)])

    for (const st of stats || []) statsMap[st.player_id] = st
  }

  // Fetch game statuses
  let gameStatuses = {}
  let gameScores = {}
  try {
    const espnRes = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${w}&seasontype=2&dates=${s}`)
    if (espnRes.ok) {
      const espnData = await espnRes.json()
      for (const event of espnData.events || []) {
        const comp = event.competitions?.[0]
        if (!comp) continue
        const statusType = comp.status?.type?.name || event.status?.type?.name
        let state = 'pre'
        if (['STATUS_IN_PROGRESS', 'STATUS_END_PERIOD', 'STATUS_HALFTIME', 'STATUS_OVERTIME'].includes(statusType)) state = 'in'
        else if (['STATUS_FINAL', 'STATUS_FULL_TIME'].includes(statusType)) state = 'post'

        const period = comp.status?.period || null
        const clock = comp.status?.displayClock || null
        const teams = (comp.competitors || []).map(c => ({ abbrev: normalizeTeamAbbrev(c.team?.abbreviation), score: parseInt(c.score) || 0, homeAway: c.homeAway }))
        const homeTeam = teams.find(t => t.homeAway === 'home')
        const awayTeam = teams.find(t => t.homeAway === 'away')
        for (const t of teams) {
          if (t.abbrev) {
            gameStatuses[t.abbrev] = state
            const opp = t === homeTeam ? awayTeam : homeTeam
            gameScores[t.abbrev] = {
              period, clock, state,
              teamScore: t.score, oppScore: opp?.score || 0,
              oppAbbrev: opp?.abbrev || null,
              isHome: t.homeAway === 'home',
              // Kickoff, so each player row can show "Sun 10:00AM @ IND" in
              // the viewer's own timezone. ESPN gives it as UTC ISO; the
              // client formats it -- the server has no idea where the viewer
              // is, so any formatting done here would be wrong for someone.
              kickoff: event.date || null,
            }
          }
        }
      }
    }
  } catch { /* ignore */ }

  // Get scoring rules (custom JSONB takes priority over preset)
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('scoring_format, scoring_rules, roster_slots')
    .eq('league_id', league_id)
    .single()
  const { applyScoringRules: applyRulesH2H, buildScoringRulesFromPreset: buildRulesH2H } = await import('../services/fantasyService.js')
  const leagueRules = settings?.scoring_rules || buildRulesH2H(settings?.scoring_format)
  const { slotOrder: H2H_SLOT_ORDER_LIVE, slotLabels: H2H_SLOT_LABELS_LIVE } = buildH2HSlotMeta(settings?.roster_slots)

  // Fetch season averages for projections — pull every raw stat column so we
  // can apply the league's custom rules to each historical week, then average
  const seasonAvgMap = {}
  if (allPlayerIds.length) {
    const { data: seasonStats } = await supabase
      .from('nfl_player_stats')
      .select(`player_id, ${SCORING_STAT_COLUMNS}`)
      .eq('season', s)
      .in('player_id', [...new Set(allPlayerIds)])

    const playerTotals = {}
    for (const st of seasonStats || []) {
      if (!playerTotals[st.player_id]) playerTotals[st.player_id] = { total: 0, games: 0 }
      playerTotals[st.player_id].total += applyRulesH2H(st, leagueRules)
      playerTotals[st.player_id].games++
    }
    for (const [pid, t] of Object.entries(playerTotals)) {
      seasonAvgMap[pid] = t.games > 0 ? t.total / t.games : 0
    }
  }

  // Weekly projections from Sleeper — prefer over season averages
  const projColH2H = { ppr: 'pts_ppr', half_ppr: 'pts_half_ppr', standard: 'pts_std' }[settings?.scoring_format] || 'pts_half_ppr'
  // The whole row, not just the pre-baked offensive total. pts_ppr /
  // pts_half_ppr / pts_std are OFFENSIVE scoring projections, so a defender
  // projected for two solo tackles and most of a sack came through as ~1.0 —
  // the handful of points Sleeper expects him to score on offence. Travis
  // Hunter made it obvious: he projected 3.6 where every other IDP sat near
  // 1, because he actually plays receiver, and 3.6 was his RECEIVING
  // projection with his defensive production contributing nothing.
  //
  // computeIdpAwareProjection runs the projected IDP stat lines through the
  // league's own scoring rules for defensive positions and falls back to the
  // pre-baked total for everyone else. It already backed the roster, player
  // browser and player detail screens — the matchup view was the one place
  // still reading the raw column.
  const weeklyProjRowMap = {}
  if (allPlayerIds.length) {
    const { data: projRows } = await supabase
      .from('nfl_player_projections')
      .select(`player_id, ${projColH2H}, idp_sack, idp_int, idp_tkl_solo, idp_tkl_ast, idp_tkl_loss, idp_pass_def, idp_qb_hit, idp_ff, idp_fum_rec, idp_int_ret_yd, pr, pr_yd, pr_td`)
      .eq('season', s)
      .eq('week', w)
      .in('player_id', [...new Set(allPlayerIds)])
    for (const p of projRows || []) weeklyProjRowMap[p.player_id] = p
  }

  // Estimate game progress fraction (NFL: 4 quarters, 60 min)
  function gameProgressFraction(teamState, period) {
    if (teamState === 'post') return 1
    if (teamState === 'pre') return 0
    const q = parseInt(period) || 1
    return Math.min(1, (q - 1) / 4 + 0.125) // rough: start of Q1=0, mid-Q1=0.125, etc
  }

  // Normal CDF approximation for win probability
  function normalCDF(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x))
    const d = 0.3989422804 * Math.exp(-x * x / 2)
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.8212560 + t * 1.3302744))))
    return x > 0 ? 1 - p : p
  }

  // Build rosters per user
  const userRosters = {}
  for (const r of rosters || []) {
    if (!userRosters[r.user_id]) userRosters[r.user_id] = []
    const player = r.nfl_players || {}
    const team = player.team || ''
    const teamState = teamGameState(team, gameStatuses)
    const status = teamState === 'in' ? 'live' : teamState === 'post' ? 'final' : 'upcoming'
    const stat = statsMap[r.player_id] || null
    const pts = applyRulesH2H(stat, leagueRules)
    // Zero projection for bye-week players
    const onBye = player.bye_week === w

    // ...and for anyone who isn't going to play. Sleeper writes projections
    // before kickoff and never revises them when a player is ruled out, so a
    // QB3 like Fernando Mendoza carried 13.3 PROJ beside his 0.0, and 21
    // skill players with FINISHED games were still advertising 5+ projected
    // points having never taken a snap.
    //
    // Two signals, both conclusive:
    //   - the game is over and he has no stat line at all (didn't dress)
    //   - he carries an unavailable designation (Out / IR / PUP / NA)
    //
    // This matters beyond the column: weeklyProj feeds the team projection
    // and therefore the win-probability bar, so an inactive starter was
    // inflating his side's expected total.
    const hasStatLine = !!stat
    const didNotPlay = status === 'final' && !hasStatLine
    const ruledOut = isUnavailable(player.injury_status)

    // Sleeper writes a zero-filled stat row for a rostered player who never
    // dressed, so "no stat row" misses them. For a QB the ambiguity is
    // resolvable: a backup with ZERO pass attempts in a finished game did not
    // take a meaningful snap, whichever way it happened.
    //
    // Kept to backup QBs deliberately. A WR with no targets genuinely played
    // and busted — that IS what the PROJ column is for — so the same rule
    // must not be generalised to skill positions.
    const benchedQb = status === 'final'
      && player.position === 'QB'
      && (player.depth_chart_order ?? 1) > 1
      && hasStatLine
      && !(stat.pass_att > 0)
      && !(stat.rush_att > 0)

    const wontPlay = onBye || didNotPlay || ruledOut || benchedQb

    const projected_ = computeIdpAwareProjection(weeklyProjRowMap[r.player_id], player.position, projColH2H, leagueRules)
    const weeklyProj = wontPlay ? 0 : (projected_ != null ? Number(projected_) : (seasonAvgMap[r.player_id] || 0))

    // TWO different numbers, deliberately:
    //
    // `projected` blends — actual so far plus the unplayed fraction of the
    // projection — and is what the TEAM total sums to give a live estimate of
    // where a matchup finishes. That behaviour is correct there.
    //
    // `projected_pregame` is the untouched weekly projection, for the PROJ
    // column beside each player. Using the blended value there meant a
    // finished player's projection collapsed onto his actual score — Jadarian
    // Price read "PROJ 7.8 / PTS 7.8" — which tells you nothing. The point of
    // that column is what was EXPECTED of him, so you can see who beat or
    // missed it.
    const progress = gameProgressFraction(teamState, gameScores[team]?.period)
    const projected = wontPlay ? pts : (status === 'final' ? pts : pts + weeklyProj * (1 - progress))
    const projectedPregame = wontPlay ? 0 : weeklyProj

    const gs = gameScores[team] || {}
    userRosters[r.user_id].push({
      slot: r.slot,
      player_id: r.player_id,
      player_name: player.full_name || '?',
      position: player.position || '?',
      projected_pregame: Math.round(projectedPregame * 10) / 10,
      team,
      headshot_url: player.headshot_url || null,
      injury_status: player.injury_status || null,
      game_status: status,
      game_period: gs.period || null,
      game_clock: gs.clock || null,
      game_starts_at: gs.kickoff || null,
      opponent: gs.oppAbbrev || null,
      // Computed sixty lines up and used for the projection, but never sent
      // until now. The client has always rendered 'BYE' off this flag, and
      // without it a player on bye fell through to the `!opponent` branch and
      // got a BLANK line — a row that looked like missing data rather than a
      // team with no game. The future-week builder below has always included
      // it, so BYE showed for later weeks and vanished for the current one.
      on_bye: onBye,
      team_score: gs.teamScore ?? null,
      opp_score: gs.oppScore ?? null,
      is_home: gs.isHome ?? null,
      points: pts,
      projected: Math.round(projected * 100) / 100,
      pregame_projection: Math.round((onBye ? 0 : weeklyProj) * 100) / 100,
      stats: buildStatLine(stat),
    })
  }

  const SLOT_ORDER = H2H_SLOT_ORDER_LIVE
  const SLOT_LABELS = H2H_SLOT_LABELS_LIVE

  // Build a structured roster that always includes all starter slots, with
  // empty placeholders for unfilled positions. This prevents players from
  // visually shifting into wrong slots when a starter spot is empty.
  function buildStructuredRoster(rawRoster) {
    const bySlot = {}
    for (const r of rawRoster) bySlot[r.slot] = r
    const starters = SLOT_ORDER.map((slot) => bySlot[slot] || {
      slot,
      player_id: null,
      player_name: null,
      position: SLOT_LABELS[slot],
      team: null,
      headshot_url: null,
      injury_status: null,
      game_status: null,
      points: 0,
      projected: 0,
      stats: null,
      empty: true,
    })
    const bench = rawRoster.filter((r) => !SLOT_ORDER.includes(r.slot))
    return [...starters, ...bench]
  }

  const enrichedMatchups = matchups.map((m) => {
    const homeRoster = buildStructuredRoster(userRosters[m.home_user_id] || [])
    const awayRoster = buildStructuredRoster(userRosters[m.away_user_id] || [])
    const homeStarters = homeRoster.filter((s) => SLOT_ORDER.includes(s.slot))
    const awayStarters = awayRoster.filter((s) => SLOT_ORDER.includes(s.slot))
    const homePoints = homeStarters.reduce((sum, s) => sum + (s.points || 0), 0)
    const awayPoints = awayStarters.reduce((sum, s) => sum + (s.points || 0), 0)
    const homeProjected = homeStarters.reduce((sum, s) => sum + (s.projected || 0), 0)
    const awayProjected = awayStarters.reduce((sum, s) => sum + (s.projected || 0), 0)
    const homePregameProjected = homeStarters.reduce((sum, s) => sum + (s.pregame_projection || 0), 0)
    const awayPregameProjected = awayStarters.reduce((sum, s) => sum + (s.pregame_projection || 0), 0)

    // Win probability using projected point differential.
    //
    // Sigma has to SHRINK as football gets played. It used to be a flat 20 —
    // "typical variance for a full roster" — which stayed 20 even when every
    // starter on both sides had finished. A decided 2.5-point loss then came
    // back as normalCDF(-0.125) = 45%, so a matchup that could not change
    // still showed a near-even bar.
    //
    // Scale it by how much projected scoring is still to come. With nothing
    // left, sigma is 0 and the result is 0 or 100 — which is the truth.
    // How much of each remaining starter's projection is still to come.
    const remainingFor = (st) => {
      const proj = st.pregame_projection || 0
      if (!proj) return 0
      if (st.game_status === 'final') return 0
      if (st.game_status === 'live') {
        // Rough, and deliberately so: period is the only progress signal
        // on a starter row here.
        return proj * (1 - gameProgressFraction('in', st.game_period))
      }
      return proj
    }

    // Sigma comes from the VARIANCE OF THE PLAYERS STILL TO PLAY, not from a
    // fraction of the whole matchup.
    //
    // It used to be `20 * (remaining / total pregame)`. That collapses fast:
    // with ~41 projected points left out of 300, sigma was 2.7, so a 21-point
    // projected gap read as nearly eight standard deviations and the bar
    // showed 100% while an opposing QB had not kicked off. It hit 100% once
    // roughly two thirds of the scoring was done, which is most of Sunday.
    //
    // A single quarterback swings more than 2.7 points. Fantasy outcomes run
    // about 65% of projection in standard deviation, so each unplayed starter
    // contributes sd = 0.65 * remaining projection and they add in
    // quadrature. Three players worth ~41 projected points then give sigma
    // ~16, and the same matchup reads ~91% — clearly winning, not decided.
    const PLAYER_SD_FACTOR = 0.65
    const varianceOf = (starters) => starters.reduce((sum, st) => {
      const rem = remainingFor(st)
      return rem > 0 ? sum + Math.pow(PLAYER_SD_FACTOR * rem, 2) : sum
    }, 0)

    const remainingProj =
      homeStarters.reduce((a, st) => a + remainingFor(st), 0) +
      awayStarters.reduce((a, st) => a + remainingFor(st), 0)
    const sigma = Math.sqrt(varianceOf(homeStarters) + varianceOf(awayStarters))

    const diff = homeProjected - awayProjected
    const rawProb = sigma > 0.5
      ? Math.round(normalCDF(diff / sigma) * 100)
      // Nothing meaningful left to play: the scoreboard IS the answer.
      : (diff > 0 ? 100 : diff < 0 ? 0 : 50)
    // Never claim certainty while someone is still on the field. Rounding
    // alone reports 100% from 99.5, which is how a live matchup ended up
    // showing a completely full bar.
    const homeWinProb = remainingProj > 0
      ? Math.min(99, Math.max(1, rawProb))
      : rawProb

    return {
      id: m.id,
      // Bracket identity. select('*') fetches these but the payload is
      // hand-built, so they were being dropped on the floor — the client got
      // matchups with no idea which was the championship. isChampionship in
      // FantasyMatchup has therefore never fired, and the playoff round
      // banners rendered nothing at all. Payload builds and SELECTs are
      // separate; a column does not surface just because it was fetched.
      round: m.round, bracket_position: m.bracket_position, is_consolation: m.is_consolation,
      home_user: m.home_user,
      away_user: m.away_user,
      home_points: Math.round(homePoints * 100) / 100,
      away_points: Math.round(awayPoints * 100) / 100,
      home_projected: Math.round(homeProjected * 100) / 100,
      away_projected: Math.round(awayProjected * 100) / 100,
      home_pregame_projected: Math.round(homePregameProjected * 100) / 100,
      away_pregame_projected: Math.round(awayPregameProjected * 100) / 100,
      home_win_prob: homeWinProb,
      away_win_prob: 100 - homeWinProb,
      home_roster: homeRoster,
      away_roster: awayRoster,
    }
  })

  res.json({ matchups: enrichedMatchups })
})

// Matchup data for any week — past (historical stats), current (live), future (projections)
router.get('/matchup-week', async (req, res) => {
  const { league_id, week, season, current_week } = req.query
  if (!league_id || !week) return res.status(400).json({ error: 'league_id and week required' })
  const w = parseInt(week)
  const s = parseInt(season || '2026')
  const cw = parseInt(current_week || week)

  const isPast = w < cw
  const isFuture = w > cw
  const isCurrent = w === cw

  // Get matchups for this week
  const { data: matchups } = await supabase
    .from('fantasy_matchups')
    .select('*, home_user:users!fantasy_matchups_home_user_id_fkey(id, username, display_name, avatar_url, avatar_emoji), away_user:users!fantasy_matchups_away_user_id_fkey(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', league_id)
    .eq('week', w)

  if (!matchups?.length) return res.json({ matchups: [], weekStatus: isFuture ? 'future' : isPast ? 'past' : 'current' })

  // Fetch team names for all users in matchups
  const allUserIds = [...new Set(matchups.flatMap((m) => [m.home_user_id, m.away_user_id]))]
  const { data: memberRows } = await supabase
    .from('league_members')
    .select('user_id, fantasy_team_name')
    .eq('league_id', league_id)
    .in('user_id', allUserIds)
  const teamNameMap = {}
  for (const m of memberRows || []) teamNameMap[m.user_id] = m.fantasy_team_name || null
  for (const m of matchups) {
    if (m.home_user) m.home_user.fantasy_team_name = teamNameMap[m.home_user_id] || null
    if (m.away_user) m.away_user.fantasy_team_name = teamNameMap[m.away_user_id] || null
  }

  // For future weeks: just return the schedule with weekly projections
  // (Sleeper per-week) when available, falling back to season-projection/17
  // for weeks Sleeper hasn't published yet.
  if (isFuture) {
    const userIds = [...new Set(matchups.flatMap((m) => [m.home_user_id, m.away_user_id]))]
    const { data: rosters } = await supabase
      .from('fantasy_rosters')
      .select('user_id, player_id, slot, nfl_players(id, full_name, position, team, headshot_url, bye_week, projected_pts_half_ppr, projected_pts_ppr, projected_pts_std)')
      .eq('league_id', league_id)
      .in('user_id', userIds)

    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('scoring_format, roster_slots')
      .eq('league_id', league_id)
      .single()
    const seasonProjCol = { ppr: 'projected_pts_ppr', half_ppr: 'projected_pts_half_ppr', standard: 'projected_pts_std' }[settings?.scoring_format] || 'projected_pts_half_ppr'
    const weeklyProjCol = { ppr: 'pts_ppr', half_ppr: 'pts_half_ppr', standard: 'pts_std' }[settings?.scoring_format] || 'pts_half_ppr'

    // Sleeper weekly projections for this future week, if available
    const allFuturePlayerIds = [...new Set((rosters || []).map((r) => r.player_id).filter(Boolean))]
    const weeklyProjMap = {}
    if (allFuturePlayerIds.length) {
      const { data: projRows } = await supabase
        .from('nfl_player_projections')
        .select(`player_id, ${weeklyProjCol}`)
        .eq('season', s)
        .eq('week', w)
        .in('player_id', allFuturePlayerIds)
      for (const p of projRows || []) {
        if (p[weeklyProjCol] != null) weeklyProjMap[p.player_id] = Number(p[weeklyProjCol])
      }
    }

    const { starterSet: STARTER_SLOTS, slotOrder: SLOT_ORDER, slotLabels: SLOT_LABELS_F } = buildH2HSlotMeta(settings?.roster_slots)
    const enriched = matchups.map((m) => {
      const buildRoster = (userId) => {
        const userRows = (rosters || []).filter((r) => r.user_id === userId)
        const filled = userRows.map((r) => {
            const p = r.nfl_players || {}
            const onBye = p.bye_week === w
            const weeklyRaw = weeklyProjMap[r.player_id]
            const seasonProj = Number(p[seasonProjCol]) || 0
            const weeklyEst = onBye
              ? 0
              : (weeklyRaw != null ? Math.round(weeklyRaw * 100) / 100 : Math.round((seasonProj / 17) * 100) / 100)
            return {
              slot: r.slot, player_id: r.player_id,
              player_name: p.full_name || '?', position: p.position || '?',
              team: p.team || '', headshot_url: p.headshot_url || null,
              projected: weeklyEst, points: 0, game_status: 'upcoming',
              on_bye: onBye,
            }
          })
        const bySlot = {}
        for (const r of filled) bySlot[r.slot] = r
        const starters = SLOT_ORDER.map((slot) => bySlot[slot] || { slot, player_id: null, player_name: null, position: SLOT_LABELS_F[slot], points: 0, projected: 0, game_status: 'upcoming', empty: true })
        const bench = filled.filter((r) => !SLOT_ORDER.includes(r.slot))
        return [...starters, ...bench]
      }

      const homeRoster = buildRoster(m.home_user_id)
      const awayRoster = buildRoster(m.away_user_id)
      const homeStarters = homeRoster.filter((r) => SLOT_ORDER.includes(r.slot))
      const awayStarters = awayRoster.filter((r) => SLOT_ORDER.includes(r.slot))
      return {
        id: m.id, status: m.status,
        round: m.round, bracket_position: m.bracket_position, is_consolation: m.is_consolation,
        home_user: m.home_user, away_user: m.away_user,
        home_points: 0, away_points: 0,
        home_projected: Math.round(homeStarters.reduce((s, r) => s + r.projected, 0) * 100) / 100,
        away_projected: Math.round(awayStarters.reduce((s, r) => s + r.projected, 0) * 100) / 100,
        home_roster: homeRoster, away_roster: awayRoster,
      }
    })

    return res.json({ matchups: enriched, weekStatus: 'future' })
  }

  // For past weeks: use stored matchup scores + historical player stats
  if (isPast) {
    const userIds = [...new Set(matchups.flatMap((m) => [m.home_user_id, m.away_user_id]))]
    // Try lineup history first (accurate), fall back to current roster (legacy)
    const { data: historyRows } = await supabase
      .from('fantasy_lineup_history')
      .select('user_id, player_id, slot, nfl_players(id, full_name, position, team, headshot_url, bye_week)')
      .eq('league_id', league_id)
      .eq('week', w)
      .eq('season', s)
      .in('user_id', userIds)
    const rosters = historyRows?.length
      ? historyRows
      : (await supabase
          .from('fantasy_rosters')
          .select('user_id, player_id, slot, nfl_players(id, full_name, position, team, headshot_url, bye_week)')
          .eq('league_id', league_id)
          .in('user_id', userIds)).data

    const allPlayerIds = (rosters || []).map((r) => r.player_id)
    const statsMap = {}
    if (allPlayerIds.length) {
      const { data: stats } = await supabase
        .from('nfl_player_stats')
        .select(`player_id, ${SCORING_STAT_COLUMNS}`)
        .eq('week', w).eq('season', s)
        .in('player_id', [...new Set(allPlayerIds)])
      for (const st of stats || []) statsMap[st.player_id] = st
    }

    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('scoring_format, scoring_rules, roster_slots')
      .eq('league_id', league_id)
      .single()
    const { applyScoringRules: applyRules, buildScoringRulesFromPreset: buildRules } = await import('../services/fantasyService.js')
    const leagueRules = settings?.scoring_rules || buildRules(settings?.scoring_format)

    const { starterSet: STARTER_SLOTS, slotOrder: SLOT_ORDER, slotLabels: SLOT_LABELS_P } = buildH2HSlotMeta(settings?.roster_slots)
    const enriched = matchups.map((m) => {
      const buildRoster = (userId) => {
        const userRows = (rosters || []).filter((r) => r.user_id === userId)
        const filled = userRows.map((r) => {
            const p = r.nfl_players || {}
            const stat = statsMap[r.player_id]
            const pts = applyRules(stat, leagueRules)
            return {
              slot: r.slot, player_id: r.player_id,
              player_name: p.full_name || '?', position: p.position || '?',
              team: p.team || '', headshot_url: p.headshot_url || null,
              points: Math.round(pts * 100) / 100, projected: Math.round(pts * 100) / 100,
              game_status: 'final',
              // The client renders 'BYE' off this flag, and without it a
              // player whose team was on bye fell through to the `!opponent`
              // branch and got a BLANK sub-line — indistinguishable from
              // missing data, when it is the opposite: the single most
              // interesting thing about that row is that someone left a
              // bye-week player in their lineup.
              //
              // The live and future branches have always sent it; only this
              // past-week branch was missed, so BYE showed for the current
              // week and every upcoming one and vanished the moment the week
              // finished — exactly when people review the lineup. bye_week
              // had to be added to both roster SELECTs above to reach here.
              on_bye: p.bye_week === w,
              // Same stat line the live matchup renders. statsMap was already
              // being fetched with the full SCORING_STAT_COLUMNS set purely to
              // compute `points`, then thrown away — so a finished week showed
              // a points column with nothing behind it, while the current week
              // showed the full line.
              stats: buildStatLine(stat),
            }
          })
        const bySlot = {}
        for (const r of filled) bySlot[r.slot] = r
        const starters = SLOT_ORDER.map((slot) => bySlot[slot] || { slot, player_id: null, player_name: null, position: SLOT_LABELS_P[slot], points: 0, projected: 0, game_status: 'final', stats: null, empty: true })
        const bench = filled.filter((r) => !SLOT_ORDER.includes(r.slot))
        return [...starters, ...bench]
      }

      const homeRoster = buildRoster(m.home_user_id)
      const awayRoster = buildRoster(m.away_user_id)
      const homeStarters = homeRoster.filter((r) => SLOT_ORDER.includes(r.slot))
      const awayStarters = awayRoster.filter((r) => SLOT_ORDER.includes(r.slot))
      const hp = Number(m.home_points) || homeStarters.reduce((s, r) => s + r.points, 0)
      const ap = Number(m.away_points) || awayStarters.reduce((s, r) => s + r.points, 0)
      return {
        id: m.id, status: m.status || 'completed',
        round: m.round, bracket_position: m.bracket_position, is_consolation: m.is_consolation,
        home_user: m.home_user, away_user: m.away_user,
        home_points: Math.round(hp * 100) / 100,
        away_points: Math.round(ap * 100) / 100,
        // NULL, not the final score. This used to report the actual points as
        // the "projection", so a past matchup showed Proj 156.4 beside 156.4
        // and the number looked like an uncannily perfect forecast.
        //
        // The real pregame projection is not recoverable for a past week —
        // nothing snapshots it at lock time, and buildRoster below sets each
        // player's `projected` to his points. So rather than invent one, send
        // null and let the client omit the row. Restoring a true historical
        // projection would mean persisting it when the week locks.
        home_projected: null,
        away_projected: null,
        home_roster: homeRoster, away_roster: awayRoster,
      }
    })

    return res.json({ matchups: enriched, weekStatus: 'past' })
  }

  // Current week: client should use /matchup-live for live data.
  // If this endpoint is called for the current week, just return the matchup
  // schedule with status info — client will overlay live data separately.
  const enriched = matchups.map((m) => ({
    id: m.id, status: m.status || 'active',
    round: m.round, bracket_position: m.bracket_position, is_consolation: m.is_consolation,
    home_user: m.home_user, away_user: m.away_user,
    home_points: Number(m.home_points) || 0,
    away_points: Number(m.away_points) || 0,
  }))
  res.json({ matchups: enriched, weekStatus: 'current' })
})

// Historical lineup for a specific week (from fantasy_lineup_history)
router.get('/lineup-history', async (req, res) => {
  const { league_id, week, season, user_id } = req.query
  if (!league_id || !week) return res.status(400).json({ error: 'league_id and week required' })
  const w = parseInt(week)
  const s = parseInt(season || '2026')
  const uid = user_id || req.user.id

  const { data: rows } = await supabase
    .from('fantasy_lineup_history')
    .select('player_id, slot, locked_at, nfl_players(id, full_name, position, team, headshot_url, injury_status)')
    .eq('league_id', league_id)
    .eq('user_id', uid)
    .eq('week', w)
    .eq('season', s)

  if (!rows?.length) return res.json({ roster: [], week: w, season: s })

  // Fetch league scoring rules and player stats for this week to calculate points
  const { applyScoringRules: applyRulesHist, buildScoringRulesFromPreset: buildRulesHist } = await import('../services/fantasyService.js')
  const { data: leagueSettings } = await supabase
    .from('fantasy_settings')
    .select('scoring_format, scoring_rules, roster_slots')
    .eq('league_id', league_id)
    .single()
  const rules = leagueSettings?.scoring_rules || buildRulesHist(leagueSettings?.scoring_format)
  const { starterSet: STARTER_KEYS_HIST } = buildH2HSlotMeta(leagueSettings?.roster_slots)

  const playerIds = rows.map((r) => r.player_id)
  const statsMap = {}
  if (playerIds.length) {
    const { data: stats } = await supabase
      .from('nfl_player_stats')
      .select(`player_id, ${SCORING_STAT_COLUMNS}`)
      .eq('week', w)
      .eq('season', s)
      .in('player_id', playerIds)
    for (const st of stats || []) statsMap[st.player_id] = st
  }

  const STARTER_KEYS = STARTER_KEYS_HIST
  let teamTotal = 0

  const roster = rows.map((r) => {
    const stat = statsMap[r.player_id]
    const pts = stat ? Math.round(applyRulesHist(stat, rules) * 100) / 100 : 0
    if (STARTER_KEYS.has(r.slot)) teamTotal += pts
    return {
      player_id: r.player_id,
      slot: r.slot,
      locked_at: r.locked_at,
      nfl_players: r.nfl_players,
      // Field names match the live-roster shape so PlayerRow reads both
      // without branching. This used to be sent as `season_stats`, which it
      // never was — it is that week's line, and the misnomer is what let My
      // Team fall back to a real season aggregate and show every past week
      // identically.
      live_points: pts,
      // Derived columns the stat formatter reads but the table doesn't
      // store: fgm and fgmiss are kept split by range because they SCORE
      // differently, and return yards live in two columns. getRoster's
      // live-week path already computes these; without them here a kicker's
      // past week renders blank FGM/MISS and a returner loses his yardage,
      // while the points already reflect both.
      week_stats: stat ? {
        ...stat,
        fgm: (stat.fgm_0_39 || 0) + (stat.fgm_40_49 || 0) + (stat.fgm_50_plus || 0),
        fgmiss: (stat.fgmiss_0_39 || 0) + (stat.fgmiss_40_49 || 0) + (stat.fgmiss_50_plus || 0),
        ret_yds: (Number(stat.kr_yd) || 0) + (Number(stat.pr_yd) || 0),
      } : null,
    }
  })

  // Determine win/loss result for this week
  let matchup_result = null
  const { data: matchup } = await supabase
    .from('fantasy_matchups')
    .select('home_user_id, away_user_id, home_points, away_points, status')
    .eq('league_id', league_id)
    .eq('week', w)
    .or(`home_user_id.eq.${uid},away_user_id.eq.${uid}`)
    .single()
  if (matchup && matchup.status === 'completed') {
    const isHome = matchup.home_user_id === uid
    const myPts = isHome ? matchup.home_points : matchup.away_points
    const oppPts = isHome ? matchup.away_points : matchup.home_points
    matchup_result = myPts > oppPts ? 'win' : myPts < oppPts ? 'loss' : 'tie'
  }

  res.json({ roster, week: w, season: s, team_total: Math.round(teamTotal * 100) / 100, matchup_result })
})

export default router
