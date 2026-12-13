import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { supabase } from '../config/supabase.js'
import { getNBAPlayerPool } from '../services/nbaDfsService.js'
import { isRuledOutForGame } from '../utils/injuryComment.js'
import { fetchESPNScoreboard } from '../services/espnService.js'
import { leagueEndSportsDay } from '../utils/sportsDay.js'
import { logger } from '../utils/logger.js'
import { currentNbaSeason, lastCompletedNbaRegularSeason } from '../utils/nbaSeason.js'
import { fetchAll } from '../utils/fetchAll.js'

const router = Router()
router.use(requireAuth)

// ESPN's `/leaders` endpoint reports 3PM as a per-game AVERAGE (category
// name `3PointsMadePerGame`, displayName "Average 3-Point Field Goals
// Made"). The right total for the picker comes from each athlete's
// `/types/<2|3>/athletes/<id>/statistics/0` response which exposes the
// total separately ("3-Point Field Goals Made" without "Average" in the
// displayName). 30-min per-athlete cache keeps the call volume sane.
// Keyed by espnId AND season — two seasons are in flight at once (this one
// for the number shown, last one for the ordering), and an id-only key would
// serve whichever landed first for both.
const athleteTotalCache = new Map() // `${espnId}:${season}` -> { total, ts }
const ATHLETE_TOTAL_TTL = 30 * 60 * 1000

async function fetchAthlete3PMForType(espnId, seasonType, season) {
  const url = `https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/seasons/${season}/types/${seasonType}/athletes/${espnId}/statistics/0`
  try {
    const res = await fetch(url)
    if (!res.ok) return 0
    const data = await res.json()
    const cats = data.splits?.categories || []
    for (const cat of cats) {
      if (cat.name !== 'offensive') continue
      for (const s of cat.stats || []) {
        if (s.abbreviation === '3PM' && !(s.displayName || '').toLowerCase().includes('average')) {
          return Math.round(Number(s.value) || 0)
        }
      }
    }
    return 0
  } catch {
    return 0
  }
}

// Ranked on REGULAR-season 3PM, not postseason.
//
// This used to request type 3. That was deliberate — the format shipped
// mid-playoffs, when reg-season totals drowned out whoever was hot in May —
// and the note here said to flip it back in the offseason. It never got
// flipped, so a contest opening on the first night of a new season was
// ranking players by threes made in last season's PLAYOFFS.
//
// That is close to noise for picking. It sorts by how far a team went in
// May, not by who shoots: Julian Champagnie led the board at 61 while he and
// Jalen Brunson are level at 195 across a full season, and Anfernee Simons —
// 146 threes last year — sat at 0 among the centres because Portland missed
// the playoffs. Of the top 40 by salary, 11 showed 0.
async function fetchNbaSeason3PMTotals(espnIds, season = lastCompletedNbaRegularSeason()) {
  const result = {}
  const now = Date.now()
  const toFetch = []
  for (const id of espnIds) {
    const cached = athleteTotalCache.get(`${id}:${season}`)
    if (cached && now - cached.ts < ATHLETE_TOTAL_TTL) {
      result[id] = cached.total
    } else {
      toFetch.push(id)
    }
  }
  if (!toFetch.length) return result

  const CONCURRENCY = 6
  for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY)
    const totals = await Promise.all(batch.map((id) => fetchAthlete3PMForType(id, 2, season)))
    for (let j = 0; j < batch.length; j++) {
      const id = batch[j]
      const total = totals[j]
      result[id] = total
      athleteTotalCache.set(`${id}:${season}`, { total, ts: Date.now() })
    }
  }
  return result
}

function getWeekStart(dateStr) {
  const d = new Date(dateStr + 'T12:00:00')
  const day = d.getDay()
  const diff = day === 0 ? 6 : day - 1
  d.setDate(d.getDate() - diff)
  return d.toLocaleDateString('en-CA')
}

function getWeekEnd(weekStart) {
  const d = new Date(weekStart + 'T12:00:00')
  d.setDate(d.getDate() + 6)
  return d.toLocaleDateString('en-CA')
}

// Available NBA players for the night, sorted by last completed regular
// season's 3PM desc.
router.get('/players', async (req, res) => {
  const { date } = req.query
  if (!date) return res.status(400).json({ error: 'date required' })
  const pool = await getNBAPlayerPool(date)
  const ids = pool.map((p) => p.espn_player_id).filter(Boolean)

  // Two seasons, two jobs.
  //
  // season_threes is THIS season and is what the column shows. On opening
  // night that is 0 for everyone, which is the truth — nobody has made a
  // three yet — and it climbs as games are played.
  //
  // prior_threes is last completed season and exists to order the list. A
  // board sorted by a column that is all zeroes is just the salary order
  // wearing a different hat.
  const [current, prior] = await Promise.all([
    fetchNbaSeason3PMTotals(ids, currentNbaSeason()),
    fetchNbaSeason3PMTotals(ids, lastCompletedNbaRegularSeason()),
  ])

  const enriched = pool.map((p) => ({
    ...p,
    season_threes: current[p.espn_player_id] || 0,
    prior_threes: prior[p.espn_player_id] || 0,
  }))

  // Current season first, last season as the tiebreak. That needs no
  // cutover date and no second change later: today every current total is
  // 0, so the order is last season's outright; as the season fills in, real
  // totals separate players and last season only settles ties. It decays
  // out of the ranking on its own.
  enriched.sort((a, b) =>
    b.season_threes - a.season_threes
    || b.prior_threes - a.prior_threes
    || b.salary - a.salary)
  res.json(enriched)
})

// Map team abbreviation -> live game state for the picks panel.
async function buildNbaGameStateByTeam(date) {
  try {
    const events = await fetchESPNScoreboard('basketball_nba')
    const map = {}
    for (const e of events) {
      if (!e.startsAt) continue
      const eventDate = new Date(e.startsAt).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      if (eventDate !== date) continue
      const entry = {
        state: e.state,
        period: e.period,
        startsAt: e.startsAt,
        homeAbbrev: e.homeAbbrev,
        awayAbbrev: e.awayAbbrev,
      }
      if (e.homeAbbrev) map[e.homeAbbrev] = entry
      if (e.awayAbbrev) map[e.awayAbbrev] = entry
    }
    return map
  } catch (err) {
    logger.error({ err }, 'Failed to fetch NBA scoreboard for 3-Point picks')
    return {}
  }
}

router.get('/picks', async (req, res) => {
  const { league_id, date } = req.query
  if (!league_id || !date) return res.status(400).json({ error: 'league_id and date required' })

  const { data } = await supabase
    .from('three_point_picks')
    .select('*')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .eq('game_date', date)

  const picks = data || []
  const stateByTeam = await buildNbaGameStateByTeam(date)
  const espnIds = [...new Set(picks.map((p) => p.espn_player_id).filter(Boolean))]
  // Same promotion the pool does (see getNBAPlayerPool): a player ESPN ruled
  // out of this game reads as Out on the badge even while the roster feed
  // still calls him Day-To-Day.
  const injuryByEspnId = {}
  if (espnIds.length) {
    const { data: salaryRows } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, injury_status, injury_detail')
      .eq('game_date', date)
      .in('espn_player_id', espnIds)
    for (const r of salaryRows || []) {
      injuryByEspnId[r.espn_player_id] = r.injury_status === 'Out' || isRuledOutForGame(r.injury_detail, date)
        ? 'Out'
        : r.injury_status
    }
  }
  const enriched = picks.map((p) => {
    const g = stateByTeam[(p.team || '').toUpperCase()]
    return {
      ...p,
      game_state: g?.state || null,
      game_period: g?.period || null,
      game_starts_at: g?.startsAt || null,
      injury_status: injuryByEspnId[p.espn_player_id] || null,
    }
  })

  res.json(enriched)
})

// Players that are "exhausted" for the rest of this week given the
// league's pick_reuse setting. Used by the View to gray those players
// out in the available list. Returns [] for unlimited reuse since
// no player is ever exhausted.
router.get('/used', async (req, res) => {
  const { league_id, date } = req.query
  if (!league_id || !date) return res.status(400).json({ error: 'league_id and date required' })

  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('pick_reuse')
    .eq('league_id', league_id)
    .maybeSingle()
  const reuseMode = settings?.pick_reuse || 'weekly'
  if (reuseMode === 'unlimited') return res.json([])

  // Once-per-week: any player picked on another day this week is
  // exhausted (today's picks are excluded since they're replaceable).
  const weekStart = getWeekStart(date)
  const weekEnd = getWeekEnd(weekStart)
  const { data } = await supabase
    .from('three_point_picks')
    .select('espn_player_id, player_name')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .gte('game_date', weekStart)
    .lte('game_date', weekEnd)
    .neq('game_date', date)

  const seen = new Set()
  const uniq = []
  for (const p of (data || [])) {
    if (seen.has(p.espn_player_id)) continue
    seen.add(p.espn_player_id)
    uniq.push(p)
  }
  res.json(uniq)
})

// Submit picks (up to 3 per night). Reuse rule comes from
// fantasy_settings.pick_reuse: 'weekly' (default, blocks players already
// used this Mon-Sun) or 'unlimited' (no reuse restriction).
router.post('/picks', async (req, res) => {
  const { league_id, date, players } = req.body
  if (!league_id || !date || !players?.length) {
    return res.status(400).json({ error: 'league_id, date, and players required' })
  }
  if (players.length > 3) {
    return res.status(400).json({ error: 'Maximum 3 picks per night' })
  }

  const { data: member } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .maybeSingle()

  if (!member) return res.status(403).json({ error: 'Not a member of this league' })

  // Reject picks past league end date — belt-and-suspenders against a stale
  // client. PT-anchored.
  const { data: leagueRow } = await supabase
    .from('leagues')
    .select('ends_at')
    .eq('id', league_id)
    .maybeSingle()
  const leagueEnd = leagueEndSportsDay(leagueRow?.ends_at)
  if (leagueEnd && date > leagueEnd) {
    return res.status(400).json({ error: 'This league has ended' })
  }

  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('pick_reuse')
    .eq('league_id', league_id)
    .maybeSingle()

  const reuseMode = settings?.pick_reuse || 'weekly'

  // Anything that isn't 'unlimited' is enforced as once-per-week, matching
  // what /used already grays out. Testing for the literal 'weekly' meant an
  // unexpected value (a legacy 'season', or a numeric the schema allows but
  // this format's UI never offers) silently enforced NOTHING while /used
  // still showed players as exhausted — graying without blocking.
  if (reuseMode !== 'unlimited') {
    // Check picks the user already made on OTHER days this week. The
    // current day is excluded because we're about to replace it — a
    // player kept across an edit must not be flagged as 'already used'.
    const weekStart = getWeekStart(date)
    const weekEnd = getWeekEnd(weekStart)
    const { data: priorPicks } = await supabase
      .from('three_point_picks')
      .select('espn_player_id, player_name')
      .eq('league_id', league_id)
      .eq('user_id', req.user.id)
      .gte('game_date', weekStart)
      .lte('game_date', weekEnd)
      .neq('game_date', date)

    const usedIds = new Set((priorPicks || []).map((p) => p.espn_player_id))
    for (const p of players) {
      if (usedIds.has(p.espn_player_id)) {
        return res.status(400).json({ error: `${p.player_name} was already used this week` })
      }
    }
  }

  // Diff existing picks against new picks instead of delete-all-reinsert —
  // wiping a row for a kept player and re-inserting a fresh row briefly resets
  // its accumulated stats (threes_made / points) to 0 until the next scoring
  // sync, which is a jarring UX flash for live games.
  const { data: existingPicks } = await supabase
    .from('three_point_picks')
    .select('id, espn_player_id')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .eq('game_date', date)

  const newIds = new Set(players.map((p) => p.espn_player_id))
  const existingIds = new Set((existingPicks || []).map((p) => p.espn_player_id))
  const toDeleteIds = (existingPicks || [])
    .filter((p) => !newIds.has(p.espn_player_id))
    .map((p) => p.id)
  const toInsert = players
    .filter((p) => !existingIds.has(p.espn_player_id))
    .map((p) => ({
      league_id,
      user_id: req.user.id,
      game_date: date,
      season: 2026,
      player_name: p.player_name,
      espn_player_id: p.espn_player_id,
      team: p.team,
      headshot_url: p.headshot_url,
    }))

  if (toDeleteIds.length) {
    await supabase.from('three_point_picks').delete().in('id', toDeleteIds)
  }
  if (toInsert.length) {
    const { error: pickErr } = await supabase.from('three_point_picks').insert(toInsert)
    if (pickErr) throw pickErr
  }

  res.json({ submitted: players.length })
})

router.get('/standings', async (req, res) => {
  const { league_id } = req.query
  if (!league_id) return res.status(400).json({ error: 'league_id required' })

  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', league_id)

  if (!members?.length) return res.json({ standings: [] })

  const allMemberIds = members.map((m) => m.user_id)

  // Paged. This is the only query in the contest with no upper bound: it
  // spans every member and every game date, so it grows all season. The
  // league "Shooters Shoot" crossed 1,000 rows and the standings silently
  // lost the overflow — and because the sort is game_date DESCENDING, the
  // rows that fell off were the EARLIEST ones.
  //
  // That makes a season total go DOWN as the season goes on. Every player's
  // count was understated (daluzosaurus showed 393 against a true 422) and
  // the LEADERBOARD ORDER was wrong, because the undercount differs per
  // player. It looks like a stat correction, not a bug.
  //
  // .order('id') is the tiebreaker that makes paging safe: game_date is not
  // unique, and without a unique final sort key rows shift between pages and
  // get skipped or double-counted.
  const picks = await fetchAll(
    supabase
      .from('three_point_picks')
      .select('user_id, player_name, team, headshot_url, made_threes, game_date, espn_player_id')
      .eq('league_id', league_id)
      .order('game_date', { ascending: false })
      .order('id', { ascending: true }),
  )

  // ET is the source of truth for US sports calendar dates — server runs in UTC
  // on Render so naive ambient-TZ would roll over at 8pm ET and miss today.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const stateByTeam = await buildNbaGameStateByTeam(today)

  // Pull today's injury statuses so the standings UI can flag picked-but-out players.
  const todayEspnIds = [...new Set((picks || []).filter((p) => p.game_date === today).map((p) => p.espn_player_id).filter(Boolean))]
  const injuryByEspnId = {}
  if (todayEspnIds.length) {
    const { data: salaryRows } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, injury_status, injury_detail')
      .eq('game_date', today)
      .in('espn_player_id', todayEspnIds)
    for (const r of salaryRows || []) {
      injuryByEspnId[r.espn_player_id] = r.injury_status === 'Out' || isRuledOutForGame(r.injury_detail, today)
        ? 'Out'
        : r.injury_status
    }
  }

  const now = Date.now()
  const userMap = {}
  for (const uid of allMemberIds) userMap[uid] = { totalThrees: 0, picks: [] }
  for (const p of (picks || [])) {
    if (!userMap[p.user_id]) userMap[p.user_id] = { totalThrees: 0, picks: [] }
    userMap[p.user_id].totalThrees += p.made_threes || 0
    const isToday = p.game_date === today
    const g = isToday ? stateByTeam[(p.team || '').toUpperCase()] : null
    const isLive = !isToday || g?.state === 'in' || g?.state === 'post' ||
      (g?.startsAt && new Date(g.startsAt).getTime() <= now)
    const hideFromOpponent = !isLive && p.user_id !== req.user.id
    userMap[p.user_id].picks.push({
      player_name: hideFromOpponent ? null : p.player_name,
      team: hideFromOpponent ? null : p.team,
      headshot_url: hideFromOpponent ? null : p.headshot_url,
      made_threes: p.made_threes || 0,
      game_date: p.game_date,
      game_state: hideFromOpponent ? null : (g?.state || null),
      game_period: hideFromOpponent ? null : (g?.period || null),
      game_starts_at: hideFromOpponent ? null : (g?.startsAt || null),
      injury_status: hideFromOpponent ? null : (isToday ? (injuryByEspnId[p.espn_player_id] || null) : null),
      hidden: hideFromOpponent,
    })
  }

  const userIds = Object.keys(userMap)
  const { data: users } = await supabase
    .from('users')
    .select('id, username, display_name, avatar_url, avatar_emoji')
    .in('id', userIds)

  const standings = userIds.map((uid) => ({
    user: users?.find((u) => u.id === uid) || { id: uid },
    ...userMap[uid],
  }))
    .sort((a, b) => b.totalThrees - a.totalThrees)
    .map((s, i) => ({ ...s, rank: i + 1 }))

  res.json({ standings })
})

export default router
