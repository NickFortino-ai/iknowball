import { logger } from '../utils/logger.js'
import { stripAccents } from '../utils/name.js'

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'

// Map our sport keys to ESPN's {sport}/{league} path + optional query params
const SPORT_TO_ESPN = {
  americanfootball_nfl: { path: 'football/nfl' },
  // Preseason lives at the same ESPN path — ESPN's scoreboard returns
  // whatever games are on the given date, regardless of seasontype.
  americanfootball_nfl_preseason: { path: 'football/nfl' },
  americanfootball_ncaaf: { path: 'football/college-football', params: 'groups=80&limit=500' },
  basketball_nba: { path: 'basketball/nba' },
  basketball_ncaab: { path: 'basketball/mens-college-basketball', params: 'groups=50&limit=500' },
  basketball_wncaab: { path: 'basketball/womens-college-basketball', params: 'groups=50&limit=500' },
  basketball_wnba: { path: 'basketball/wnba' },
  baseball_mlb: { path: 'baseball/mlb' },
  icehockey_nhl: { path: 'hockey/nhl' },
  soccer_usa_mls: { path: 'soccer/usa.1' },
  soccer_world_cup: { path: 'soccer/fifa.world' },
  americanfootball_ufl: { path: 'football/ufl' },
}

function normalizeTeamName(name) {
  // Expand common soccer suffixes so "FC" ↔ "Football Club" doesn't
  // block otherwise-obvious matches ("Los Angeles FC" vs
  // "Los Angeles Football Club").
  const expanded = name
    .replace(/\bF\.?C\.?\b/gi, 'football club')
    .replace(/\bS\.?C\.?\b/gi, 'sporting club')
    .replace(/\bC\.?F\.?\b/gi, 'club de futbol')
  return expanded.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim()
}

function initialsOf(normalized) {
  return normalized.split(/\s+/).map((w) => w[0]).join('')
}

function teamsMatch(espnName, dbName) {
  const a = normalizeTeamName(espnName)
  const b = normalizeTeamName(dbName)
  // Exact match
  if (a === b) return true
  // One contains the other (e.g. "Los Angeles Lakers" vs "Lakers")
  if (a.includes(b) || b.includes(a)) return true
  // Last word match (team nickname) — e.g. "LA Lakers" vs "Los Angeles Lakers"
  const aLast = a.split(/\s+/).pop()
  const bLast = b.split(/\s+/).pop()
  if (aLast.length > 2 && aLast === bLast) return true
  // Suffix match — e.g. "Lopes" vs "Antelopes", "Jacks" vs "Lumberjacks"
  if (aLast.length > 2 && bLast.length > 2 && (aLast.endsWith(bLast) || bLast.endsWith(aLast))) return true
  // Initials of the longer name equal the shorter — e.g. ESPN
  // "LAFC" matches DB "Los Angeles Football Club" (initials 'lafc').
  const longer = a.length >= b.length ? a : b
  const shorter = a.length >= b.length ? b : a
  if (shorter.length >= 3 && !shorter.includes(' ')) {
    if (initialsOf(longer) === shorter) return true
  }
  return false
}

export async function fetchESPNScoreboard(sportKey, date = null) {
  const sport = SPORT_TO_ESPN[sportKey]
  if (!sport) return []

  const params = []
  if (sport.params) params.push(sport.params)
  if (date) params.push(`dates=${date}`)
  const qs = params.length ? `?${params.join('&')}` : ''
  const url = `${ESPN_BASE}/${sport.path}/scoreboard${qs}`

  let data
  try {
    const res = await fetch(url)
    if (!res.ok) {
      logger.warn({ sportKey, status: res.status }, 'ESPN scoreboard request failed')
      return []
    }
    data = await res.json()
  } catch (err) {
    logger.error({ err, sportKey }, 'ESPN scoreboard fetch error')
    return []
  }

  const events = data.events || []
  return events.map((event) => {
    const competition = event.competitions?.[0]
    if (!competition) return null

    const homeComp = competition.competitors?.find((c) => c.homeAway === 'home')
    const awayComp = competition.competitors?.find((c) => c.homeAway === 'away')
    if (!homeComp || !awayComp) return null

    const status = competition.status || event.status
    const statusType = status?.type?.name
    const liveStatuses = ['STATUS_IN_PROGRESS', 'STATUS_END_PERIOD', 'STATUS_FIRST_HALF', 'STATUS_SECOND_HALF', 'STATUS_HALFTIME', 'STATUS_OVERTIME']
    const finalStatuses = ['STATUS_FINAL', 'STATUS_FULL_TIME']
    const postponedStatuses = ['STATUS_POSTPONED', 'STATUS_CANCELED', 'STATUS_SUSPENDED', 'STATUS_RAIN_DELAY']
    const state = liveStatuses.includes(statusType) ? 'in'
      : finalStatuses.includes(statusType) ? 'post'
      : postponedStatuses.includes(statusType) ? 'postponed'
      : 'pre'

    // For baseball, use shortDetail (e.g. "Top 5th") as period instead of raw inning number
    const shortDetail = status?.type?.shortDetail || null
    const isBaseball = sport.path.includes('baseball')
    const period = isBaseball && shortDetail ? shortDetail : (status?.period ? String(status.period) : null)
    const clock = isBaseball ? null : (status?.displayClock || null)

    return {
      homeTeam: homeComp.team?.displayName || homeComp.team?.name || '',
      awayTeam: awayComp.team?.displayName || awayComp.team?.name || '',
      homeAbbrev: (homeComp.team?.abbreviation || '').toUpperCase(),
      awayAbbrev: (awayComp.team?.abbreviation || '').toUpperCase(),
      homeScore: parseInt(homeComp.score || '0', 10),
      awayScore: parseInt(awayComp.score || '0', 10),
      // Explicit winner flags from ESPN. For soccer knockouts that go to
      // a penalty shootout, regulation score is tied (e.g., 1-1) but ESPN
      // still marks the advancing team's competitor with `winner: true`.
      // Downstream uses this as a tiebreaker when scores are equal.
      homeWinner: homeComp.winner === true,
      awayWinner: awayComp.winner === true,
      period,
      clock,
      state,
      // ISO start time so we can disambiguate doubleheaders. Falls back to
      // date if the API doesn't include time (rare).
      startsAt: event.date || competition.date || null,
      // ESPN's own event id. Lets a caller resolve many games from ONE
      // scoreboard fetch instead of calling findESPNEventId per game, which
      // re-downloads the whole scoreboard each time — for NCAAF that is
      // groups=80&limit=500, hundreds of games, twice per lookup.
      espnId: event.id ? String(event.id) : null,
    }
  }).filter(Boolean)
}

/**
 * Match an ESPN event to one of our game rows. Team names must match AND
 * — for sports that play doubleheaders or back-to-back same-day games —
 * the start times must be within ±4 hours. Without the time check we'd
 * non-deterministically match an MLB doubleheader's first game to game 2's
 * row (or vice-versa) when both events were returned by the same scoreboard
 * fetch, finalizing parlay legs based on the wrong result.
 */
function startsCloseEnough(espnEvent, game) {
  // If either side lacks a start time, fall back to team-only match.
  if (!espnEvent.startsAt || !game.starts_at) return true
  const diffMs = Math.abs(new Date(espnEvent.startsAt).getTime() - new Date(game.starts_at).getTime())
  // ±4 hours covers normal start-time slop (rain delays, schedule shifts)
  // while excluding the second game of a doubleheader, which is typically
  // 5+ hours after the first.
  return diffMs < 4 * 60 * 60 * 1000
}

export function matchESPNToGame(espnEvent, game) {
  const teamsOk = teamsMatch(espnEvent.homeTeam, game.home_team) && teamsMatch(espnEvent.awayTeam, game.away_team)
  if (!teamsOk) return false
  return startsCloseEnough(espnEvent, game)
}

// Same two teams, but with the sides reversed from how we store them.
function matchESPNToGameSwapped(espnEvent, game) {
  const teamsOk = teamsMatch(espnEvent.homeTeam, game.away_team) && teamsMatch(espnEvent.awayTeam, game.home_team)
  if (!teamsOk) return false
  return startsCloseEnough(espnEvent, game)
}

// Every field that depends on which side a team is on, flipped together.
//
// This exists as one function on purpose. The fields are easy to flip
// individually and catastrophic to flip incompletely: homeScore/awayScore
// drive live_home_score/live_away_score AND the derived `winner`, which
// settles survivor picks, bracket matchups, league picks and parlay legs.
// Reversing the labels without reversing the scores is strictly worse than
// not matching at all — it would settle the wrong team as the winner, with
// no error anywhere.
export function swapESPNEventSides(espnEvent) {
  return {
    ...espnEvent,
    homeTeam: espnEvent.awayTeam,
    awayTeam: espnEvent.homeTeam,
    homeAbbrev: espnEvent.awayAbbrev,
    awayAbbrev: espnEvent.homeAbbrev,
    homeScore: espnEvent.awayScore,
    awayScore: espnEvent.homeScore,
    homeWinner: espnEvent.awayWinner,
    awayWinner: espnEvent.homeWinner,
    // Marker so callers can log that the sources disagreed. Nothing
    // branches on it; period, clock, state, startsAt and espnId are
    // side-independent and pass through untouched.
    _sidesSwapped: true,
  }
}

/**
 * Find the ESPN event for one of our games, tolerating a home/away
 * disagreement between sources.
 *
 * WHY: on a NEUTRAL-SITE game the "home" team is a nominal designation and
 * the odds feed and ESPN can pick opposite sides. Army vs Navy on
 * 2026-12-12 was stored as Army @ Navy from the odds feed and reported as
 * Navy @ Army by ESPN. A strict orientation match found nothing, so the row
 * flipped to 'live' at kickoff and then sat there with null scores, a null
 * period and a null clock for two hours — and would never have finalized
 * from this path, leaving the survivor picks riding on it unsettled.
 *
 * Exact orientation always wins. The swapped pass only runs when nothing
 * matched exactly, and only accepts a UNIQUE candidate, so a split
 * doubleheader where the teams genuinely trade home and away can never
 * silently bind to the wrong game. Candidates are de-duplicated first
 * because callers merge the dated and default scoreboards, which means the
 * same event usually appears twice.
 */
export function findESPNMatchForGame(espnEvents, game) {
  const events = espnEvents || []

  const exact = events.find((e) => matchESPNToGame(e, game))
  if (exact) return exact

  const seen = new Set()
  const swapped = []
  for (const e of events) {
    if (!matchESPNToGameSwapped(e, game)) continue
    const key = e.espnId || `${e.homeTeam}|${e.awayTeam}|${e.startsAt}`
    if (seen.has(key)) continue
    seen.add(key)
    swapped.push(e)
  }
  if (swapped.length === 1) return swapESPNEventSides(swapped[0])

  return null
}

// Team abbreviations for ESPN roster API
const SPORT_TEAMS = {
  'basketball/nba': [
    'atl', 'bos', 'bkn', 'cha', 'chi', 'cle', 'dal', 'den', 'det', 'gs',
    'hou', 'ind', 'lac', 'lal', 'mem', 'mia', 'mil', 'min', 'no', 'ny',
    'okc', 'orl', 'phi', 'phx', 'por', 'sac', 'sa', 'tor', 'uta', 'wsh',
  ],
  'baseball/mlb': [
    'ari', 'atl', 'bal', 'bos', 'chc', 'chw', 'cin', 'cle', 'col', 'det',
    'hou', 'kc', 'laa', 'lad', 'mia', 'mil', 'min', 'nym', 'nyy',
    // 2025 rebrand: dropped 'Oakland', now just 'Athletics'. ESPN's
    // roster URL flipped from /teams/oak to /teams/ath. Keep both so
    // whichever ESPN accepts fills the cache; the other 404s silently.
    'oak', 'ath',
    'phi', 'pit', 'sd', 'sf', 'sea', 'stl', 'tb', 'tex', 'tor', 'wsh',
  ],
  // WNBA — keyed by ESPN team IDs (from espnTeamMap.js) rather than
  // abbreviations because the two expansion teams (Portland Fire, Toronto
  // Tempo) have non-obvious ESPN IDs and using IDs guarantees roster URL
  // resolution. Order matches espnTeamMap.basketball_wnba.
  'basketball/wnba': [
    '20', '19', '18', '3', '129689', '5', '17', '6', '8', '9',
    '11', '132052', '14', '131935', '16',
  ],
}

// In-memory cache of player name → headshot URL, keyed by sport
const playerHeadshotCaches = {}
const cacheLastRefreshedTimes = {}

function normalizePlayerName(name) {
  // Strip accents FIRST so "Jovana Nogić" → "Jovana Nogic" before the
  // a-z filter (which would otherwise drop "ć" entirely and leave
  // "jovana nogi", silently missing the lookup against the
  // ASCII-spelled version of the same player). Then lowercase, strip
  // punctuation (periods in "T.D.", apostrophes in "D'Angelo"), and
  // collapse whitespace.
  return stripAccents(name || '').toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim()
}

export async function refreshPlayerHeadshotCache(sportPath = 'basketball/nba') {
  const now = Date.now()
  const lastRefreshed = cacheLastRefreshedTimes[sportPath] || 0
  const existingCache = playerHeadshotCaches[sportPath] || {}

  // Only refresh every 24 hours
  if (now - lastRefreshed < 24 * 60 * 60 * 1000 && Object.keys(existingCache).length > 0) {
    return existingCache
  }

  const teams = SPORT_TEAMS[sportPath]
  if (!teams) return existingCache

  const cache = {}
  for (const team of teams) {
    try {
      const url = `${ESPN_BASE}/${sportPath}/teams/${team}/roster`
      const res = await fetch(url)
      if (!res.ok) continue
      const data = await res.json()
      for (const entry of (data.athletes || [])) {
        // ESPN returns flat athletes for NBA, nested position groups for MLB
        const athletes = entry.items ? entry.items : [entry]
        for (const athlete of athletes) {
          const name = athlete.displayName || athlete.fullName
          if (name && athlete.headshot?.href) {
            cache[normalizePlayerName(name)] = athlete.headshot.href
          }
        }
      }
    } catch (err) {
      logger.warn({ sport: sportPath, team, err: err.message }, 'Failed to fetch ESPN roster for headshots')
    }
  }

  playerHeadshotCaches[sportPath] = cache
  cacheLastRefreshedTimes[sportPath] = now
  logger.info({ sport: sportPath, players: Object.keys(cache).length }, 'Refreshed player headshot cache')
  return cache
}

export function getPlayerHeadshotUrl(playerName, sportPath = 'basketball/nba') {
  const normalized = normalizePlayerName(playerName)
  return playerHeadshotCaches[sportPath]?.[normalized] || null
}

/**
 * Fetch the ESPN event ID for a game by matching teams + start time against
 * the ESPN scoreboard for that date.
 */
export async function findESPNEventId(sportKey, homeTeam, awayTeam, startsAt) {
  const sport = SPORT_TO_ESPN[sportKey]
  if (!sport) return null

  const gameDate = new Date(startsAt)

  // Try the game's UTC date and the previous day (late-night games in US timezones
  // can land on the next UTC day but ESPN lists them under the US calendar date)
  const datesToTry = [
    gameDate,
    new Date(gameDate.getTime() - 24 * 60 * 60 * 1000),
  ]

  for (const d of datesToTry) {
    const dateStr = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`

    const params = []
    if (sport.params) params.push(sport.params)
    params.push(`dates=${dateStr}`)
    const qs = `?${params.join('&')}`
    const url = `${ESPN_BASE}/${sport.path}/scoreboard${qs}`

    try {
      const res = await fetch(url)
      if (!res.ok) continue
      const data = await res.json()

      for (const event of data.events || []) {
        const comp = event.competitions?.[0]
        if (!comp) continue
        const home = comp.competitors?.find((c) => c.homeAway === 'home')
        const away = comp.competitors?.find((c) => c.homeAway === 'away')
        if (!home || !away) continue

        const homeName = home.team?.displayName || home.team?.name || ''
        const awayName = away.team?.displayName || away.team?.name || ''
        if (teamsMatch(homeName, homeTeam) && teamsMatch(awayName, awayTeam)) {
          // Time proximity check for doubleheaders
          if (event.date && startsAt) {
            const diff = Math.abs(new Date(event.date).getTime() - gameDate.getTime())
            if (diff > 4 * 60 * 60 * 1000) continue
          }
          return event.id
        }
      }
    } catch (err) {
      logger.warn({ err: err.message, sportKey, dateStr }, 'Failed to find ESPN event ID')
    }
  }
  logger.info({ sportKey, homeTeam, awayTeam, startsAt }, 'Could not find ESPN event ID for game')
  return null
}

/**
 * Fetch the leading scorer per team from an ESPN game summary.
 * Returns: [{ team, playerName, points, headshotUrl }, ...]
 */
const FOOTBALL_SPORT_KEYS = new Set([
  'americanfootball_nfl',
  'americanfootball_ncaaf',
  'americanfootball_ufl',
])

// Pull top passer / rusher / receiver / tackler per team from a football
// box score. Each ESPN football team's `statistics` array contains separate
// groups (passing, rushing, receiving, defensive, fumbles, …). We pick the
// leader in each of the four groups and format a human stat_line.
function extractFootballTopPerformers(boxscore) {
  const results = []
  const OFFENSIVE = ['passing', 'rushing', 'receiving']
  for (const teamBox of boxscore.players || []) {
    const teamName = teamBox.team?.displayName || teamBox.team?.name || ''
    for (const stats of teamBox.statistics || []) {
      const name = (stats?.name || '').toLowerCase()
      if (!stats.athletes?.length) continue
      const labels = stats.labels || []

      if (OFFENSIVE.includes(name)) {
        const ydsIdx = labels.indexOf('YDS')
        const tdIdx = labels.indexOf('TD')
        const recIdx = labels.indexOf('REC')
        if (ydsIdx < 0) continue

        let top = null
        let topYds = -1
        for (const athlete of stats.athletes) {
          const aStats = athlete.stats || []
          const yds = parseInt(aStats[ydsIdx] || '0', 10) || 0
          if (yds <= topYds) continue
          topYds = yds
          const td = tdIdx >= 0 ? (parseInt(aStats[tdIdx] || '0', 10) || 0) : 0
          const rec = recIdx >= 0 ? (parseInt(aStats[recIdx] || '0', 10) || 0) : 0
          let statLine
          if (name === 'receiving') {
            statLine = `${rec} rec, ${yds} yds${td > 0 ? `, ${td} TD` : ''}`
          } else {
            statLine = `${yds} yds${td > 0 ? `, ${td} TD` : ''}`
          }
          top = {
            team: teamName,
            playerName: athlete.athlete?.displayName || '',
            points: yds,
            headshotUrl: athlete.athlete?.headshot?.href || null,
            category: name,
            statLine,
          }
        }
        if (top && topYds > 0) results.push(top)
        continue
      }

      if (name === 'defensive') {
        // ESPN's defensive group typically labels total tackles 'TOT'
        // (solo + assists) and breaks out 'SOLO', 'SACKS', 'TFL'. We
        // sort by TOT and fall back to SOLO when TOT isn't exposed.
        const totIdx = labels.indexOf('TOT')
        const soloIdx = labels.indexOf('SOLO')
        const sacksIdx = labels.indexOf('SACKS')
        const tflIdx = labels.indexOf('TFL')
        const primaryIdx = totIdx >= 0 ? totIdx : soloIdx
        if (primaryIdx < 0) continue

        let top = null
        let topTackles = -1
        for (const athlete of stats.athletes) {
          const aStats = athlete.stats || []
          // ESPN sometimes returns SOLO formatted as "3-1" (solo-assist).
          // parseInt handles the leading number cleanly for our purposes.
          const tackles = parseInt(aStats[primaryIdx] || '0', 10) || 0
          if (tackles <= topTackles) continue
          topTackles = tackles
          const sacks = sacksIdx >= 0 ? (parseFloat(aStats[sacksIdx] || '0') || 0) : 0
          const tfl = tflIdx >= 0 ? (parseFloat(aStats[tflIdx] || '0') || 0) : 0
          const parts = [`${tackles} tackles`]
          if (sacks > 0) parts.push(`${sacks % 1 === 0 ? sacks.toFixed(0) : sacks} sack${sacks === 1 ? '' : 's'}`)
          else if (tfl > 0) parts.push(`${tfl % 1 === 0 ? tfl.toFixed(0) : tfl} TFL`)
          top = {
            team: teamName,
            playerName: athlete.athlete?.displayName || '',
            points: tackles,
            headshotUrl: athlete.athlete?.headshot?.href || null,
            category: 'defensive',
            statLine: parts.join(', '),
          }
        }
        if (top && topTackles > 0) results.push(top)
      }
    }
  }
  return results
}


// Baseball has no single "top scorer" — the two performances worth surfacing
// are the best hitter and the best pitcher, so this returns up to two rows per
// team rather than one.
//
// Groups are identified by their LABELS, never by statistics[].name: MLB
// box scores leave that null, which is a gotcha this codebase has hit before.
// Batting carries AB, pitching carries IP.
function extractMlbTopPerformers(boxscore) {
  const results = []
  const num = (v) => {
    const n = parseFloat(String(v ?? '').replace(/[^0-9.-]/g, ''))
    return Number.isFinite(n) ? n : 0
  }

  for (const teamBox of boxscore.players || []) {
    const teamName = teamBox.team?.displayName || teamBox.team?.name || ''

    for (const group of teamBox.statistics || []) {
      const labels = group.labels || []
      if (!group.athletes?.length) continue
      const idx = (l) => labels.indexOf(l)

      // ── Pitching ──
      if (idx('IP') >= 0) {
        let best = null
        for (const a of group.athletes) {
          const st = a.stats || []
          const ip = num(st[idx('IP')])
          if (ip <= 0) continue
          const k = idx('K') >= 0 ? num(st[idx('K')]) : 0
          const er = idx('ER') >= 0 ? num(st[idx('ER')]) : 0
          // Innings carry the most weight — a reliever with two strikeouts
          // is not the story of the game. Earned runs subtract.
          const score = ip * 2 + k * 0.5 - er
          if (!best || score > best.score) {
            best = {
              score,
              team: teamName,
              playerName: a.athlete?.displayName || '',
              points: Math.round(ip * 10) / 10,
              headshotUrl: a.athlete?.headshot?.href || null,
              category: 'pitcher',
              statLine: `${st[idx('IP')]} IP, ${k} K, ${er} ER`,
            }
          }
        }
        if (best) { const { score, ...row } = best; results.push(row) }
        continue
      }

      // ── Hitting ──
      if (idx('AB') >= 0) {
        let best = null
        for (const a of group.athletes) {
          const st = a.stats || []
          const h = idx('H') >= 0 ? num(st[idx('H')]) : 0
          const rbi = idx('RBI') >= 0 ? num(st[idx('RBI')]) : 0
          const hr = idx('HR') >= 0 ? num(st[idx('HR')]) : 0
          const r = idx('R') >= 0 ? num(st[idx('R')]) : 0
          const score = h + rbi * 1.5 + hr * 2 + r * 0.5
          if (score <= 0) continue
          if (!best || score > best.score) {
            const hAb = idx('H-AB') >= 0 ? st[idx('H-AB')] : `${h}-${num(st[idx('AB')])}`
            const bits = [`${hAb}`]
            if (hr) bits.push(`${hr} HR`)
            if (rbi) bits.push(`${rbi} RBI`)
            best = {
              score,
              team: teamName,
              playerName: a.athlete?.displayName || '',
              points: h,
              headshotUrl: a.athlete?.headshot?.href || null,
              category: 'hitter',
              statLine: bits.join(', '),
            }
          }
        }
        if (best) { const { score, ...row } = best; results.push(row) }
      }
    }
  }
  return results
}

export async function fetchGameTopScorers(sportKey, espnEventId) {
  const sport = SPORT_TO_ESPN[sportKey]
  if (!sport || !espnEventId) return []

  const url = `${ESPN_BASE}/${sport.path}/summary?event=${espnEventId}`
  try {
    const res = await fetch(url)
    if (!res.ok) return []
    const data = await res.json()

    const boxscore = data.boxscore
    if (!boxscore?.players) return []

    if (FOOTBALL_SPORT_KEYS.has(sportKey)) {
      return extractFootballTopPerformers(boxscore)
    }

    if (sportKey === 'baseball_mlb') {
      return extractMlbTopPerformers(boxscore)
    }

    const results = []
    for (const teamBox of boxscore.players) {
      const teamName = teamBox.team?.displayName || teamBox.team?.name || ''
      // NHL splits players into separate "forwards" / "defenses" groups —
      // iterate every group with a usable scoring column. Was previously
      // .find()-ing the first matching group only (i.e., forwards), which
      // missed any team whose top scorer was a defenseman.
      let topScorer = null
      let topPoints = 0
      for (const stats of teamBox.statistics || []) {
        if (!stats?.athletes?.length) continue

        // Sport-specific scoring column. NBA uses 'PTS'. Hockey doesn't
        // include a 'P' label by default in summary box scores, but does
        // include 'G' (goals) and 'A' (assists) — combine them to compute
        // a real point total. A defender with 2A beats a forward with 0G.
        const labels = stats.labels || []
        const ptsIdx = labels.indexOf('PTS')
        const goalsIdx = labels.indexOf('G')
        const assistsIdx = labels.indexOf('A')

        if (ptsIdx < 0 && goalsIdx < 0) continue

        for (const athlete of stats.athletes) {
          const aStats = athlete.stats || []
          let pts
          if (ptsIdx >= 0) {
            pts = parseInt(aStats[ptsIdx] || '0', 10)
          } else {
            const g = parseInt(aStats[goalsIdx] || '0', 10) || 0
            const a = assistsIdx >= 0 ? (parseInt(aStats[assistsIdx] || '0', 10) || 0) : 0
            pts = g + a
          }
          if (pts > topPoints) {
            topPoints = pts
            topScorer = {
              team: teamName,
              playerName: athlete.athlete?.displayName || '',
              points: pts,
              headshotUrl: athlete.athlete?.headshot?.href || null,
              category: 'overall',
              statLine: null,
            }
          }
        }
      }
      // Skip when the box score is still empty (all athletes at 0). The
      // retry cron will pick this up on the next pass.
      if (topScorer && topPoints > 0) results.push(topScorer)
    }
    return results
  } catch (err) {
    logger.warn({ err: err.message, espnEventId }, 'Failed to fetch ESPN box score')
    return []
  }
}

// Fetch full per-player box stats for a game. Returns a map of
// normalized-lowercase-player-name → { points, rebounds, assists,
// threes, blocks, steals }. Used by WNBA prop settlement since we
// don't have a wnba_player_stats table populated separately. Reuses
// the existing normalizePlayerName helper defined earlier in this
// file (see findESPNEventId region).
export async function fetchPlayerBoxStats(sportKey, espnEventId) {
  const sport = SPORT_TO_ESPN[sportKey]
  if (!sport || !espnEventId) return {}

  const url = `${ESPN_BASE}/${sport.path}/summary?event=${espnEventId}`
  try {
    const res = await fetch(url)
    if (!res.ok) return {}
    const data = await res.json()
    const boxscore = data.boxscore
    if (!boxscore?.players) return {}

    const result = {}
    for (const teamBox of boxscore.players) {
      const stats = teamBox.statistics?.[0]
      if (!stats?.athletes?.length) continue
      const labels = stats.labels || []
      const idx = {
        pts: labels.indexOf('PTS'),
        reb: labels.indexOf('REB'),
        ast: labels.indexOf('AST'),
        threePT: labels.indexOf('3PT'),
        blk: labels.indexOf('BLK'),
        stl: labels.indexOf('STL'),
      }
      for (const athlete of stats.athletes) {
        const name = athlete.athlete?.displayName
        if (!name) continue
        const arr = athlete.stats || []
        // 3PT comes in "X-Y" form — made is X.
        const threes = idx.threePT >= 0 ? parseInt((arr[idx.threePT] || '0').split('-')[0], 10) : 0
        result[normalizePlayerName(name)] = {
          points: idx.pts >= 0 ? parseInt(arr[idx.pts] || '0', 10) : 0,
          rebounds: idx.reb >= 0 ? parseInt(arr[idx.reb] || '0', 10) : 0,
          assists: idx.ast >= 0 ? parseInt(arr[idx.ast] || '0', 10) : 0,
          threes,
          blocks: idx.blk >= 0 ? parseInt(arr[idx.blk] || '0', 10) : 0,
          steals: idx.stl >= 0 ? parseInt(arr[idx.stl] || '0', 10) : 0,
        }
      }
    }
    return result
  } catch (err) {
    logger.warn({ err: err.message, espnEventId }, 'Failed to fetch ESPN player box stats')
    return {}
  }
}

// Fetch full per-player box stats for a FOOTBALL game. Returns a map of
// normalized-lowercase-player-name → { pass_yd, pass_td, rush_yd, rush_td,
// rec, rec_yd, rec_td }.
//
// Separate from fetchPlayerBoxStats above because the shapes genuinely
// differ: basketball puts every player in a single statistics[0] group,
// while football splits them into passing / rushing / receiving groups
// with different labels, and one player legitimately appears in several
// (a QB who scrambles shows up under both passing and rushing). So we
// accumulate per player across groups rather than reading one group.
//
// Indices come from each group's own `labels` array rather than fixed
// positions — ESPN has reordered these before, and a silent off-by-one
// here would settle props against the wrong stat.
//
// Used by NCAAF prop settlement, which has no player-stats table of its
// own the way the NFL has nfl_player_stats from Sleeper.
// Box score PLUS the set of players ESPN's play-by-play actually names.
//
// A football box score only lists players who recorded a counting stat, so a
// receiver who played and caught nothing has NO row — indistinguishable from
// one who never dressed. The two want opposite settlements: 0 yards grades
// UNDER, a DNP is voided. The play-by-play separates them, and it is in the
// same summary payload we already fetch, so it costs nothing extra.
//
// Names there are abbreviated with a jersey number ("#8 N.Harbor"), hence the
// initial-plus-surname key rather than a full name.
export async function fetchFootballBoxAndParticipants(sportKey, espnEventId) {
  const EMPTY = { stats: {}, participants: new Set() }
  const sport = SPORT_TO_ESPN[sportKey]
  if (!sport || !espnEventId) return EMPTY

  const url = `${ESPN_BASE}/${sport.path}/summary?event=${espnEventId}`
  try {
    const res = await fetch(url)
    if (!res.ok) return EMPTY
    const data = await res.json()
    if (!data.boxscore?.players) return EMPTY

    const num = (v) => {
      const n = parseInt(String(v ?? '0').replace(/,/g, ''), 10)
      return Number.isNaN(n) ? 0 : n
    }

    const result = {}
    const ensure = (name) => {
      const key = normalizePlayerName(name)
      if (!key) return null
      if (!result[key]) {
        result[key] = {
          pass_yd: 0, pass_td: 0, rush_yd: 0, rush_td: 0, rec: 0, rec_yd: 0, rec_td: 0,
          // Touchdowns scored on a return or on defence. Kept separate from
          // rush/rec so a caller can choose: "anytime TD" wants all of them,
          // a rushing-TD market must not.
          return_td: 0,
        }
      }
      return result[key]
    }

    for (const teamBox of data.boxscore.players) {
      // defensiveTd / interceptionTd are collected per player and reconciled
      // AFTER the group loop — see the note where they are merged.
      const defensiveTd = {}
      const interceptionTd = {}

      for (const group of teamBox.statistics || []) {
        const name = (group?.name || '').toLowerCase()
        const SCORING_GROUPS = ['passing', 'rushing', 'receiving', 'kickreturns', 'puntreturns', 'defensive', 'interceptions']
        if (!SCORING_GROUPS.includes(name)) continue
        const labels = group.labels || []
        const yds = labels.indexOf('YDS')
        const td = labels.indexOf('TD')
        const rec = labels.indexOf('REC')

        for (const athlete of group.athletes || []) {
          const row = ensure(athlete.athlete?.displayName)
          if (!row) continue
          const arr = athlete.stats || []
          if (name === 'passing') {
            if (yds >= 0) row.pass_yd = num(arr[yds])
            if (td >= 0) row.pass_td = num(arr[td])
          } else if (name === 'rushing') {
            if (yds >= 0) row.rush_yd = num(arr[yds])
            if (td >= 0) row.rush_td = num(arr[td])
          } else if (name === 'receiving') {
            if (rec >= 0) row.rec = num(arr[rec])
            if (yds >= 0) row.rec_yd = num(arr[yds])
            if (td >= 0) row.rec_td = num(arr[td])
          } else if (name === 'kickreturns' || name === 'puntreturns') {
            // Distinct events — a player can take back a kick AND a punt.
            if (td >= 0) row.return_td += num(arr[td])
          } else if (name === 'defensive') {
            if (td >= 0) defensiveTd[normalizePlayerName(athlete.athlete?.displayName)] = num(arr[td])
          } else if (name === 'interceptions') {
            if (td >= 0) interceptionTd[normalizePlayerName(athlete.athlete?.displayName)] = num(arr[td])
          }
        }
      }

      // A pick-six is BOTH a defensive touchdown and an interception
      // touchdown, and ESPN reports it in both groups — `defensive` carries
      // TOT/SOLO/SACKS/TFL/PD/QB HUR/TD, where TD is any defensive score, and
      // `interceptions` carries the INT subset. Adding them would count one
      // play twice.
      //
      // So take the MAX rather than the sum: `defensive` is the superset and
      // also catches fumble returns, while `interceptions` is kept as a
      // fallback in case a box score populates one group and not the other.
      for (const key of new Set([...Object.keys(defensiveTd), ...Object.keys(interceptionTd)])) {
        if (!result[key]) continue
        result[key].return_td += Math.max(defensiveTd[key] || 0, interceptionTd[key] || 0)
      }
    }
    const participants = new Set()
    const driveSets = [data.drives?.previous, data.drives?.current ? [data.drives.current] : null]
    for (const list of driveSets) {
      for (const drive of list || []) {
        for (const play of drive.plays || []) {
          for (const m of String(play.text || '').matchAll(/#\d+\s+([A-Za-z]\.[A-Za-z'\u2019-]+)/g)) {
            participants.add(m[1].toLowerCase().replace(/['\u2019]/g, ''))
          }
        }
      }
    }

    return { stats: result, participants }
  } catch (err) {
    logger.warn({ err: err.message, espnEventId, sportKey }, 'Failed to fetch ESPN football box stats')
    return EMPTY
  }
}

// Back-compat wrapper: callers that only need the stats map.
export async function fetchFootballPlayerBoxStats(sportKey, espnEventId) {
  const { stats } = await fetchFootballBoxAndParticipants(sportKey, espnEventId)
  return stats
}
