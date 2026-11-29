// Per-sport season stat leaders for the Scoreboard's drill-in + the
// landing card's top-3 preview. Cached in-memory per sport for 1h.
//
// ESPN's leaders endpoint (sports.core.api...) returns categorized
// leader lists with athlete/team entities as $ref URLs. We dereference
// each in parallel (top 10 per category), so a cache-miss on a sport
// fans out ~50 concurrent requests, then serves instantly for the
// next hour.
//
// Sports with empty current-season data (NFL preseason, NBA offseason)
// fall back to the PRIOR season so users always see something rather
// than an empty column. Categories are hand-picked per sport to what
// users care about — not every ESPN category is meaningful.

import { logger } from '../utils/logger.js'
import { espnSeasonYear } from '../utils/nbaSeason.js'
import { buildNflLeadersFromStats } from './nflLeadersFromStats.js'

const CACHE_TTL_MS = 60 * 60 * 1000
// NFL is served from our own nfl_player_stats, which is current within a
// Sleeper tick. A 1h cache on top of a live source would reintroduce exactly
// the staleness the DB-backed path exists to remove, so it gets its own TTL;
// the underlying scans are cached separately and more cheaply inside
// nflLeadersFromStats.
const DB_SPORT_TTL_MS = 60 * 1000
const DB_BACKED_SPORTS = { americanfootball_nfl: buildNflLeadersFromStats }
const cache = new Map() // sportKey → { categories, expiresAt }

// ── FBS filter for college football ──────────────────────────────────
//
// ESPN's college-football leaders endpoint spans every division, and early
// in the season it is dominated by FCS and lower — the Week 1 top 15 for
// passing yards had ZERO FBS players. Worse, small-school box scores carry
// bad data: a Gardner-Webb defender led Sacks with 6 on a line that also
// read 0 tackles-for-loss, which is impossible.
//
// `?groups=80` is ignored on both the leaders and teams endpoints (the
// latter returns all 760 teams), so the division has to come from the
// group hierarchy: groups/80 = FBS -> 11 conferences -> their teams. 138
// ids, ~23 requests, cached for a day.
//
// Filtering is free: each leader entry carries its team as a $ref URL with
// the id in the path, so we can drop non-FBS BEFORE dereferencing anyone.
// Only the surviving top 10 get resolved, exactly as before.
const FBS_CACHE_TTL_MS = 24 * 60 * 60 * 1000
let fbsCache = null // { ids: Set<string>, expiresAt }

async function getFbsTeamIds(season) {
  if (fbsCache && fbsCache.expiresAt > Date.now()) return fbsCache.ids
  try {
    const root = await fetchJson(
      `https://sports.core.api.espn.com/v2/sports/football/leagues/college-football/seasons/${season}/types/2/groups/80`,
    )
    if (!root?.children?.$ref) return null
    const kids = await fetchJson(root.children.$ref + '&limit=100')
    const ids = new Set()
    await Promise.all((kids.items || []).map(async (item) => {
      try {
        const conf = await fetchJson(item.$ref)
        if (!conf?.teams?.$ref) return
        const teams = await fetchJson(conf.teams.$ref + '&limit=100')
        for (const ref of teams.items || []) {
          const m = String(ref.$ref).match(/teams\/(\d+)/)
          if (m) ids.add(m[1])
        }
      } catch { /* one conference failing shouldn't void the set */ }
    }))
    // Sanity floor — FBS is ~134 teams. A partial fetch would silently
    // filter out real leaders, so treat a short set as unusable and let
    // the caller fall through to unfiltered.
    if (ids.size < 100) {
      logger.warn({ count: ids.size }, 'FBS team set looks short — skipping filter')
      return null
    }
    fbsCache = { ids, expiresAt: Date.now() + FBS_CACHE_TTL_MS }
    return ids
  } catch (err) {
    logger.warn({ err: err.message }, 'FBS team set fetch failed — leaders will be unfiltered')
    return null
  }
}

function teamIdFromRef(ref) {
  const m = String(ref || '').match(/teams\/(\d+)/)
  return m ? m[1] : null
}

// Which sports we support + their ESPN league path + which categories
// to surface (name = ESPN's stat name, label = display).
const SPORT_CONFIG = {
  americanfootball_nfl: {
    espnPath: 'football/leagues/nfl',
    categories: [
      { name: 'passingYards', label: 'Pass Yds' },
      { name: 'passingTouchdowns', label: 'Pass TD' },
      { name: 'rushingYards', label: 'Rush Yds' },
      { name: 'receivingYards', label: 'Rec Yds' },
      { name: 'totalTouchdowns', label: 'TDs' },
      { name: 'sacks', label: 'Sacks' },
      { name: 'interceptions', label: 'INTs' },
      // ESPN's totalTackles is SOLO + ASSISTED combined, which is the stat
      // ESPN, Yahoo and NFL.com all publish -- Anthony Hill Jr. week 1 is
      // 2 solo + 14 ast = 16 here.
      //
      // Our tackles CONTEST deliberately scores solo + 0.5 * ast (= 9 for
      // the same player), a fantasy convention. Both numbers are right;
      // they measure different things. They were both labelled "Tackles",
      // so the drill-in and the contest looked like they disagreed about a
      // fact. Renamed here rather than changing either number: the board
      // keeps matching every external source, and the contest is untouched.
      { name: 'totalTackles', label: 'Comb. Tkl' },
    ],
  },
  basketball_nba: {
    espnPath: 'basketball/leagues/nba',
    categories: [
      { name: 'pointsPerGame', label: 'PPG' },
      { name: 'reboundsPerGame', label: 'RPG' },
      { name: 'assistsPerGame', label: 'APG' },
      // ESPN's basketball leaders payloads have NO `threePointFieldGoalsMade`
      // CATEGORY — this asked for a key that does not exist, `allCats.find`
      // returned undefined, and the tab was silently dropped from the board.
      // It had been configured for all three basketball leagues and had never
      // once rendered. Verified against the live feed 2026-11-16: NBA, WNBA
      // and NCAAB all expose `3PointPct` and `3PointsMadePerGame`, nothing else.
      //
      // The wrong key looked plausible because `threePointFieldGoalsMade` IS
      // real — inside the ATHLETE statistics payload, just not as a leader
      // category. Which is why it needs both names here: rank off ESPN's
      // per-game list, then dereference each athlete's season statistics and
      // re-rank on the raw total, the same route steals and blocks take.
      // Nick asked for the season total, not the per-game average.
      { name: 'threePointFieldGoalsMade', label: '3PM', totalFromPerGame: { source: '3PointsMadePerGame', statName: 'threePointFieldGoalsMade' } },
      // Same story as WNBA: ESPN only ranks per-game for NBA steals /
      // blocks, so we fetch the per-game list, dereference each
      // athlete's season statistics for the raw total, and re-rank.
      { name: 'steals', label: 'STL', totalFromPerGame: { source: 'stealsPerGame', statName: 'steals' } },
      { name: 'blocks', label: 'BLK', totalFromPerGame: { source: 'blocksPerGame', statName: 'blocks' } },
    ],
  },
  baseball_mlb: {
    espnPath: 'baseball/leagues/mlb',
    categories: [
      { name: 'homeRuns', label: 'HR' },
      { name: 'RBIs', label: 'RBI' },
      { name: 'avg', label: 'AVG' },
      { name: 'strikeouts', label: 'Ks (P)' },
      { name: 'ERA', label: 'ERA' },
    ],
  },
  basketball_wnba: {
    espnPath: 'basketball/leagues/wnba',
    categories: [
      { name: 'pointsPerGame', label: 'PPG' },
      { name: 'reboundsPerGame', label: 'RPG' },
      { name: 'assistsPerGame', label: 'APG' },
      // ESPN's basketball leaders payloads have NO `threePointFieldGoalsMade`
      // CATEGORY — this asked for a key that does not exist, `allCats.find`
      // returned undefined, and the tab was silently dropped from the board.
      // It had been configured for all three basketball leagues and had never
      // once rendered. Verified against the live feed 2026-11-16: NBA, WNBA
      // and NCAAB all expose `3PointPct` and `3PointsMadePerGame`, nothing else.
      //
      // The wrong key looked plausible because `threePointFieldGoalsMade` IS
      // real — inside the ATHLETE statistics payload, just not as a leader
      // category. Which is why it needs both names here: rank off ESPN's
      // per-game list, then dereference each athlete's season statistics and
      // re-rank on the raw total, the same route steals and blocks take.
      // Nick asked for the season total, not the per-game average.
      { name: 'threePointFieldGoalsMade', label: '3PM', totalFromPerGame: { source: '3PointsMadePerGame', statName: 'threePointFieldGoalsMade' } },
      // ESPN only ranks steals/blocks per-game for WNBA. For each of
      // these we fetch the per-game leader list, dereference each
      // athlete's season statistics for the raw total, and re-rank by
      // total. topFetch bumped to catch anyone with a shot at top-10
      // totals whose per-game rank is deeper (e.g. big minutes with
      // slightly lower per-game). See dereferenceLeader.
      { name: 'steals', label: 'STL', totalFromPerGame: { source: 'stealsPerGame', statName: 'steals' } },
      { name: 'blocks', label: 'BLK', totalFromPerGame: { source: 'blocksPerGame', statName: 'blocks' } },
    ],
  },
  soccer_usa_mls: {
    espnPath: 'soccer/leagues/usa.1',
    // ESPN's soccer leaders endpoint lives at /types/1 (regular season
    // equivalent). Every other league uses /types/2, so this per-sport
    // override in the fetcher below.
    typeCode: 1,
    categories: [
      { name: 'goals', label: 'Goals' },
      { name: 'assists', label: 'Assists' },
    ],
  },
  americanfootball_ncaaf: {
    espnPath: 'football/leagues/college-football',
    categories: [
      { name: 'passingYards', label: 'Pass Yds' },
      { name: 'passingTouchdowns', label: 'Pass TD' },
      { name: 'rushingYards', label: 'Rush Yds' },
      { name: 'receivingYards', label: 'Rec Yds' },
      // ESPN publishes NO totalTouchdowns leader category for college
      // football. It has 13 categories to the NFL's 16, and totalTouchdowns
      // and totalPoints are two of the three missing — so this entry asked
      // allCats.find for a key that does not exist, got undefined, and the
      // tab was silently dropped. It had never once rendered. Same shape of
      // failure as threePointFieldGoalsMade below.
      //
      // Built instead from the two categories ESPN does publish, which also
      // makes it the same stat the NFL board shows: nflLeadersFromStats
      // sums rush_td + rec_td, so neither board counts return touchdowns.
      {
        name: 'totalTouchdowns',
        label: 'TDs',
        combine: {
          sources: ['rushingTouchdowns', 'receivingTouchdowns'],
          statNames: ['rushingTouchdowns', 'receivingTouchdowns'],
        },
      },
      { name: 'sacks', label: 'Sacks' },
      { name: 'interceptions', label: 'INTs' },
      // ESPN's totalTackles is SOLO + ASSISTED combined, which is the stat
      // ESPN, Yahoo and NFL.com all publish -- Anthony Hill Jr. week 1 is
      // 2 solo + 14 ast = 16 here.
      //
      // Our tackles CONTEST deliberately scores solo + 0.5 * ast (= 9 for
      // the same player), a fantasy convention. Both numbers are right;
      // they measure different things. They were both labelled "Tackles",
      // so the drill-in and the contest looked like they disagreed about a
      // fact. Renamed here rather than changing either number: the board
      // keeps matching every external source, and the contest is untouched.
      { name: 'totalTackles', label: 'Comb. Tkl' },
    ],
  },
  basketball_ncaab: {
    espnPath: 'basketball/leagues/mens-college-basketball',
    categories: [
      { name: 'pointsPerGame', label: 'PPG' },
      { name: 'reboundsPerGame', label: 'RPG' },
      { name: 'assistsPerGame', label: 'APG' },
      // ESPN's basketball leaders payloads have NO `threePointFieldGoalsMade`
      // CATEGORY — this asked for a key that does not exist, `allCats.find`
      // returned undefined, and the tab was silently dropped from the board.
      // It had been configured for all three basketball leagues and had never
      // once rendered. Verified against the live feed 2026-11-16: NBA, WNBA
      // and NCAAB all expose `3PointPct` and `3PointsMadePerGame`, nothing else.
      //
      // The wrong key looked plausible because `threePointFieldGoalsMade` IS
      // real — inside the ATHLETE statistics payload, just not as a leader
      // category. Which is why it needs both names here: rank off ESPN's
      // per-game list, then dereference each athlete's season statistics and
      // re-rank on the raw total, the same route steals and blocks take.
      // Nick asked for the season total, not the per-game average.
      { name: 'threePointFieldGoalsMade', label: '3PM', totalFromPerGame: { source: '3PointsMadePerGame', statName: 'threePointFieldGoalsMade' } },
      { name: 'steals', label: 'STL', totalFromPerGame: { source: 'stealsPerGame', statName: 'steals' } },
      { name: 'blocks', label: 'BLK', totalFromPerGame: { source: 'blocksPerGame', statName: 'blocks' } },
    ],
  },
}

// Build one synthetic leader category by summing an athlete's value across
// several of ESPN's, for a stat it ranks in pieces but not as a whole.
//
// The summed value here is only a LOWER BOUND and the ranking is provisional:
// each source list is finite, so a player below its floor contributes nothing
// from it. On 2026-11-29 the college football lists bottomed out at 7 rushing
// and 5 receiving TDs, which already costs Nate Sheppard his 4 receiving
// scores (20 instead of 24). fetchOne therefore dereferences a wider window
// of these and re-ranks on each athlete's real season totals — the same
// two-pass shape the per-game totals categories use.
function mergeLeaderCategories(allCats, sources) {
  const byAthlete = new Map()
  const seenIn = new Map() // athlete id → Set<source>
  const floors = {} // source → smallest value that list still shows

  for (const source of sources) {
    const cat = allCats.find((c) => c.name === source)
    if (!cat) continue
    // ESPN lists the same athlete more than once inside a single category —
    // same ref, same value — which fetchOne dedupes for ordinary categories
    // and which summing would turn into double credit for a player's own
    // stat. The college football lists happen not to do it today; the NFL
    // ones demonstrably do, and this function is not sport-specific.
    const countedHere = new Set()
    for (const entry of cat.leaders || []) {
      const id = String(entry.athlete?.$ref || '').match(/athletes\/(\d+)/)?.[1]
      if (!id || countedHere.has(id)) continue
      countedHere.add(id)
      const v = entry.value || 0
      floors[source] = Math.min(floors[source] ?? Infinity, v)
      const prev = byAthlete.get(id)
      if (prev) prev.value += v
      else byAthlete.set(id, { ...entry, value: v })
      if (!seenIn.has(id)) seenIn.set(id, new Set())
      seenIn.get(id).add(source)
    }
  }
  if (!byAthlete.size) return null

  // Each entry also carries how high its real total could possibly be. A
  // player missing from one source list has, by definition, less than that
  // list's floor in it, and that bounds the gap. combineWindow uses it to
  // decide how deep to look up actual season totals.
  const leaders = [...byAthlete.values()].map((entry) => {
    const id = String(entry.athlete?.$ref || '').match(/athletes\/(\d+)/)?.[1]
    const hidden = sources
      .filter((src) => !seenIn.get(id)?.has(src))
      .reduce((sum, src) => sum + Math.max((floors[src] ?? 1) - 1, 0), 0)
    return { ...entry, combineCeiling: (entry.value || 0) + hidden }
  }).sort((a, b) => (b.value || 0) - (a.value || 0))

  return { name: sources.join('+'), displayName: null, leaders }
}

// How many merged entries to dereference before re-ranking them on their real
// season totals. Anyone whose ceiling clears the tenth-best lower bound could
// still make the top ten; nobody else can.
//
// Scanned to the end rather than stopped at the first failure: the list is
// sorted by lower bound, and a ceiling is that plus whatever the lists it
// omits him from could hide, so ceilings do NOT fall monotonically. A player
// ranked 40th on his rushing TDs alone can outrank one ranked 30th who is
// already counted in both.
//
// Run on the DIVISION-FILTERED list, which matters: with FCS included the
// bound asked for 73 entries, most of them Montana and Western Illinois
// players dropped before anyone is dereferenced. Filtered first it asked for
// 52 of 211 on 2026-11-29.
//
// The cap is a cost ceiling, not part of the bound — each entry costs up to
// three ESPN round trips and a pathologically flat list should not turn one
// tab into hundreds of them. The bound is also worst-case by construction: it
// credits every absent player with the largest total his missing lists could
// be hiding. The same top ten came back at a window of 25, 40 and 60, so it
// is slack, not a live constraint. If the cap ever binds, the board can only
// lose someone outside the top ten on both of his component stats.
function combineWindow(entries) {
  const tenthBest = entries[9]?.value ?? 0
  let window = 10
  entries.forEach((entry, i) => {
    if ((entry.combineCeiling ?? entry.value ?? 0) >= tenthBest) window = i + 1
  })
  return Math.min(window, 60)
}

const CURRENT_YEAR = new Date().getUTCFullYear()

async function fetchJson(url) {
  const res = await fetch(url + (url.includes('?') ? '&' : '?') + 'lang=en&region=us')
  if (!res.ok) throw new Error(`ESPN ${res.status} ${url}`)
  return res.json()
}

// Try current season; if the leaders array is empty (offseason /
// preseason), fall back to the prior season.
async function fetchCategoriesForSport(espnPath, categoryNames, typeCode = 2, season = CURRENT_YEAR, allowFallback = true, requestedSeason = null) {
  // The offseason fallbacks below step back one year from whatever was
  // REQUESTED, which is no longer always CURRENT_YEAR.
  const topSeason = requestedSeason ?? season
  // College football pulls a much deeper list because most of it gets
  // filtered out by division below — at limit=15 the FBS survivors were
  // 0-3 per category. Still ONE request either way (~150ms), and the
  // dereference count is unchanged since filtering happens first.
  // 30 rather than 15 because ESPN duplicates every athlete in several NFL
  // categories, so deduping downstream halves whatever we ask for — at 15 a
  // top-ten table came back with seven distinct players. Costs only a larger
  // JSON payload: the expensive per-athlete dereference runs after the slice,
  // on ten, however many we fetch here.
  const limit = espnPath.includes('college-football') ? 200 : 30
  const url = `https://sports.core.api.espn.com/v2/sports/${espnPath}/seasons/${season}/types/${typeCode}/leaders?limit=${limit}`
  let data
  try {
    data = await fetchJson(url)
  } catch (err) {
    logger.warn({ err: err.message, espnPath, season, typeCode }, 'Leaders fetch failed')
    if (allowFallback && season === topSeason) {
      return fetchCategoriesForSport(espnPath, categoryNames, typeCode, season - 1, false, topSeason)
    }
    return { categories: [], season }
  }

  const allCats = data?.categories || []
  // For a "totals" category (totalFromPerGame.source), fetch from ESPN's
  // per-game leader list at that source key but tag the picked category
  // with the requester's own name + statName so downstream code can
  // dereference each athlete's totals + re-rank.
  const picked = categoryNames.map((cn) => {
    if (cn.combine) {
      const merged = mergeLeaderCategories(allCats, cn.combine.sources)
      if (!merged) return null
      return { ...merged, requestedName: cn.name, totalStatName: null, combineStatNames: cn.combine.statNames }
    }
    const espnKey = cn.totalFromPerGame?.source || cn.name
    const cat = allCats.find((c) => c.name === espnKey)
    if (!cat) return null
    return { ...cat, requestedName: cn.name, totalStatName: cn.totalFromPerGame?.statName || null }
  }).filter(Boolean)
  // Empty-category signal (offseason). Retry with prior season.
  const anyHasLeaders = picked.some((c) => (c.leaders || []).length > 0)
  if (!anyHasLeaders && allowFallback && season === topSeason) {
    return fetchCategoriesForSport(espnPath, categoryNames, typeCode, season - 1, false, topSeason)
  }
  return { categories: picked, season }
}

// Format the numeric `value` per category type. ESPN's displayValue
// for a leader entry is the FULL stat line ('137-426, 35 HR, 24 2B,
// 86 RBI, ...') — using that would clutter the leader row. We want
// just the number for the category the user is looking at, formatted
// to convention (AVG/OBP/SLG/PCT etc. as .321; ERA as 2.78; counts
// as integer).
function formatCategoryValue(categoryName, value) {
  if (value == null) return '—'
  const n = Number(value)
  if (isNaN(n)) return String(value)
  const lower = String(categoryName).toLowerCase()
  // Rate stats — three decimals, drop the leading 0
  const isRate = ['avg', 'obp', 'slg', 'ops', 'onbasepct', 'slugavg', 'winpct', 'fieldgoalpct'].some((k) => lower.includes(k))
  if (isRate) {
    const s = n.toFixed(3)
    return s.startsWith('0') ? s.slice(1) : s
  }
  // Per-game / ratio stats — one decimal
  const isPerGame = lower.includes('pergame') || lower.includes('era') || lower.includes('whip') || lower.includes('avg')
  if (isPerGame) return n.toFixed(2)
  // Counts — integer, thousands-separated for readability
  if (Number.isInteger(n)) return n.toLocaleString()
  return n.toFixed(1)
}

// Read one stat out of an athlete's season statistics payload.
//
// `scoring` is tried first because the SAME stat name means different things
// in different splits. Michael Hawkins Jr. on 2026-11-29 carried
// totalTouchdowns = 35 under passing/rushing/receiving (every TD he was
// involved in, passes included) and 21 under scoring (the ones he scored
// himself). A first-match-wins scan reads 35 for a stat the NFL board
// defines as 21.
function readSeasonStat(stats, statName, preferSplit = null) {
  const cats = stats?.splits?.categories || []
  if (preferSplit) {
    const preferred = cats.find((c) => c.name === preferSplit)
    const hit = (preferred?.stats || []).find((x) => x.name === statName)
    if (hit) return hit.value
  }
  for (const cat of cats) {
    const s = (cat.stats || []).find((x) => x.name === statName)
    if (s) return s.value
  }
  return null
}

async function dereferenceLeader(entry, categoryName, totalStatName, sumStatNames = null) {
  // Athlete + team + (optionally) full season statistics come as $ref
  // URLs. Fetch in parallel and unwrap. totalStatName is set for
  // categories where we want a raw total instead of the per-game
  // value ESPN's leader ranking returns (e.g. WNBA steals/blocks);
  // sumStatNames for a category assembled out of several stats.
  const needsStats = !!totalStatName || !!sumStatNames?.length
  const [athleteRes, teamRes, statsRes] = await Promise.allSettled([
    entry.athlete?.$ref ? fetchJson(entry.athlete.$ref) : Promise.resolve(null),
    entry.team?.$ref ? fetchJson(entry.team.$ref) : Promise.resolve(null),
    needsStats && entry.statistics?.$ref ? fetchJson(entry.statistics.$ref) : Promise.resolve(null),
  ])
  const athlete = athleteRes.status === 'fulfilled' ? athleteRes.value : null
  const team = teamRes.status === 'fulfilled' ? teamRes.value : null
  const stats = statsRes.status === 'fulfilled' ? statsRes.value : null

  let value = entry.value
  if (sumStatNames?.length) {
    // Fall back to the merged leader-list value if the statistics payload
    // is unreachable — a lower bound beats dropping the player entirely.
    let total = null
    for (const n of sumStatNames) {
      const v = readSeasonStat(stats, n, 'scoring')
      if (v != null) total = (total ?? 0) + Number(v)
    }
    value = total ?? entry.value ?? null
  } else if (totalStatName) {
    value = readSeasonStat(stats, totalStatName) ?? null
  }

  return {
    value,
    display_value: formatCategoryValue(categoryName, value),
    athlete_id: athlete?.id || null,
    athlete_name: athlete?.displayName || athlete?.fullName || athlete?.shortName || null,
    headshot: athlete?.headshot?.href || null,
    position: athlete?.position?.abbreviation || null,
    team_id: team?.id || null,
    team_abbr: team?.abbreviation || null,
    team_name: team?.displayName || null,
    // School without the mascot — "Drake" rather than "Drake Bulldogs" or
    // the opaque "DRKE". Readable in a narrow column, which the full
    // displayName is not ("Gardner-Webb Runnin' Bulldogs").
    team_short: team?.shortDisplayName || team?.location || team?.name || null,
    team_logo: team?.logos?.[0]?.href || null,
  }
}

async function fetchOne(sportKey) {
  const config = SPORT_CONFIG[sportKey]
  if (!config) return { categories: [], season: null }

  // The season ESPN calls "current" is not the calendar year for every sport.
  // Basketball straddles the new year and ESPN names a season by the year it
  // ENDS, so on 2026-10-30 the NBA's current season is 2027 — asking for 2026
  // returns the COMPLETED 2025-26 season, and ESPN answers with full-season
  // data rather than an error. That is what put 150 / 149 / 146 steals on the
  // leaderboard six games into a season.
  //
  // The per-game categories hid it: last season's PPG and RPG look entirely
  // plausible. Only the TOTALS were obviously impossible, so the board had
  // been wrong in every category while looking wrong in only two.
  const seasonForSport = espnSeasonYear(sportKey)
  const { categories: rawCats, season } = await fetchCategoriesForSport(config.espnPath, config.categories, config.typeCode || 2, seasonForSport)
  if (!rawCats.length) return { categories: [], season }

  // Narrow college football to FBS. Done on the raw entries, before any
  // dereferencing, so it costs nothing beyond the cached id set.
  //
  // Per-category fallback: if a category has no FBS leaders at all (a stat
  // nobody has recorded yet in Week 1), keep it unfiltered rather than
  // blanking the tab. Better an FCS name than an empty list.
  let fbsIds = null
  if (config.espnPath.includes('college-football')) {
    fbsIds = await getFbsTeamIds(season)
  }
  const cats = fbsIds
    ? rawCats.map((cat) => {
        const filtered = (cat.leaders || []).filter((l) => {
          const id = teamIdFromRef(l.team?.$ref)
          return id && fbsIds.has(id)
        })
        return filtered.length ? { ...cat, leaders: filtered } : cat
      })
    : rawCats

  // For each category, dereference in parallel. For total categories
  // (ESPN only ranks per-game), fetch a wider window and re-sort by
  // the actual total we just dereferenced so top-10 reflects raw
  // totals, not per-game rank.
  const results = await Promise.all(cats.map(async (cat) => {
    const requestedName = cat.requestedName || cat.name
    const cfgEntry = config.categories.find((c) => c.name === requestedName)
    const label = cfgEntry?.label || cat.displayName
    const isTotalOfPerGame = !!cat.totalStatName
    // Combined categories rank on a lower bound until their athletes are
    // dereferenced, so they need the same wide-window-then-re-sort pass.
    const isCombined = !!cat.combineStatNames?.length
    const needsRerank = isTotalOfPerGame || isCombined
    // ESPN returns each athlete TWICE in these categories — same athlete
    // ref, same team, same value. Verified live against the NFL 2026
    // passingYards category, which returned six entries for three players.
    // It is not an early-season artifact that resolves as games are played,
    // and slicing before deduping meant a top-five that was really a top
    // three. Dedupe on the athlete ref first, so the slice yields up to N
    // DISTINCT players — and naturally shows fewer when fewer exist.
    const seenAthlete = new Set()
    const distinct = (cat.leaders || []).filter((l) => {
      const key = l?.athlete?.$ref || l?.athlete?.id || null
      if (!key) return true
      if (seenAthlete.has(key)) return false
      seenAthlete.add(key)
      return true
    })
    const topN = distinct.slice(0, needsRerank ? (isCombined ? combineWindow(distinct) : 25) : 10)
    const leaders = await Promise.all(
      topN.map((l) => dereferenceLeader(l, requestedName, cat.totalStatName, cat.combineStatNames).catch(() => null)),
    )
    let ranked = leaders.filter(Boolean)
    if (needsRerank) {
      ranked.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity))
      ranked = ranked.slice(0, 10)
    }
    return {
      name: requestedName,
      label,
      leaders: ranked.map((l, i) => ({ ...l, rank: i + 1 })),
    }
  }))
  return { categories: results.filter((c) => c.leaders.length > 0), season }
}

export async function getStatLeaders(sportKey) {
  const now = Date.now()
  const cached = cache.get(sportKey)
  if (cached && cached.expiresAt > now) return cached.data

  const dbBuilder = DB_BACKED_SPORTS[sportKey]
  if (dbBuilder) {
    // Falls through to ESPN if our own table comes back empty, so a Sleeper
    // sync outage degrades to stale-but-present rather than to a blank card.
    try {
      const data = await dbBuilder()
      if (data?.categories?.length) {
        cache.set(sportKey, { data, expiresAt: now + DB_SPORT_TTL_MS })
        return data
      }
      logger.warn({ sportKey }, 'DB-backed stat leaders empty, falling back to ESPN')
    } catch (err) {
      logger.error({ sportKey, err: err.message }, 'DB-backed stat leaders failed, falling back to ESPN')
    }
  }

  const data = await fetchOne(sportKey)
  cache.set(sportKey, { data, expiresAt: now + CACHE_TTL_MS })
  return data
}
