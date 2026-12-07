import { Router } from 'express'
import { supabase } from '../config/supabase.js'
import { requireAuth } from '../middleware/auth.js'
import { logger } from '../utils/logger.js'
import { expandSportFamily, rollupSportKey } from '../utils/nflFamily.js'
import { attachNcaafRanks } from '../utils/attachNcaafRanks.js'
import { dropUnconfirmedGames } from '../utils/unconfirmedGames.js'

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'
const ESPN_PATHS = {
  basketball_nba: 'basketball/nba',
  basketball_ncaab: 'basketball/mens-college-basketball',
  basketball_wnba: 'basketball/wnba',
  americanfootball_nfl: 'football/nfl',
  americanfootball_ncaaf: 'football/college-football',
  baseball_mlb: 'baseball/mlb',
  icehockey_nhl: 'hockey/nhl',
  soccer_usa_mls: 'soccer/usa.1',
  americanfootball_ufl: 'football/ufl',
}

const router = Router()

router.get('/', requireAuth, async (req, res) => {
  const { sport, status, days } = req.query

  let query = supabase
    .from('games')
    .select('*, sports!inner(key, name)')
    .order('starts_at', { ascending: true })

  if (sport) {
    // NFL rolls up regular + preseason so the picks board's NFL chip
    // surfaces both under one tab.
    const keys = expandSportFamily(sport)
    query = keys.length === 1 ? query.eq('sports.key', keys[0]) : query.in('sports.key', keys)
  }
  if (status) {
    query = query.eq('status', status)
  }
  if (days) {
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() + Number(days))
    query = query.lte('starts_at', cutoff.toISOString())
  }

  const { data, error } = await query
  if (error) throw error

  // Drop conditional playoff games — the feed lists every possible opponent
  // for an undecided matchup at the same kickoff, which reads as a schedule
  // on the Picks board and invites picks on games that may never be played.
  const games = dropUnconfirmedGames(data)
  if (games.length !== data.length) {
    logger.info(
      { sport: sport || 'all', dropped: data.length - games.length },
      'Hid conditional games with an undecided matchup',
    )
  }

  // NCAAF rows carry AP ranks so the Picks board can badge and sort marquee
  // matchups. Previously only /scores/strip attached these, which left the
  // Picks page's rank-based sort reading 26+26 for every game.
  await attachNcaafRanks(games)

  res.json(games)
})

router.get('/active-sports', requireAuth, async (req, res) => {
  // Match the picks page's day-picker window exactly: only count games whose
  // ET calendar day is today, tomorrow, or the day after. A rolling 72-hour
  // cutoff doesn't work — at 11pm ET it includes day-offset-3 games (e.g.
  // WNBA games at 7:30pm ET three days out) that the picks day-picker
  // can't actually reach. Result: tab appears tappable but list is empty.
  const tz = 'America/New_York'
  const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d)
  const now = new Date()
  const validDays = new Set([
    dayKey(now),
    dayKey(new Date(now.getTime() + 24 * 60 * 60 * 1000)),
    dayKey(new Date(now.getTime() + 48 * 60 * 60 * 1000)),
  ])
  // Pull a slightly wider rolling window from the DB (4 days), then filter
  // by ET calendar day in JS. Cheap — active-sports counts are small.
  const sqlCutoff = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000)

  // home_team / away_team / status are selected only so conditional games can
  // be filtered out below — this endpoint otherwise just counts.
  const { data: rawData, error } = await supabase
    .from('games')
    .select('sport_id, sports!inner(key, name), starts_at, home_team, away_team, status')
    .eq('status', 'upcoming')
    .lte('starts_at', sqlCutoff.toISOString())

  if (error) throw error

  // Same filter the games list applies. Without it a day whose only games are
  // undecided playoff branches would light up a sport chip that opens to an
  // empty list — exactly the failure the ET day-window comment above describes.
  const data = dropUnconfirmedGames(rawData)

  const counts = {}
  for (const game of data) {
    const gameDay = dayKey(new Date(game.starts_at))
    if (!validDays.has(gameDay)) continue
    // Preseason rolls up under the regular NFL tab. Never surface a
    // separate "NFL Preseason" chip — the client has no rendering path
    // for it and it would require an App Store build to add one.
    const key = rollupSportKey(game.sports.key)
    const name = key === game.sports.key ? game.sports.name : 'NFL'
    if (!counts[key]) {
      counts[key] = { key, name, count: 0 }
    }
    counts[key].count++
  }

  res.json(Object.values(counts))
})

// Enriched game intel from ESPN — team records, recent form, probable pitchers (MLB)
router.get('/:id/intel', requireAuth, async (req, res) => {
  const { data: game, error } = await supabase
    .from('games')
    .select('*, sports(key, name)')
    .eq('id', req.params.id)
    .single()

  if (error || !game) return res.status(404).json({ error: 'Game not found' })

  const sportKey = game.sports?.key
  const espnPath = ESPN_PATHS[sportKey]
  if (!espnPath) return res.json({ game })

  try {
    // Fetch scoreboard for the game's date (use ET to avoid UTC date shift)
    const gameDate = new Date(game.starts_at)
    const etDate = new Date(gameDate.toLocaleString('en-US', { timeZone: 'America/New_York' }))
    const dateStr = `${etDate.getFullYear()}${String(etDate.getMonth() + 1).padStart(2, '0')}${String(etDate.getDate()).padStart(2, '0')}`
    const url = `${ESPN_BASE}/${espnPath}/scoreboard?dates=${dateStr}`
    const espnRes = await fetch(url)
    if (!espnRes.ok) return res.json({ game })
    const espnData = await espnRes.json()

    // Match our game to an ESPN event
    const normalize = (name) => name.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim()
    const matchTeam = (a, b) => {
      const an = normalize(a)
      const bn = normalize(b)
      if (an === bn || an.includes(bn) || bn.includes(an)) return true
      const al = an.split(/\s+/).pop()
      const bl = bn.split(/\s+/).pop()
      return al.length > 2 && al === bl
    }

    const espnEvent = (espnData.events || []).find((ev) => {
      const comp = ev.competitions?.[0]
      if (!comp) return false
      const home = comp.competitors?.find((c) => c.homeAway === 'home')
      const away = comp.competitors?.find((c) => c.homeAway === 'away')
      return home && away && matchTeam(home.team?.displayName || '', game.home_team) && matchTeam(away.team?.displayName || '', game.away_team)
    })

    if (!espnEvent) return res.json({ game })

    const comp = espnEvent.competitions[0]
    const home = comp.competitors.find((c) => c.homeAway === 'home')
    const away = comp.competitors.find((c) => c.homeAway === 'away')

    // Team records
    const homeRecord = home.records?.find((r) => r.name === 'overall' || r.type === 'total')?.summary || home.records?.[0]?.summary || null
    const awayRecord = away.records?.find((r) => r.name === 'overall' || r.type === 'total')?.summary || away.records?.[0]?.summary || null

    // Recent form (last 10)
    const homeLast10 = home.records?.find((r) => r.name === 'Last Ten Games' || r.name === 'last10')?.summary || null
    const awayLast10 = away.records?.find((r) => r.name === 'Last Ten Games' || r.name === 'last10')?.summary || null

    // Probable pitchers (MLB) — from competitor.probables
    let homePitcher = null
    let awayPitcher = null
    if (sportKey === 'baseball_mlb') {
      const extractPitcher = (competitor) => {
        const prob = competitor.probables?.find((p) => p.abbreviation === 'SP')
        if (!prob?.athlete) return null
        return {
          name: prob.athlete.displayName,
          headshot: prob.athlete.headshot || null,
          record: prob.record || null,
          stats: prob.statistics?.length
            ? prob.statistics.map((s) => `${s.abbreviation}: ${s.displayValue}`).join(', ')
            : null,
        }
      }
      homePitcher = extractPitcher(home)
      awayPitcher = extractPitcher(away)
    }

    res.json({
      game,
      homeRecord,
      awayRecord,
      homeLast10,
      awayLast10,
      homePitcher,
      awayPitcher,
    })
  } catch (err) {
    logger.warn({ err: err.message, gameId: game.id }, 'Failed to fetch game intel from ESPN')
    res.json({ game })
  }
})

router.get('/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('games')
    .select('*, sports(key, name)')
    .eq('id', req.params.id)
    .single()

  if (error || !data) {
    return res.status(404).json({ error: 'Game not found' })
  }

  res.json(data)
})

export default router
