// Public landing-page scores strip. Aggregates upcoming + live + recent
// finals for NFL / NBA / MLB / WNBA in one round-trip so the homepage
// can render 4 sport columns without fanning out 12 requests.
//
// No auth: this endpoint drives the LANDING page (which is visible to
// logged-out users), so gating on requireAuth would break the whole
// point. All returned data is public game info already visible via
// the Odds API + ESPN.

import { Router } from 'express'
import { supabase } from '../config/supabase.js'
import { throwIfInfra } from '../utils/dbError.js'
import { expandSportFamily } from '../utils/nflFamily.js'
import { sportsDayBoundsUtc, toSportsDay } from '../utils/sportsDay.js'
import { getTeamRecords, lookupRecord, lookupShortName } from '../services/teamRecordsService.js'
import { warmScoreboardRecords, lookupScoreboardRecord } from '../services/scoreboardRecordsService.js'
import { warmMlbLinescores, getMlbLinescoreForGame } from '../services/mlbLinescoresService.js'
import { attachNcaafRanks } from '../utils/attachNcaafRanks.js'
import { dropUnconfirmedGames } from '../utils/unconfirmedGames.js'

const router = Router()

// Sport keys to include in the strip. NFL rolls up regular + preseason
// via expandSportFamily so the NFL column shows both.
const STRIP_SPORTS = ['nfl', 'nba', 'mlb', 'wnba', 'mls', 'ncaaf', 'ncaab']
const SHORT_TO_FULL = {
  nfl: 'americanfootball_nfl',
  nba: 'basketball_nba',
  mlb: 'baseball_mlb',
  wnba: 'basketball_wnba',
  mls: 'soccer_usa_mls',
  ncaaf: 'americanfootball_ncaaf',
  ncaab: 'basketball_ncaab',
}

// Per-bucket caps: high enough to cover a full daily slate for any
// sport we surface — MLB has 15 games some nights, NFL Sunday runs
// 13 games. Previously capped at 8 which silently dropped a couple
// per full MLB night ('why isn't Giants @ Padres showing?').
const UPCOMING_LIMIT = 20
const RECENT_LIMIT = 20
// NCAAF has 60-130 games per week (much more than any other sport)
// so we ingest more before capping, then trim by matchup importance
// (rank + prestige) below rather than by chronological order — the
// default UPCOMING_LIMIT was chopping Ohio State-Texas out of the
// strip because Toledo-Akron kicked off earlier.
const NCAAF_UPCOMING_INGEST_CAP = 150
const NCAAF_STRIP_DISPLAY = 15
// Recent-finals window: 30h covers overnight games that finished after
// midnight but started yesterday.
const RECENT_WINDOW_MS = 30 * 60 * 60 * 1000
// Zombie-live guard: a real live game gets updated_at bumped every
// 15-30s by the score-sync cron. If a row's status='live' but
// updated_at is more than 6h stale, the sync stopped touching it —
// almost always means the cron missed the transition to 'final' and
// the game ended long ago. Excluding these keeps months-old ghosts
// (see /server/scripts diagnostics) off the landing page.
const LIVE_STALE_CUTOFF_MS = 6 * 60 * 60 * 1000
// Upcoming window: 7 days lets the NFL column show the coming Sunday
// slate even when browsing on Wednesday; MLB/NBA/WNBA still see ~2-3
// days of games since their cadence is daily.
// 30-day window handles the gap between preseason weeks and Week 1 for
// NFL (and any long weekly-cadence gap for NCAAF). Daily-cadence sports
// (MLB, MLS, NCAAB) have a "today only" filter downstream that keeps
// their upcoming column from spilling into the following weeks.
const UPCOMING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

router.get('/strip', async (req, res) => {
  const now = new Date()
  const nowIso = now.toISOString()
  const recentCutoff = new Date(now.getTime() - RECENT_WINDOW_MS).toISOString()
  const upcomingCutoff = new Date(now.getTime() + UPCOMING_WINDOW_MS).toISOString()
  const liveStaleCutoff = new Date(now.getTime() - LIVE_STALE_CUTOFF_MS).toISOString()

  // Resolve all sport_ids we care about in one shot. Includes NFL
  // preseason as a distinct sports row so the NFL column captures both.
  const allSportKeys = [...new Set(STRIP_SPORTS.flatMap((s) => expandSportFamily(SHORT_TO_FULL[s])))]
  const { data: sports, error: sportsErr } = await supabase
    .from('sports')
    .select('id, key')
    .in('key', allSportKeys)
  if (sportsErr) return res.status(500).json({ error: sportsErr.message })
  if (!sports?.length) return res.json({ nfl: emptyCol(), nba: emptyCol(), mlb: emptyCol(), wnba: emptyCol(), mls: emptyCol(), ncaaf: emptyCol(), ncaab: emptyCol() })

  const sportIdToShort = {}
  for (const s of sports) {
    // Reverse-map full sport key → short key, folding preseason back into 'nfl'.
    if (s.key === 'americanfootball_nfl_preseason' || s.key === 'americanfootball_nfl') sportIdToShort[s.id] = 'nfl'
    else if (s.key === 'basketball_nba') sportIdToShort[s.id] = 'nba'
    else if (s.key === 'baseball_mlb') sportIdToShort[s.id] = 'mlb'
    else if (s.key === 'basketball_wnba') sportIdToShort[s.id] = 'wnba'
    else if (s.key === 'soccer_usa_mls') sportIdToShort[s.id] = 'mls'
    else if (s.key === 'americanfootball_ncaaf') sportIdToShort[s.id] = 'ncaaf'
    else if (s.key === 'basketball_ncaab') sportIdToShort[s.id] = 'ncaab'
  }
  // sport_ids are UUIDs — pass the map keys through as strings, NOT
  // Number()-cast (that was returning NaN and blowing up the .in()).
  const sportIds = Object.keys(sportIdToShort)

  // Three parallel queries — live, upcoming (windowed), recent finals
  // (windowed). Fewer queries than per-sport-per-bucket, and partitioned
  // in JS below.
  const [liveRes, upcomingRes, recentRes] = await Promise.all([
    supabase
      .from('games')
      .select('id, sport_id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status, updated_at')
      .in('sport_id', sportIds)
      .eq('status', 'live')
      .gte('updated_at', liveStaleCutoff)
      .order('starts_at', { ascending: true }),
    supabase
      .from('games')
      .select('id, sport_id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .eq('status', 'upcoming')
      .gte('starts_at', nowIso)
      .lte('starts_at', upcomingCutoff)
      .order('starts_at', { ascending: true }),
    supabase
      .from('games')
      .select('id, sport_id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .eq('status', 'final')
      .gte('starts_at', recentCutoff)
      .order('starts_at', { ascending: false }),
  ])

  if (liveRes.error || upcomingRes.error || recentRes.error) {
    return res.status(500).json({ error: 'scores fetch failed' })
  }

  // Warm per-sport team-record caches in parallel with the DB queries
  // above (which already ran). First hit per sport per server-restart
  // takes ~500ms; subsequent hits are instant (1h TTL). Safe to run
  // as fire-and-forget from the request path — if a record is missing,
  // the team just renders without one.
  const recordSportKeys = ['americanfootball_nfl', 'basketball_nba', 'baseball_mlb', 'basketball_wnba']
  await Promise.all(recordSportKeys.map((k) => getTeamRecords(k)))

  // Bucket by short sport key.
  const shortToFullForRecords = {
    nfl: 'americanfootball_nfl', nba: 'basketball_nba',
    mlb: 'baseball_mlb', wnba: 'basketball_wnba',
    // MLS + NCAA records aren't cached today (teamRecordsService only
    // covers the four US majors). Lookups will render teams without
    // records, which is fine.
    mls: 'soccer_usa_mls',
    ncaaf: 'americanfootball_ncaaf',
    ncaab: 'basketball_ncaab',
  }
  const out = { nfl: emptyCol(), nba: emptyCol(), mlb: emptyCol(), wnba: emptyCol(), mls: emptyCol(), ncaaf: emptyCol(), ncaab: emptyCol() }
  const attach = (s, g) => shape(g, shortToFullForRecords[s])
  for (const g of liveRes.data || []) {
    const s = sportIdToShort[g.sport_id]
    if (s) out[s].live.push(attach(s, g))
  }
  // Only the upcoming bucket needs this. The feed publishes every possible
  // opponent for an undecided playoff matchup at the same kickoff — the CFP
  // quarterfinals arrived as two rows per bye seed — and a strip slot for a
  // game that may never be played is worse than an empty one. Live and final
  // games demonstrably happened, so those buckets are left alone.
  for (const g of dropUnconfirmedGames(upcomingRes.data || [])) {
    const s = sportIdToShort[g.sport_id]
    const cap = s === 'ncaaf' ? NCAAF_UPCOMING_INGEST_CAP : UPCOMING_LIMIT
    if (s && out[s].upcoming.length < cap) out[s].upcoming.push(attach(s, g))
  }
  for (const g of recentRes.data || []) {
    const s = sportIdToShort[g.sport_id]
    if (s && out[s].recent.length < RECENT_LIMIT) out[s].recent.push(attach(s, g))
  }

  // Daily-cadence sports with substantial slates (MLB, MLS, NCAAB —
  // CFB nominally plays Sat only but still gets the same treatment
  // for consistency): when there are games left today the upcoming
  // column shouldn't spill into tomorrow — users can drill in for
  // the full schedule. If today has zero upcoming (all done), keep
  // the wider window so the card still shows something (tomorrow's
  // slate).
  const todayPt = toSportsDay(new Date().toISOString())
  // Daily-cadence sports only. NFL + NCAAF are weekly and rely on the
  // 30-day window to surface next week's slate during off-days.
  for (const key of ['mlb', 'mls', 'ncaab']) {
    const todayUpcoming = out[key].upcoming.filter((g) => toSportsDay(g.starts_at) === todayPt)
    if (todayUpcoming.length) out[key].upcoming = todayUpcoming
  }

  // MLB linescores for both live + final buckets. Live cache is
  // short-TTL inside the service so in-progress hits/errors stay fresh.
  await attachMlbLinescores(out.mlb.live, 'baseball_mlb')
  await attachMlbLinescores(out.mlb.recent, 'baseball_mlb')

  // NFL strip: constrain upcoming to the current week window so users
  // don't see Pre W2 + Pre W3 + Regular W1 games mashed together.
  // Preseason + regular are separate calendar arrays; pick whichever
  // week (across both) contains today. If today's window is fully in
  // the past for upcoming, keep the wider window.
  if (out.nfl.upcoming.length > 1) {
    try {
      const { getNflCalendar } = await import('../services/nflCalendarService.js')
      const cal = await getNflCalendar()
      const allWeeks = [...(cal.preseason || []), ...(cal.regular || [])]
      const todayPtStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      const currentWeek = allWeeks.find((w) => w.start <= todayPtStr && w.end >= todayPtStr)
        || allWeeks.find((w) => w.start > todayPtStr)
      if (currentWeek) {
        const filtered = out.nfl.upcoming.filter((g) => {
          const gDay = toSportsDay(g.starts_at)
          return gDay >= currentWeek.start && gDay <= currentWeek.end
        })
        if (filtered.length) out.nfl.upcoming = filtered
      }
    } catch { /* week filter best-effort */ }
  }

  // AP Top 25 ranks for NCAAF strip games so the landing scoreboard
  // can elevate marquee matchups the same way the drill-in does.
  const anyNcaaf = out.ncaaf.live.length + out.ncaaf.upcoming.length + out.ncaaf.recent.length > 0
  if (anyNcaaf) {
    try {
      await attachNcaafRanks([...out.ncaaf.live, ...out.ncaaf.upcoming, ...out.ncaaf.recent]
        .map((g) => Object.assign(g, { sport_key: 'americanfootball_ncaaf' })))

      // Constrain the strip to CURRENT week only — otherwise the
      // rank-sort surfaces Week 2's Ohio State-Texas above every
      // Week 1 game and the strip stops matching what's actually
      // "up next". Look up the current week's date window via the
      // ncaaf calendar; if the current week has zero games left,
      // fall through to the next upcoming week instead.
      const { getNcaafCalendar } = await import('../services/ncaafCalendarService.js')
      const cal = await getNcaafCalendar()
      const todayPtStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      const currentWeek = (cal.regular || []).find((w) => w.start <= todayPtStr && w.end >= todayPtStr)
        || (cal.regular || []).find((w) => w.start > todayPtStr)
      if (currentWeek) {
        const inCurrentWeek = (g) => {
          const gDay = toSportsDay(g.starts_at)
          return gDay >= currentWeek.start && gDay <= currentWeek.end
        }
        const filtered = out.ncaaf.upcoming.filter(inCurrentWeek)
        // If the current week is fully in the past for upcoming purposes,
        // don't lie by leaving upcoming empty — keep the broader window.
        if (filtered.length) out.ncaaf.upcoming = filtered
      }

      // Sort each bucket by matchup importance and trim to the strip
      // display limit. Server-side sort guarantees the top X marquee
      // games survive — client sort alone can only reorder what
      // the strip already sent.
      const score = (g) => ((g.home_rank || 26) + (g.away_rank || 26))
      const rank = (a, b) => score(a) - score(b) || new Date(a.starts_at) - new Date(b.starts_at)

      // Reserve the nearest gameday, then spend what's left on marquee games.
      //
      // Ranking across the whole window let matchups a week out bury
      // everything imminent: ESPN's Week 1 spans 17 days, so 95 games
      // competed for 15 slots and only ONE of the eight games on the nearest
      // Saturday survived. But sorting purely by day is the opposite
      // failure — the nearest days fill every slot with filler and #1 Ohio
      // State disappears from the landing page entirely.
      //
      // So: every game on the soonest gameday is guaranteed (rank-ordered
      // within it), and the remaining slots go to the best matchups from
      // later days. "Up next" stays honest without losing the games people
      // actually open the app for.
      const dayOf = (g) => toSportsDay(g.starts_at)
      const sortedUpcoming = [...out.ncaaf.upcoming].sort(rank)
      const nearestDay = sortedUpcoming.length
        ? sortedUpcoming.map(dayOf).sort()[0]
        : null
      const nearest = sortedUpcoming.filter((g) => dayOf(g) === nearestDay)
      const later = sortedUpcoming.filter((g) => dayOf(g) !== nearestDay)
      out.ncaaf.upcoming = [
        ...nearest.slice(0, NCAAF_STRIP_DISPLAY),
        ...later.slice(0, Math.max(0, NCAAF_STRIP_DISPLAY - nearest.length)),
      ]
      out.ncaaf.live = [...out.ncaaf.live].sort(rank)
      out.ncaaf.recent = [...out.ncaaf.recent].sort(rank)
    } catch { /* rank attachment is best-effort */ }
  }

  // Teams absent from /standings (every FCS side in a college game) take
  // their record from the scoreboard instead. Per sport column, since the
  // filler is keyed by sport + date.
  await Promise.all(Object.entries(shortToFullForRecords).map(([short, full]) => {
    const col = out[short]
    if (!col) return null
    return fillMissingRecords([...col.live, ...col.upcoming, ...col.recent], full)
  }))

  // Short cache header — clients also poll but this dampens repeat
  // landing-page hits from the same session/CDN.
  res.set('Cache-Control', 'public, max-age=15')
  res.json(out)
})

// NFL schedule for the week scrubber. Returns the ordered week list
// (PRE 1-3 from ESPN's calendar + WEEK 1-18 from ESPN's calendar)
// plus the current NFL week + season_type. Prior versions derived
// preseason from the games table, but the odds API only publishes
// ~1-2 weeks ahead so PRE 2/3 were missing until a few days out.
router.get('/nfl-schedule', async (req, res) => {
  const { getNflCalendar } = await import('../services/nflCalendarService.js')
  const cal = await getNflCalendar()
  const weeks = [...cal.preseason, ...cal.regular]

  // Current week + season_type — matched by date window, same as the NCAAF
  // endpoint below.
  //
  // This used to call getCurrentNflWeek(), which answers a DIFFERENT
  // question for the TD Pass contest: "what's the next REGULAR week, and
  // has regular Week 1 kicked off yet." Mid-preseason that returns
  // { week: 1, isPreSeason: true } — regular Week 1 — which got relabeled
  // as PRE 1 here. So the scrubber sat on preseason Week 1 for the whole
  // preseason regardless of the actual date. getCurrentNflWeek is left
  // alone; it's still correct for the gating it was written for.
  const todayPtStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  let currentWeek = weeks.find((w) => w.start <= todayPtStr && w.end >= todayPtStr)
  // Gaps (offseason, or a seam between calendars) fall forward to the next
  // week that hasn't started, then back to the final week once the season
  // is over — never null, so the client's PRE-1 fallback stays unreachable.
  if (!currentWeek) currentWeek = weeks.find((w) => w.start > todayPtStr) || weeks[weeks.length - 1]
  const current = currentWeek
    ? { season: cal.season, week: currentWeek.week, season_type: currentWeek.season_type }
    : null

  res.set('Cache-Control', 'public, max-age=300')
  res.json({ season: cal.season, current, weeks })
})

// All games for one NFL (season, week). Both regular and preseason
// weeks pull their date window from ESPN's calendar (see
// nflCalendarService); we then query the games table for anything
// in that window. Games with no odds yet just won't appear, which
// is fine — the scrubber button still shows so the user knows the
// week exists.
router.get('/nfl-week', async (req, res) => {
  const week = Number(req.query.week)
  const seasonType = String(req.query.type || 'regular').toLowerCase() // 'pre' | 'regular'
  if (!week) return res.status(400).json({ error: 'week required' })

  const { getNflWeekWindow } = await import('../services/nflCalendarService.js')
  const window = await getNflWeekWindow(week, seasonType)
  if (!window) return res.json([])

  const startUtc = `${window.start}T00:00:00Z`
  const endD = new Date(`${window.end}T00:00:00Z`)
  endD.setUTCDate(endD.getUTCDate() + 2)
  const endUtc = endD.toISOString()

  const sportKeys = seasonType === 'pre' ? ['americanfootball_nfl_preseason'] : ['americanfootball_nfl']
  const { data: sports } = await supabase.from('sports').select('id, key').in('key', sportKeys)
  const sportIds = (sports || []).map((s) => s.id)
  if (!sportIds.length) return res.json([])

  const liveStaleCutoff = new Date(Date.now() - LIVE_STALE_CUTOFF_MS).toISOString()
  const [liveRes, weekRes] = await Promise.all([
    supabase
      .from('games')
      .select('id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .eq('status', 'live')
      .gte('updated_at', liveStaleCutoff)
      .order('starts_at', { ascending: true }),
    supabase
      .from('games')
      .select('id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .in('status', ['upcoming', 'final'])
      .gte('starts_at', startUtc)
      .lt('starts_at', endUtc)
      .order('starts_at', { ascending: true }),
  ])
  if (liveRes.error || weekRes.error) return res.status(500).json({ error: 'nfl-week fetch failed' })

  await getTeamRecords('americanfootball_nfl')
  const seen = new Set()
  const out = []
  for (const g of liveRes.data || []) { seen.add(g.id); out.push(shape(g, 'americanfootball_nfl')) }
  for (const g of weekRes.data || []) { if (!seen.has(g.id)) out.push(shape(g, 'americanfootball_nfl')) }
  await fillMissingRecords(out, 'americanfootball_nfl')
  out.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))

  res.set('Cache-Control', 'public, max-age=15')
  res.json(out)
})

// NCAAF schedule + current-week helper — mirrors /nfl-schedule so the
// drill-in can render a week scrubber for college football instead of
// the 7-day date strip. Week windows sourced from ESPN's calendar.
router.get('/ncaaf-schedule', async (req, res) => {
  const { getNcaafCalendar } = await import('../services/ncaafCalendarService.js')
  const cal = await getNcaafCalendar()
  const weeks = cal.regular
  // "Current" derived from calendar windows against now (PT).
  const todayPt = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const current = weeks.find((w) => w.start <= todayPt && w.end >= todayPt)
    || weeks.find((w) => w.start > todayPt) // pre-season: highlight week 1
    || weeks[weeks.length - 1] // post-season: last week
    || null
  res.set('Cache-Control', 'public, max-age=300')
  res.json({
    season: cal.season,
    current: current ? { season: cal.season, week: current.week, season_type: 'regular' } : null,
    weeks,
  })
})

// All games for one NCAAF (season, week). Same shape as /nfl-week.
router.get('/ncaaf-week', async (req, res) => {
  const week = Number(req.query.week)
  if (!week) return res.status(400).json({ error: 'week required' })

  const { getNcaafWeekWindow } = await import('../services/ncaafCalendarService.js')
  const window = await getNcaafWeekWindow(week)
  if (!window) return res.json([])

  const startUtc = `${window.start}T00:00:00Z`
  const endD = new Date(`${window.end}T00:00:00Z`)
  endD.setUTCDate(endD.getUTCDate() + 2)
  const endUtc = endD.toISOString()

  const { data: sports } = await supabase.from('sports').select('id, key').eq('key', 'americanfootball_ncaaf')
  const sportIds = (sports || []).map((s) => s.id)
  if (!sportIds.length) return res.json([])

  const liveStaleCutoff = new Date(Date.now() - LIVE_STALE_CUTOFF_MS).toISOString()
  const [liveRes, weekRes] = await Promise.all([
    supabase
      .from('games')
      .select('id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .eq('status', 'live')
      .gte('updated_at', liveStaleCutoff)
      .order('starts_at', { ascending: true }),
    supabase
      .from('games')
      .select('id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .in('status', ['upcoming', 'final'])
      .gte('starts_at', startUtc)
      .lt('starts_at', endUtc)
      .order('starts_at', { ascending: true }),
  ])
  if (liveRes.error || weekRes.error) return res.status(500).json({ error: 'ncaaf-week fetch failed' })

  const seen = new Set()
  const out = []
  for (const g of liveRes.data || []) { seen.add(g.id); out.push(shape(g, 'americanfootball_ncaaf')) }
  for (const g of weekRes.data || []) { if (!seen.has(g.id)) out.push(shape(g, 'americanfootball_ncaaf')) }
  await fillMissingRecords(out, 'americanfootball_ncaaf')
  out.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))

  // Attach AP Top 25 ranks. Standings table already has team_id
  // per row + team_name / short_name, so use it to bridge each
  // game's home_team / away_team → espn_team_id → rank.
  try {
    const { getStandingsTable } = await import('../services/teamRecordsService.js')
    const { getNcaafApRankings } = await import('../services/ncaafRankingsService.js')
    const [standings, rankById] = await Promise.all([
      getStandingsTable('americanfootball_ncaaf'),
      getNcaafApRankings(),
    ])
    const nameToId = new Map()
    for (const row of standings || []) {
      if (!row.team_id) continue
      const id = String(row.team_id)
      if (row.team_name) nameToId.set(row.team_name.toLowerCase(), id)
      if (row.short_name) nameToId.set(row.short_name.toLowerCase(), id)
    }
    for (const g of out) {
      const homeId = nameToId.get((g.home_team || '').toLowerCase())
      const awayId = nameToId.get((g.away_team || '').toLowerCase())
      const homeRank = homeId ? rankById.get(homeId) : null
      const awayRank = awayId ? rankById.get(awayId) : null
      if (homeRank) g.home_rank = homeRank
      if (awayRank) g.away_rank = awayRank
    }
  } catch { /* rank attachment is best-effort */ }

  res.set('Cache-Control', 'public, max-age=15')
  res.json(out)
})

// Per-sport ALL games for a given PT calendar date — powers the drill-
// in `/scores/:sport` page's date scrubber. Returns upcoming, live,
// and final together (unlike /finals which is finals-only for the
// landing card's back-arrow). Same zombie-live filter as /strip so
// month-old ghost games don't leak in.
router.get('/day', async (req, res) => {
  const shortSport = String(req.query.sport || '').toLowerCase()
  const date = String(req.query.date || '')
  const full = SHORT_TO_FULL[shortSport]
  if (!full) return res.status(400).json({ error: 'sport must be one of nfl/nba/mlb/wnba/mls/ncaaf/ncaab' })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' })

  const { startUtc, endUtc } = sportsDayBoundsUtc(date)
  if (!startUtc) return res.status(400).json({ error: 'invalid date' })

  const keys = expandSportFamily(full)
  const { data: sports } = await supabase.from('sports').select('id, key').in('key', keys)
  const sportIds = (sports || []).map((s) => s.id)
  if (!sportIds.length) return res.json([])

  const liveStaleCutoff = new Date(Date.now() - LIVE_STALE_CUTOFF_MS).toISOString()

  // Two parallel queries: live rows (with staleness guard) + non-live
  // rows for the target PT day. Merge so a live game that started
  // yesterday PT still shows up on today's slate.
  const [liveRes, dayRes] = await Promise.all([
    supabase
      .from('games')
      .select('id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .eq('status', 'live')
      .gte('updated_at', liveStaleCutoff)
      .order('starts_at', { ascending: true }),
    supabase
      .from('games')
      .select('id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
      .in('sport_id', sportIds)
      .in('status', ['upcoming', 'final'])
      .gte('starts_at', startUtc)
      .lt('starts_at', endUtc)
      .order('starts_at', { ascending: true }),
  ])

  if (liveRes.error || dayRes.error) return res.status(500).json({ error: 'day fetch failed' })

  await getTeamRecords(full)

  // De-dupe: a live game will appear in liveRes AND possibly in dayRes
  // if its starts_at is today. Prefer the live row.
  const seen = new Set()
  const out = []
  for (const g of liveRes.data || []) { seen.add(g.id); out.push(shape(g, full)) }
  for (const g of dayRes.data || []) { if (!seen.has(g.id)) out.push(shape(g, full)) }
  await fillMissingRecords(out, full)
  out.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))

  await attachMlbLinescores(out, full)

  res.set('Cache-Control', 'public, max-age=15')
  res.json(out)
})

// Full standings for a sport — powers the drill-in page's sidebar.
// Uses the same ESPN standings feed that teamRecordsService caches;
// this exposes the whole table (rank, team, W, L, PCT) instead of
// just the per-team record lookup.
router.get('/standings', async (req, res) => {
  const shortSport = String(req.query.sport || '').toLowerCase()
  const full = SHORT_TO_FULL[shortSport]
  if (!full) return res.status(400).json({ error: 'sport must be one of nfl/nba/mlb/wnba/mls/ncaaf/ncaab' })

  const { getStandingsTable } = await import('../services/teamRecordsService.js')
  const standings = await getStandingsTable(full)
  // Attach AP Top 25 rank for NCAAF so the sidebar can render "#5"
  // badges next to team names.
  if (shortSport === 'ncaaf' && standings.length) {
    const { getNcaafApRankings } = await import('../services/ncaafRankingsService.js')
    const rankById = await getNcaafApRankings()
    for (const row of standings) {
      const id = row.team_id ? String(row.team_id) : null
      const rank = id ? rankById.get(id) : null
      if (rank) row.rank = rank
    }
  }
  res.set('Cache-Control', 'public, max-age=300')
  res.json(standings)
})

// Per-sport stat leaders — top 10 per category, categories tailored
// per sport (see statLeadersService.SPORT_CONFIG). Powers the landing
// card's top-3 preview and the drill-in page's full leaders block.
// 5-min cache header; ESPN data underneath is refreshed once an hour
// per sport by the service's in-memory cache.
router.get('/leaders', async (req, res) => {
  const shortSport = String(req.query.sport || '').toLowerCase()
  const full = SHORT_TO_FULL[shortSport]
  if (!full) return res.status(400).json({ error: 'sport must be one of nfl/nba/mlb/wnba/mls/ncaaf/ncaab' })
  const { getStatLeaders } = await import('../services/statLeadersService.js')
  const data = await getStatLeaders(full)
  res.set('Cache-Control', 'public, max-age=300')
  res.json(data)
})

// Player search for a sport's drill-in page, so the stat leaders list is a
// starting point rather than the only way in. Returns just enough to open
// PlayerDetailModal, which takes an ESPN athlete id and fetches the rest
// itself — name, id, and a team hint for the cases where the id is null.
//
// Where the names come from differs by sport, and so does how good the
// result looks:
//
//   NFL   nfl_players — a real roster table, so position, team and headshot
//         all come along.
//   rest  the DFS stat tables, which are the only per-player record we keep
//         for those sports. They are PER-GAME rows (69k for MLB), so the
//         distinct-player collapse happens here, and they carry no team or
//         position — names only.
//
// Not a free-text search over everything: a bare prefix with no sport would
// have to scan four tables, and the drill-in always knows its sport.
router.get('/players/search', async (req, res) => {
  const shortSport = String(req.query.sport || '').toLowerCase()
  const q = String(req.query.q || '').trim()
  const full = SHORT_TO_FULL[shortSport]
  if (!full) return res.status(400).json({ error: 'sport must be one of nfl/nba/mlb/wnba/mls/ncaaf/ncaab' })
  // Two characters is where a prefix stops matching half the league. Below
  // that the list is noise and the query is expensive for nothing.
  if (q.length < 2) return res.json([])

  const like = `%${q}%`

  if (full === 'americanfootball_nfl') {
    const { data, error } = await supabase
      .from('nfl_players')
      .select('espn_id, full_name, position, team, headshot_url')
      .ilike('full_name', like)
      .not('team', 'is', null)   // free agents and retired rows are noise here
      .limit(20)
    throwIfInfra(error)
    return res.json((data || []).map((p) => ({
      espn_player_id: p.espn_id ? String(p.espn_id) : null,
      player_name: p.full_name,
      position: p.position || null,
      team: p.team || null,
      headshot_url: p.headshot_url || null,
    })))
  }

  const STAT_TABLE = {
    basketball_nba: 'nba_dfs_player_stats',
    baseball_mlb: 'mlb_dfs_player_stats',
    basketball_wnba: 'wnba_dfs_player_stats',
  }
  const table = STAT_TABLE[full]
  // MLS, NCAAF and NCAAB keep no per-player table of ours. Empty beats a
  // 500, and the search box simply finds nothing there.
  if (!table) return res.json([])

  // Over-fetch because these are per-game rows: one player owns dozens of
  // them, so 20 rows could be a single name. Newest first so an active
  // player beats someone who last appeared two seasons ago.
  const { data, error } = await supabase
    .from(table)
    .select('espn_player_id, player_name, game_date')
    .ilike('player_name', like)
    .order('game_date', { ascending: false })
    .limit(400)
  throwIfInfra(error)

  const seen = new Set()
  const out = []
  for (const r of data || []) {
    const key = r.espn_player_id || r.player_name
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      espn_player_id: r.espn_player_id ? String(r.espn_player_id) : null,
      player_name: r.player_name,
      position: null,
      team: null,
      headshot_url: null,
    })
    if (out.length >= 20) break
  }
  res.json(out)
})

// Per-sport historical finals for a given PT calendar date. Powers
// the Final section's date scrubber on the landing card — user taps
// the left arrow, we hit this with date=YYYY-MM-DD.
//
// Cache header is generous (5min) because finals for a completed
// past day never change — no reason to keep hitting the DB.
router.get('/finals', async (req, res) => {
  const shortSport = String(req.query.sport || '').toLowerCase()
  const date = String(req.query.date || '')
  const full = SHORT_TO_FULL[shortSport]
  if (!full) return res.status(400).json({ error: 'sport must be one of nfl/nba/mlb/wnba/mls/ncaaf/ncaab' })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' })

  const { startUtc, endUtc } = sportsDayBoundsUtc(date)
  if (!startUtc) return res.status(400).json({ error: 'invalid date' })

  const keys = expandSportFamily(full)
  const { data: sports } = await supabase.from('sports').select('id, key').in('key', keys)
  const sportIds = (sports || []).map((s) => s.id)
  if (!sportIds.length) return res.json([])

  const { data: games, error } = await supabase
    .from('games')
    .select('id, sport_id, home_team, away_team, home_score, away_score, live_home_score, live_away_score, period, clock, starts_at, status')
    .in('sport_id', sportIds)
    .eq('status', 'final')
    .gte('starts_at', startUtc)
    .lt('starts_at', endUtc)
    .order('starts_at', { ascending: false })
  if (error) return res.status(500).json({ error: error.message })

  // Warm the record cache for the requested sport before mapping.
  await getTeamRecords(full)
  const shaped = (games || []).map((g) => shape(g, full))
  await attachMlbLinescores(shaped, full)
  await fillMissingRecords(shaped, full)
  res.set('Cache-Control', 'public, max-age=300')
  res.json(shaped)
})

function emptyCol() {
  return { live: [], upcoming: [], recent: [] }
}

function shape(g, sportFullKey) {
  const homeRec = sportFullKey ? lookupRecord(sportFullKey, g.home_team) : null
  const awayRec = sportFullKey ? lookupRecord(sportFullKey, g.away_team) : null
  const homeShort = sportFullKey ? lookupShortName(sportFullKey, g.home_team) : null
  const awayShort = sportFullKey ? lookupShortName(sportFullKey, g.away_team) : null
  // syncLiveScores writes in-progress scores to live_home_score /
  // live_away_score (a shadow column), and only copies them into
  // home_score / away_score when the game finalizes. So for live
  // games, prefer the live_* column; for finals, prefer home_score.
  const isLive = g.status === 'live'
  const homeScore = isLive
    ? (g.live_home_score ?? g.home_score)
    : (g.home_score ?? g.live_home_score)
  const awayScore = isLive
    ? (g.live_away_score ?? g.away_score)
    : (g.away_score ?? g.live_away_score)
  return {
    id: g.id,
    // Full names retained so the client can fall back if a short
    // name isn't in the record cache yet (first request per sport
    // per server-restart).
    home_team: g.home_team,
    away_team: g.away_team,
    // City-stripped display names (Lions, Braves, Red Sox) — nicer
    // to render on the strip than 'Detroit Lions'.
    home_short: homeShort,
    away_short: awayShort,
    home_score: homeScore,
    away_score: awayScore,
    starts_at: g.starts_at,
    status: g.status,
    period: g.period ?? null,
    clock: g.clock ?? null,
    home_record: homeRec ? formatRecord(homeRec) : null,
    away_record: awayRec ? formatRecord(awayRec) : null,
  }
}

function formatRecord(r) {
  if (r.t > 0) return `${r.w}-${r.l}-${r.t}`
  return `${r.w}-${r.l}`
}

// For MLB games, look up R/H/E from cached ESPN scoreboard data
// (see mlbLinescoresService). One ESPN call per unique date; each
// game's row gets a { home, away } { r, h, e } block attached.
// Applies to both live and final games — the linescore service
// short-TTLs today's cache so live hits/errors stay fresh.
async function attachMlbLinescores(games, sportFullKey) {
  if (sportFullKey !== 'baseball_mlb') return
  const dates = new Set()
  for (const g of games) {
    if (g.status === 'final' || g.status === 'live') dates.add(toSportsDay(g.starts_at))
  }
  await Promise.all([...dates].map((d) => warmMlbLinescores(d)))
  for (const g of games) {
    if (g.status !== 'final' && g.status !== 'live') continue
    const d = toSportsDay(g.starts_at)
    const ls = await getMlbLinescoreForGame(d, g.away_team, g.home_team)
    if (ls) g.linescore = ls
  }
}

// Teams the standings endpoint doesn't list get their record from the
// scoreboard instead. This is structural for college football — /standings
// is FBS-only, so an FCS visitor like Montana is never in it and their row
// rendered with a blank record beside an opponent that had one.
//
// Only fills gaps: a team already resolved from standings is left alone, so
// the league table stays the single source for everyone it covers.
async function fillMissingRecords(games, sportFullKey) {
  if (!sportFullKey) return
  const needed = games.filter((g) => !g.home_record || !g.away_record)
  if (!needed.length) return

  const dates = new Set(needed.map((g) => toSportsDay(g.starts_at)).filter(Boolean))
  await Promise.all([...dates].map((d) => warmScoreboardRecords(sportFullKey, d)))

  for (const g of needed) {
    const d = toSportsDay(g.starts_at)
    if (!g.home_record) g.home_record = lookupScoreboardRecord(sportFullKey, d, g.home_team)
    if (!g.away_record) g.away_record = lookupScoreboardRecord(sportFullKey, d, g.away_team)
  }
}

// Per-game post-game box score for the tap-in modal. Public (no auth)
// like the rest of /scores — same reason: this is visible to logged-out
// users clicking a final card. Returns null when we can't resolve an
// ESPN event id (rare: pre-season, obscure teams).
router.get('/box/:game_id', async (req, res) => {
  const { getBoxScore } = await import('../services/boxScoreService.js')
  const data = await getBoxScore(req.params.game_id)
  if (!data) return res.status(404).json({ error: 'box score not available' })
  res.set('Cache-Control', 'public, max-age=30')
  res.json(data)
})

export default router
