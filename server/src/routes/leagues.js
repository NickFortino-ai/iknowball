import { Router } from 'express'
import { isUnavailable } from '../utils/injuryStatus.js'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { fetchAll } from '../utils/fetchAll.js'
import { salaryCapStartsForPairs, salaryCapTargetWeek } from '../utils/salaryCapStart.js'
import {
  createLeague,
  joinLeague,
  getMyLeagues,
  getLeagueDetails,
  updateLeague,
  deleteLeague,
  getLeagueMembers,
  getLeagueStandings,
  getLeagueWeeks,
  leaveLeague,
  removeMember,
  selectPickemGames,
  isSalaryCapJoinOpen,
} from '../services/leagueService.js'
import {
  sendInvitation,
  getLeagueInvitations,
  inviteAllUsers,
} from '../services/invitationService.js'
import { sendLeagueInviteEmail } from '../services/emailService.js'
import { createCommissionerReport, listReportsForCommissioner, postReportMessage, markCommissionerReportsRead } from '../services/commissionerReportService.js'
import { getLockedTeamSet } from '../services/tdPassService.js'
import {
  submitSurvivorPick,
  submitTouchdownPick,
  deleteSurvivorPick,
  getSurvivorBoard,
  getUsedTeams,
  settleSurvivorLeague,
} from '../services/survivorService.js'
import {
  submitLeaguePick,
  deleteLeaguePick,
  getLeaguePicks,
  getLeagueGames,
} from '../services/leaguePickService.js'
import {
  getBoard,
  claimSquare,
  unclaimSquare,
  randomAssignSquares,
  lockDigits,
  scoreQuarter,
  updateBoardSettings,
} from '../services/squaresService.js'
import {
  getTournament,
  getBracketEntry,
  getEntryByUser,
  getAllEntries,
  submitBracket,
  getTemplates,
  getUserEntriesForTemplate,
  updateBracketTournament,
} from '../services/bracketService.js'
import { renewLeague, getLeagueLineage, getLineageSeasonStandings } from '../services/fantasyService.js'

const router = Router()

// ============================================
// Public (unauthenticated) routes
// ============================================

router.get('/preview/:code', async (req, res) => {
  const code = req.params.code.toUpperCase()
  const { data: league, error } = await supabase
    .from('leagues')
    .select('id, name, format, sport, status, max_members, backdrop_image, backdrop_y, commissioner_id, users!leagues_commissioner_id_fkey(username, display_name)')
    .eq('invite_code', code)
    .single()

  if (error || !league) {
    return res.status(404).json({ error: 'Invalid invite code' })
  }

  const { count } = await supabase
    .from('league_members')
    .select('id', { count: 'exact', head: true })
    .eq('league_id', league.id)

  const { id: _, ...preview } = league
  res.json({ ...preview, member_count: count || 0 })
})

// ============================================
// League CRUD
// ============================================

const createLeagueSchema = z.object({
  name: z.string().min(1).max(50),
  format: z.enum(['pickem', 'survivor', 'squares', 'bracket', 'fantasy', 'nba_dfs', 'mlb_dfs', 'wnba_dfs', 'hr_derby', 'strikeouts', 'three_point', 'wnba_three_point', 'sacks', 'ints', 'tackles', 'receptions', 'td_pass']),
  sport: z.enum(['americanfootball_nfl', 'basketball_nba', 'baseball_mlb', 'basketball_ncaab', 'americanfootball_ncaaf', 'basketball_wnba', 'basketball_wncaab', 'icehockey_nhl', 'soccer_usa_mls', 'soccer_world_cup', 'americanfootball_ufl', 'all']),
  duration: z.enum(['this_week', 'custom_range', 'full_season']).optional(),
  starts_at: z.string().optional(),
  ends_at: z.string().optional(),
  max_members: z.number().int().min(2).optional(),
  visibility: z.enum(['open', 'closed']).optional(),
  joins_locked_at: z.string().optional(),
  backdrop_image: z.string().optional(),
  settings: z.object({
    games_per_week: z.number().int().min(1).optional(),
    lives: z.number().int().min(1).max(2).optional(),
    all_eliminated_survive: z.boolean().optional(),
    pick_frequency: z.enum(['daily', 'weekly']).optional(),
    lock_odds_at: z.enum(['game_start', 'submission']).optional(),
    winner_bonus: z.number().int().min(0).optional(),
    runner_up_bonus: z.number().int().min(0).optional(),
    game_id: z.string().uuid().optional(),
    assignment_method: z.enum(['self_select', 'random']).optional(),
    points_per_quarter: z.array(z.number().int().min(0)).length(4).optional(),
    row_team_name: z.string().min(1).max(50).optional(),
    col_team_name: z.string().min(1).max(50).optional(),
    template_id: z.string().uuid().optional(),
    locks_at: z.string().optional(),
  }).optional(),
  fantasy_settings: z.object({
    format: z.enum(['traditional', 'salary_cap', 'hr_derby', 'strikeouts', 'three_point', 'wnba_three_point', 'sacks', 'ints', 'tackles', 'receptions']).optional(),
    pick_reuse: z.enum(['weekly', 'season', '1', '2', '3', '4', 'unlimited']).optional(),
    scoring_format: z.enum(['ppr', 'half_ppr', 'standard']).optional(),
    // .nullable() so the client can explicitly send `null` to signal
    // "no fixed team count" — salary-cap fantasy leaves this field
    // deliberately null because H2H matchup shape doesn't apply. Same
    // idea for single_week on salary-cap "This Week" leagues.
    num_teams: z.number().int().min(2).max(20).nullable().optional(),
    draft_pick_timer: z.number().int().optional(),
    waiver_type: z.enum(['priority', 'rolling', 'faab']).optional(),
    faab_starting_budget: z.number().int().min(1).max(10000).optional(),
    trade_review: z.enum(['commissioner', 'none']).optional(),
    salary_cap: z.number().int().min(10000).max(200000).optional(),
    season_type: z.enum(['full_season', 'single_week', 'custom_range']).optional(),
    champion_metric: z.enum(['total_points', 'most_wins']).optional(),
    single_week: z.number().int().min(1).max(18).nullable().optional(),
    playoff_teams: z.number().int().optional(),
    // NFL week trading closes. Resolved to a date by createFantasySettings;
    // null means no deadline, which is what every league had before this
    // existed because nothing could set one.
    trade_deadline_week: z.number().int().min(1).max(18).nullable().optional(),
  }).passthrough().optional(),
  // .passthrough() so client-side fields like draft_date, draft_mode,
  // draft_location, roster_slots, scoring_rules, playoff_start_week,
  // and championship_week survive parsing instead of being silently
  // stripped. createFantasySettings picks out the fields it knows about
  // and ignores the rest — no risk from unknown keys sneaking through.
})

router.post('/', requireAuth, validate(createLeagueSchema), async (req, res) => {
  const league = await createLeague(req.user.id, req.validated)
  res.status(201).json(league)
})

router.get('/', requireAuth, async (req, res) => {
  const leagues = await getMyLeagues(req.user.id, req.query.tz)
  res.json(leagues)
})

// Reorder leagues
const reorderSchema = z.object({
  order: z.array(z.string().uuid()),
})

router.patch('/reorder', requireAuth, validate(reorderSchema), async (req, res) => {
  const { order } = req.validated
  const userId = req.user.id

  for (let i = 0; i < order.length; i++) {
    await supabase
      .from('league_members')
      .update({ display_order: i })
      .eq('league_id', order[i])
      .eq('user_id', userId)
  }

  res.json({ ok: true })
})

// Trophy case: user's league wins
router.get('/my-wins', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('bonus_points')
    .select('id, league_id, type, label, points, created_at, leagues(name, format, sport)')
    .eq('user_id', req.user.id)
    .in('type', ['league_win', 'survivor_win'])
    .order('created_at', { ascending: false })

  if (error) throw error
  if (!data?.length) return res.json([])

  const leagueIds = [...new Set(data.filter(w => w.league_id).map(w => w.league_id))]
  const { data: members } = await supabase
    .from('league_members')
    .select('league_id')
    .in('league_id', leagueIds)

  const countMap = {}
  for (const m of members || []) {
    countMap[m.league_id] = (countMap[m.league_id] || 0) + 1
  }

  res.json(data.map(w => ({
    ...w,
    league_name: w.leagues?.name || 'Deleted League',
    league_format: w.leagues?.format || null,
    league_sport: w.leagues?.sport || null,
    member_count: countMap[w.league_id] || 0,
  })))
})

// Public bracket templates (for commissioners creating leagues)
router.get('/bracket-templates/active', requireAuth, async (req, res) => {
  const templates = await getTemplates({ sport: req.query.sport })
  res.json(templates)
})

// Open leagues the user can join
router.get('/open', requireAuth, async (req, res) => {
  const now = new Date().toISOString()

  // Get visibility=open leagues that are still joinable. Many leagues flip
  // from status='open' to status='active' the moment a start date / first
  // game has passed, but joining is gated by joins_locked_at + ends_at, not
  // by status. Showing both 'open' and 'active' lets late joiners discover
  // leagues that are already running but haven't locked picks yet.
  //
  // For most formats (fantasy / survivor / pick'em / bracket / squares) we
  // ALSO hide leagues whose starts_at has passed — even if the commissioner
  // left a grace window via joins_locked_at, a league that already started
  // reads as stale on the "Join an Open League" rail.
  //
  // Exception: DFS-style daily contests (nba_dfs / wnba_dfs / mlb_dfs /
  // hr_derby / three_point / wnba_three_point / strikeouts / sacks / ints /
  // tackles / receptions / td_pass). Their starts_at marks the scoring
  // window opening (usually early morning), while joins_locked_at marks
  // the actual first-game kickoff (early evening). Users legitimately
  // join between those two times — using starts_at as an exclusion gate
  // would hide "Trey Day"-style contests before their games have even
  // begun. Fetch the wider set first, then filter these post-query by
  // joins_locked_at + ends_at only.
  const DFS_STYLE_FORMATS = new Set([
    'nba_dfs', 'wnba_dfs', 'mlb_dfs', 'hr_derby', 'three_point',
    'wnba_three_point', 'strikeouts', 'sacks', 'ints', 'tackles',
    'receptions', 'td_pass',
  ])
  const { data: rawLeagues, error } = await supabase
    .from('leagues')
    .select('id, name, format, sport, status, max_members, commissioner_id, starts_at, ends_at, joins_locked_at, duration, settings, backdrop_image, backdrop_y, created_at, users!leagues_commissioner_id_fkey(display_name, username)')
    .eq('visibility', 'open')
    .in('status', ['open', 'active'])
    // Survivor is exempt from the joins_locked_at gate here and filtered
    // below instead. For football survivor the server sets joins_locked_at
    // to the FIRST KICKOFF of the opening period, which on a Tuesday-anchored
    // college week is Monday night — five days before the Saturday slate the
    // week is actually about. assertLeagueJoinable has never used that date:
    // it asks whether any game in the first period is still upcoming, so the
    // league stayed joinable by invite link while vanishing from the list
    // that exists to advertise it.
    .or(`joins_locked_at.is.null,joins_locked_at.gt.${now},format.eq.survivor`)
    .or(`ends_at.is.null,ends_at.gt.${now}`)
    .order('created_at', { ascending: false })
    .limit(100)

  // Fantasy leagues use starts_at as a creation-time default that
  // doesn't reflect when the league actually begins — the real signal
  // is fantasy_settings.draft_status. A fantasy league is joinable
  // until its draft starts, regardless of starts_at. Fetch draft_status
  // for the fantasy candidates so the post-filter below can use it
  // instead of the stale starts_at.
  const fantasyIds = (rawLeagues || []).filter((l) => l.format === 'fantasy').map((l) => l.id)
  const fantasyStatusForFilter = {}
  if (fantasyIds.length) {
    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('league_id, draft_status, format, single_week, start_week')
      .in('league_id', fantasyIds)
    for (const s of settings || []) fantasyStatusForFilter[s.league_id] = s
  }

  // Salary-cap leagues close when their starting week ends. Resolve that
  // once here rather than per-league inside the filter.
  const salaryCapIds = Object.values(fantasyStatusForFilter)
    .filter((fs) => fs.format === 'salary_cap')
    .map((fs) => fs.league_id)
  const salaryCapOpen = {}
  if (salaryCapIds.length) {
    for (const id of salaryCapIds) {
      const fs = fantasyStatusForFilter[id]
      salaryCapOpen[id] = await isSalaryCapJoinOpen(salaryCapTargetWeek(fs))
    }
  }

  // Survivor: joinable while any game in the FIRST period is still ahead.
  // That is exactly the question assertLeagueJoinable asks, so the list can
  // never advertise a Join button the join endpoint will refuse — the failure
  // the salary-cap comment above describes.
  //
  // Batched into three reads for the whole candidate set rather than calling
  // the helper per league: this runs on the home page for up to 50 leagues,
  // and the helper costs two or three queries each.
  const survivorLeagues = (rawLeagues || []).filter((l) => l.format === 'survivor')
  const survivorOpen = {}
  if (survivorLeagues.length) {
    const nowMs = Date.now()
    const { data: periods } = await supabase
      .from('league_weeks')
      .select('league_id, starts_at, ends_at')
      .in('league_id', survivorLeagues.map((l) => l.id))
      .eq('week_number', 1)
    const firstPeriod = {}
    for (const p of periods || []) firstPeriod[p.league_id] = p

    // One games read covering every candidate's first-period window.
    const horizon = (periods || []).reduce(
      (max, p) => Math.max(max, new Date(p.ends_at).getTime()), nowMs,
    )
    const { data: upcoming } = await supabase
      .from('games')
      .select('sport_id, starts_at')
      .gt('starts_at', now)
      .lt('starts_at', new Date(horizon).toISOString())
    const { data: sportRows } = await supabase.from('sports').select('id, key')
    const sportKeyById = Object.fromEntries((sportRows || []).map((s) => [s.id, s.key]))

    for (const l of survivorLeagues) {
      const p = firstPeriod[l.id]
      if (!p) { survivorOpen[l.id] = false; continue }
      // First period hasn't opened yet — joinable, no game lookup needed.
      if (new Date(p.starts_at).getTime() > nowMs) { survivorOpen[l.id] = true; continue }
      const endMs = new Date(p.ends_at).getTime()
      // 'all' is a synthetic multi-sport pool with no sports row, so it
      // counts a game from any sport.
      survivorOpen[l.id] = (upcoming || []).some((g) => (
        new Date(g.starts_at).getTime() < endMs
        && (l.sport === 'all' || sportKeyById[g.sport_id] === l.sport)
      ))
    }
  }

  const leagues = (rawLeagues || []).filter((l) => {
    // Checked before the generic starts_at gate below, which would otherwise
    // drop every running survivor pool regardless of whether it still takes
    // members.
    if (l.format === 'survivor') return survivorOpen[l.id] === true
    if (l.format === 'fantasy') {
      // Traditional fantasy: joinable until the draft leaves 'pending'.
      const fs = fantasyStatusForFilter[l.id]
      if (fs && fs.format !== 'salary_cap') {
        return fs.draft_status === 'pending'
      }
      // Salary cap: the old code returned true unconditionally -- its comment
      // claimed it fell through to the DFS path, but the return short-
      // circuited that. So a salary-cap league was advertised as joinable
      // forever while assertLeagueJoinable rejected every attempt, which is
      // how "Salary and Peanut Butter" still showed a Join button in week 2.
      if (fs) return salaryCapOpen[l.id] !== false
      return true
    }
    if (!DFS_STYLE_FORMATS.has(l.format)) {
      if (l.starts_at && l.starts_at <= now) return false
    }
    return true
  }).slice(0, 50)

  if (error) throw error

  // Get member counts and check which ones the user is already in.
  // Paginate to bypass Supabase 1000-row default limit — with up to 50 leagues
  // this can easily exceed 1000 rows and silently truncate, breaking the
  // "already joined" filter and member_count.
  const leagueIds = (leagues || []).map((l) => l.id)

  async function fetchAllMembers(ids) {
    const PAGE = 1000
    let all = []
    let offset = 0
    while (true) {
      // Pull user fields too so the join-preview modal can show a top-N
      // members list ordered by IKB rank without a second roundtrip.
      const { data, error: memErr } = await supabase
        .from('league_members')
        .select('league_id, user_id, users(id, username, display_name, avatar_url, avatar_emoji, total_points, tier)')
        .in('league_id', ids)
        .range(offset, offset + PAGE - 1)
      if (memErr) throw memErr
      all = all.concat(data || [])
      if (!data || data.length < PAGE) break
      offset += PAGE
    }
    return all
  }
  const members = leagueIds.length ? await fetchAllMembers(leagueIds) : []

  const countMap = {}
  const userLeagues = new Set()
  // Members per league, sorted by IKB rank (total_points desc), capped at 10
  // for the modal preview.
  const membersByLeague = {}
  for (const m of members) {
    countMap[m.league_id] = (countMap[m.league_id] || 0) + 1
    if (m.user_id === req.user.id) userLeagues.add(m.league_id)
    if (!membersByLeague[m.league_id]) membersByLeague[m.league_id] = []
    if (m.users) membersByLeague[m.league_id].push(m.users)
  }
  for (const id of Object.keys(membersByLeague)) {
    membersByLeague[id].sort((a, b) => (b.total_points || 0) - (a.total_points || 0))
    membersByLeague[id] = membersByLeague[id].slice(0, 10)
  }

  // Pull fantasy_settings for any fantasy leagues in this batch. We need
  // draft_date/draft_status for the traditional-fantasy countdown, and
  // format/season/single_week for salary-cap cards so we can:
  //   - render 'Salary Cap Fantasy Football' vs 'Fantasy Football' on
  //     the card (users can't tell them apart otherwise), and
  //   - rewrite starts_at to the real kickoff of the league's starting
  //     week (salaryCapTargetWeek) instead of the createLeague-time
  //     `new Date()` default that would otherwise say 'Runs Aug 3 – End
  //     of season' for a league that doesn't actually start until Sep 9.
  const fantasyLeagueIds = (leagues || [])
    .filter((l) => l.format === 'fantasy')
    .map((l) => l.id)
  const draftDateByLeague = {}
  const draftStatusByLeague = {}
  const fantasyFormatByLeague = {}
  const salaryCapSeasonByLeague = {} // { leagueId: { season, week } } for salary_cap only
  if (fantasyLeagueIds.length) {
    const { data: fs } = await supabase
      .from('fantasy_settings')
      .select('league_id, draft_date, draft_status, format, season, single_week, start_week')
      .in('league_id', fantasyLeagueIds)
    for (const row of fs || []) {
      draftDateByLeague[row.league_id] = row.draft_date
      draftStatusByLeague[row.league_id] = row.draft_status
      fantasyFormatByLeague[row.league_id] = row.format || 'traditional'
      if (row.format === 'salary_cap' && row.season) {
        salaryCapSeasonByLeague[row.league_id] = {
          season: row.season,
          week: salaryCapTargetWeek(row),
        }
      }
    }
  }

  // Effective starts_at for salary_cap leagues — see utils/salaryCapStart.js
  // for why leagues.starts_at can't be trusted here. Batched by unique
  // (season, week) so a page full of Week 1 leagues costs one lookup.
  const firstGameByPair = await salaryCapStartsForPairs(
    Object.values(salaryCapSeasonByLeague).map((s) => `${s.season}:${s.week}`),
  )

  const result = (leagues || [])
    .filter((l) => !userLeagues.has(l.id)) // exclude leagues user already joined
    .filter((l) => !l.max_members || (countMap[l.id] || 0) < l.max_members) // exclude full leagues
    .map((l) => {
      const fantasyFormat = fantasyFormatByLeague[l.id] || null
      // For salary_cap leagues, prefer the Week 1 kickoff over the
      // creation-time starts_at default (which is `new Date()` at
      // createLeague and doesn't reflect when the league actually
      // begins).
      const scap = salaryCapSeasonByLeague[l.id]
      const effectiveStart = scap ? firstGameByPair.get(`${scap.season}:${scap.week}`) : null
      return {
        id: l.id,
        name: l.name,
        format: l.format,
        fantasy_format: fantasyFormat,
        sport: l.sport,
        status: l.status,
        member_count: countMap[l.id] || 0,
        max_members: l.max_members,
        commissioner: l.users?.display_name || l.users?.username || 'Unknown',
        starts_at: effectiveStart || l.starts_at,
        ends_at: l.ends_at,
        duration: l.duration,
        settings: l.settings || {},
        joins_locked_at: l.joins_locked_at,
        backdrop_image: l.backdrop_image,
        backdrop_y: l.backdrop_y ?? 50,
        draft_date: draftDateByLeague[l.id] || null,
        draft_status: draftStatusByLeague[l.id] || null,
        top_members: membersByLeague[l.id] || [],
      }
    })

  res.json(result)
})

// Available backdrop images for league creation
router.get('/backdrops', requireAuth, async (req, res) => {
  const { sport } = req.query
  const { data: backdrops } = await supabase
    .from('league_backdrops')
    .select('filename, label, formats, sort_order')
    .order('sort_order', { ascending: true, nullsFirst: false })
    .order('label')

  if (!backdrops?.length) return res.json([])

  // Exclusive filters: only show backdrops specifically tagged with this format
  const exclusiveFilters = ['touchdown_survivor', 'td_pass_competition', 'three_point_contest', 'sacks_contest', 'ints_contest', 'strikeouts_contest']
  const isExclusive = exclusiveFilters.includes(sport)
  // 'all' is the All-Sports pill (Survivor / Pick'em variant) — every backdrop
  // is fair game since the league spans every sport. Treat it like no filter.
  const isAllSports = sport === 'all'

  const filtered = sport && !isAllSports
    ? backdrops.filter((b) => {
        if (b.formats.includes(sport)) return true
        if (!isExclusive && (!b.formats?.length)) return true
        return false
      })
    : backdrops

  res.json(filtered)
})

router.get('/:id', requireAuth, async (req, res) => {
  const league = await getLeagueDetails(req.params.id, req.user.id)
  res.json(league)
})

const updateLeagueSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  max_members: z.number().int().min(2).nullable().optional(),
  settings: z.record(z.any()).optional(),
  duration: z.enum(['this_week', 'custom_range', 'full_season']).optional(),
  starts_at: z.string().optional(),
  ends_at: z.string().optional(),
  commissioner_note: z.string().max(1000).nullable().optional(),
  visibility: z.enum(['open', 'closed']).optional(),
  joins_locked_at: z.string().nullable().optional(),
  backdrop_image: z.string().nullable().optional(),
  backdrop_y: z.number().min(0).max(100).nullable().optional(),
})

router.patch('/:id', requireAuth, validate(updateLeagueSchema), async (req, res) => {
  const league = await updateLeague(req.params.id, req.user.id, req.validated)
  res.json(league)
})

router.delete('/:id', requireAuth, async (req, res) => {
  await deleteLeague(req.params.id, req.user.id)
  res.status(204).end()
})

router.patch('/:id/auto-connect', requireAuth, async (req, res) => {
  const { auto_connect } = req.body
  if (typeof auto_connect !== 'boolean') {
    return res.status(400).json({ error: 'auto_connect must be a boolean' })
  }

  const { error } = await supabase
    .from('league_members')
    .update({ auto_connect })
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)

  if (error) return res.status(500).json({ error: 'Failed to update preference' })
  res.json({ auto_connect })
})

router.post('/:id/complete', requireAuth, async (req, res) => {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id, status')
    .eq('id', req.params.id)
    .single()

  if (!league) {
    return res.status(404).json({ error: 'League not found' })
  }
  if (league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can complete a league' })
  }
  if (league.status === 'completed') {
    return res.status(400).json({ error: 'League is already completed' })
  }

  const { data, error } = await supabase
    .from('leagues')
    .update({ status: 'completed', updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single()

  if (error) throw error
  res.json(data)
})

// ============================================
// Membership
// ============================================

const joinLeagueSchema = z.object({
  invite_code: z.string().min(1),
})

router.post('/:id/join', requireAuth, validate(joinLeagueSchema), async (req, res) => {
  const league = await joinLeague(req.user.id, req.validated.invite_code)
  res.json(league)
})

// Join an open league by ID (no invite code needed)
router.post('/:id/join-open', requireAuth, async (req, res) => {
  const { data: league } = await supabase
    .from('leagues')
    .select('invite_code, visibility, joins_locked_at, status, format')
    .eq('id', req.params.id)
    .single()

  if (!league) return res.status(404).json({ error: 'League not found' })
  if (league.visibility !== 'open') return res.status(403).json({ error: 'This league is not open for public joining' })
  // Survivor is exempt: joinLeague below calls assertLeagueJoinable, which
  // decides a survivor pool on whether any game in the first period is still
  // ahead. joins_locked_at for football survivor is the first kickoff, which
  // is Monday night for a week-long college period — applying it here made
  // the public Join button refuse people the invite link let straight in.
  if (league.format !== 'survivor'
    && league.joins_locked_at && new Date(league.joins_locked_at) < new Date()) {
    return res.status(400).json({ error: 'This league is no longer accepting new members' })
  }

  const result = await joinLeague(req.user.id, league.invite_code)
  res.json(result)
})

router.get('/:id/members', requireAuth, async (req, res) => {
  const members = await getLeagueMembers(req.params.id, req.user.id)
  res.json(members)
})

router.delete('/:id/members/:userId', requireAuth, async (req, res) => {
  if (req.params.userId === req.user.id) {
    await leaveLeague(req.params.id, req.user.id)
  } else {
    await removeMember(req.params.id, req.user.id, req.params.userId)
  }
  res.status(204).end()
})

// ============================================
// Invitations
// ============================================

const sendInviteSchema = z.object({
  username: z.string().min(1),
})

router.post('/:id/invitations', requireAuth, validate(sendInviteSchema), async (req, res) => {
  const invitation = await sendInvitation(req.params.id, req.user.id, req.validated.username)
  res.status(201).json(invitation)
})

router.get('/:id/invitations', requireAuth, async (req, res) => {
  const invitations = await getLeagueInvitations(req.params.id, req.user.id)
  res.json(invitations)
})

// Platform-admin bulk invite. Declared before any other /:id/invitations/*
// handler so the literal path wins, and split into preview + send so the
// confirmation dialog can state the real number before anything is sent.
//
// Authorisation is checked inside inviteAllUsers (is_admin AND commissioner
// of this league), not here, so the preview and the send cannot drift apart.
router.get('/:id/invitations/all/preview', requireAuth, async (req, res) => {
  try {
    const summary = await inviteAllUsers(req.params.id, req.user.id, { dryRun: true })
    res.json(summary)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

router.post('/:id/invitations/all', requireAuth, async (req, res) => {
  try {
    const summary = await inviteAllUsers(req.params.id, req.user.id)
    res.json(summary)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

const emailInviteSchema = z.object({
  email: z.string().email(),
})

router.post('/:id/invitations/email', requireAuth, validate(emailInviteSchema), async (req, res) => {
  const { data: league, error: leagueError } = await supabase
    .from('leagues')
    .select('commissioner_id, name, invite_code, status')
    .eq('id', req.params.id)
    .single()

  if (leagueError || !league) {
    return res.status(404).json({ error: 'League not found' })
  }
  if (league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can send invitations' })
  }
  if (league.status === 'completed') {
    return res.status(400).json({ error: 'This league is no longer accepting members' })
  }

  await sendLeagueInviteEmail(req.validated.email, league.name, league.invite_code)
  res.json({ message: 'Invitation email sent' })
})

// Non-member asks the commissioner to invite them. Sends one notification
// to the commissioner with the requester's id pre-loaded into metadata so
// tapping it deep-links to the Invite Player modal. Idempotent per
// (commissioner, requester, league) within 24h — repeat taps don't spam.
router.post('/:id/request-invite', requireAuth, async (req, res) => {
  const { data: league, error: leagueErr } = await supabase
    .from('leagues')
    .select('id, name, status, commissioner_id, visibility')
    .eq('id', req.params.id)
    .single()

  if (leagueErr || !league) return res.status(404).json({ error: 'League not found' })
  if (league.status === 'completed') return res.status(400).json({ error: 'This league is no longer accepting members' })
  if (league.commissioner_id === req.user.id) return res.status(400).json({ error: "You're the commissioner of this league" })

  // Already a member?
  const { data: member } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', league.id)
    .eq('user_id', req.user.id)
    .maybeSingle()
  if (member) return res.status(400).json({ error: 'You are already a member of this league' })

  // Already have a pending invitation? Skip silently — they should just accept that one.
  const { data: pendingInv } = await supabase
    .from('league_invitations')
    .select('id')
    .eq('league_id', league.id)
    .eq('invited_user_id', req.user.id)
    .eq('status', 'pending')
    .maybeSingle()
  if (pendingInv) {
    return res.json({ status: 'invitation_pending', message: 'You already have a pending invitation' })
  }

  // Idempotency window — 24h. If the commissioner already saw a request from
  // this user in that window, return ok without creating a duplicate.
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const { data: recentReq } = await supabase
    .from('notifications')
    .select('id, metadata, created_at')
    .eq('user_id', league.commissioner_id)
    .eq('type', 'invite_requested')
    .gte('created_at', dayAgo)
  const dupe = (recentReq || []).find((n) =>
    n.metadata?.requesterId === req.user.id && n.metadata?.leagueId === league.id
  )
  if (dupe) {
    return res.json({ status: 'already_sent', message: 'Your request was sent — the commissioner will follow up' })
  }

  // Pull requester display name for the notification message
  const { data: requester } = await supabase
    .from('users')
    .select('username, display_name')
    .eq('id', req.user.id)
    .single()
  const handle = requester?.username || requester?.display_name || 'A user'

  const { error: notifErr } = await supabase
    .from('notifications')
    .insert({
      user_id: league.commissioner_id,
      type: 'invite_requested',
      message: `@${handle} is asking to be invited to ${league.name}`,
      metadata: { leagueId: league.id, requesterId: req.user.id, requesterUsername: requester?.username },
    })
  if (notifErr) {
    logger.error({ notifErr }, 'Failed to create invite_requested notification')
    return res.status(500).json({ error: 'Failed to send request' })
  }

  res.json({ status: 'sent' })
})

// ============================================
// Standings & Weeks
// ============================================

router.get('/:id/standings', requireAuth, async (req, res) => {
  const standings = await getLeagueStandings(req.params.id, req.user.id)
  res.json(standings)
})

router.get('/:id/weeks', requireAuth, async (req, res) => {
  const weeks = await getLeagueWeeks(req.params.id, req.user.id)
  res.json(weeks)
})

// ============================================
// Pick'em selections
// ============================================

const selectGamesSchema = z.object({
  week_id: z.string().uuid(),
  game_ids: z.array(z.string().uuid()).min(1),
})

router.post('/:id/pickem/selections', requireAuth, validate(selectGamesSchema), async (req, res) => {
  const selections = await selectPickemGames(
    req.params.id,
    req.user.id,
    req.validated.week_id,
    req.validated.game_ids
  )
  res.json(selections)
})

router.get('/:id/pickem/selections', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('pickem_selections')
    .select('*')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)

  if (error) throw error
  res.json(data)
})

// ============================================
// League Picks (new pick'em system)
// ============================================

const leaguePickSchema = z.object({
  week_id: z.string().uuid(),
  game_id: z.string().uuid(),
  picked_team: z.enum(['home', 'away']),
})

router.post('/:id/pickem/picks', requireAuth, validate(leaguePickSchema), async (req, res) => {
  const result = await submitLeaguePick(
    req.params.id,
    req.user.id,
    req.validated.week_id,
    req.validated.game_id,
    req.validated.picked_team
  )
  res.status(201).json(result)
})

router.delete('/:id/pickem/picks/:gameId', requireAuth, async (req, res) => {
  await deleteLeaguePick(req.params.id, req.user.id, req.params.gameId)
  res.status(204).end()
})

router.get('/:id/pickem/picks', requireAuth, async (req, res) => {
  const picks = await getLeaguePicks(req.params.id, req.user.id, req.query.week_id)
  res.json(picks)
})

router.get('/:id/pickem/member-picks/:userId', requireAuth, async (req, res) => {
  // Verify requester is a member
  const { data: member } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)
    .single()

  if (!member) return res.status(403).json({ error: 'Not a member of this league' })

  const picks = await getLeaguePicks(req.params.id, req.params.userId)
  // Only return settled picks
  res.json((picks || []).filter(p => p.status === 'settled'))
})

router.get('/:id/pickem/games', requireAuth, async (req, res) => {
  if (!req.query.week_id) {
    return res.status(400).json({ error: 'week_id query parameter is required' })
  }
  const games = await getLeagueGames(req.params.id, req.query.week_id)
  res.json(games)
})

// ============================================
// Survivor
// ============================================

const survivorPickSchema = z.object({
  week_id: z.string().uuid(),
  game_id: z.string().uuid(),
  picked_team: z.enum(['home', 'away']),
})

router.post('/:id/survivor/picks', requireAuth, validate(survivorPickSchema), async (req, res) => {
  const pick = await submitSurvivorPick(
    req.params.id,
    req.user.id,
    req.validated.week_id,
    req.validated.game_id,
    req.validated.picked_team
  )
  res.status(201).json(pick)
})

router.delete('/:id/survivor/picks/:weekId', requireAuth, async (req, res) => {
  await deleteSurvivorPick(req.params.id, req.user.id, req.params.weekId)
  res.status(204).end()
})

// Touchdown survivor — pick a player
const touchdownPickSchema = z.object({
  week_id: z.string().uuid(),
  player_id: z.string(),
})

router.post('/:id/survivor/touchdown-pick', requireAuth, validate(touchdownPickSchema), async (req, res) => {
  const pick = await submitTouchdownPick(
    req.params.id,
    req.user.id,
    req.validated.week_id,
    req.validated.player_id
  )
  res.status(201).json(pick)
})

// Touchdown survivor — get available NFL players
router.get('/:id/survivor/touchdown-players', requireAuth, async (req, res) => {
  const { position, q } = req.query

  let query = supabase
    .from('nfl_players')
    .select('id, full_name, position, team, headshot_url, injury_status, search_rank')
    .eq('status', 'Active')
    .not('team', 'is', null)
    .in('position', ['RB', 'WR', 'TE'])
    // search_rank first (it's how the list reads as "most relevant"), then id
    // as a deterministic tiebreaker so pagination can't skip or repeat rows.
    .order('search_rank', { ascending: true })
    .order('id', { ascending: true })

  if (position && position !== 'All') {
    query = query.eq('position', position)
  }
  if (q) {
    query = query.ilike('full_name', `%${q}%`)
  }

  // Paged, not capped. This carried a hard .limit(100) against a pool of 618
  // eligible RB/WR/TE — so 84% of the league was unreachable by browsing, and
  // only the name search could find anyone outside the top 100 by search_rank.
  // fetchAll also clears Supabase's silent 1000-row ceiling.
  const rawPlayers = await fetchAll(query)

  // Drop players who cannot take the field. `status = 'Active'` above is
  // roster status, not availability — Josh Jacobs is Active while carrying
  // injury_status 'NA' on the commissioner's exempt list, so he was offered
  // as a pick. A survivor pick is one player for one week; an IR / PUP /
  // suspended player is a guaranteed elimination, not a gamble.
  //
  // Filtered here rather than in the query: `not.in` on a nullable column
  // drops NULL rows in PostgREST, which would remove every healthy player.
  // isUnavailable is also case-insensitive, which the raw feed needs.
  const data = (rawPlayers || []).filter((p) => !isUnavailable(p.injury_status))

  // Get used player IDs for this user in this league
  const { data: usedPicks } = await supabase
    .from('survivor_picks')
    .select('player_id')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)
    .in('status', ['locked', 'survived', 'survived_wrong', 'pushed', 'eliminated'])

  const usedIds = new Set((usedPicks || []).map((p) => p.player_id).filter(Boolean))

  // Determine which NFL week the LEAGUE is currently pickable for.
  // Previously this used getCurrentNflWeek() (real-world week) which
  // broke for leagues starting later in the season — a TD Survivor
  // league opening on Sep 8 (NFL Week 1) but browsed in August was
  // showing preseason games, and every pick server-rejected as
  // 'game predates the league.' Now we walk the league's own
  // league_weeks to find the current or next-upcoming period, then
  // match against nfl_schedule using that period's date range.
  const { data: leagueWeeks } = await supabase
    .from('league_weeks')
    .select('id, week_number, starts_at, ends_at')
    .eq('league_id', req.params.id)
    .order('week_number', { ascending: true })

  const nowIso = new Date().toISOString()
  const activePeriod = (leagueWeeks || []).find((w) => w.starts_at <= nowIso && w.ends_at > nowIso)
  const nextPeriod = activePeriod || (leagueWeeks || []).find((w) => w.starts_at > nowIso)

  // Serve the UPCOMING period's players before it opens, matching what
  // standard survivor does — its pick form shows the coming week's games
  // ahead of time rather than an empty state. This used to return
  // { not_open_yet: true, players: [] }, so TD Survivor sat blank while
  // the standard pool next to it was populated.
  //
  // Safe because submitTouchdownPick already allows pre-start picks: it
  // validates against the PLAYER'S next game (starts_at >= now), not the
  // period, so an advance pick is accepted rather than rejected.
  //
  // The original bug that motivated the empty state was using the
  // real-world NFL week, which surfaced PRESEASON games in an
  // August-browsed league. Scoping to the league's own next period keeps
  // that fixed — the dates below come from league_weeks either way.
  const targetPeriod = activePeriod || nextPeriod

  // No periods at all (league schedule not generated). Return empty
  // gracefully.
  if (!targetPeriod) {
    return res.json({ not_open_yet: true, opens_at: null, players: [] })
  }

  // Find the NFL games happening during this period. Match by
  // game_date between the period's start and end.
  const startDate = targetPeriod.starts_at.slice(0, 10)
  const endDate = targetPeriod.ends_at.slice(0, 10)
  const { data: weekGames } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date')
    .gte('game_date', startDate)
    .lte('game_date', endDate)

  // Build per-team matchup info so each player row can show their
  // opponent + home/away + kickoff.
  const matchupByTeam = {}
  for (const g of weekGames || []) {
    if (g.home_team) matchupByTeam[g.home_team] = { opponent: g.away_team, is_home: true, game_date: g.game_date }
    if (g.away_team) matchupByTeam[g.away_team] = { opponent: g.home_team, is_home: false, game_date: g.game_date }
  }

  // Derive the NFL season from the period's start (nfl_player_stats
  // is keyed by season year).
  const season = new Date(targetPeriod.starts_at).getUTCFullYear()

  // Season TD aggregation for the leaderboard sort. fetchAll bypasses
  // the 1000-row cap on nfl_player_stats (~36k rows across a season).
  const tdStats = await fetchAll(
    supabase
      .from('nfl_player_stats')
      .select('player_id, rush_td, rec_td')
      .eq('season', season)
      .order('id')
  )

  const tdMap = {}
  for (const s of tdStats) {
    tdMap[s.player_id] = (tdMap[s.player_id] || 0) + (s.rush_td || 0) + (s.rec_td || 0)
  }
  const hasStats = Object.values(tdMap).some((v) => v > 0)

  // Teams whose game this period has already kicked off. The submit path
  // already refuses these — "X has already played this week" — but the list
  // was offering them anyway, so the first a manager heard of it was an error
  // after tapping. Jaxon Smith-Njigba (SEA, played Wednesday) and Kyren
  // Williams (LAR, played Thursday) were both sitting near the top of the
  // board on Sunday afternoon.
  const lockedTeams = await getLockedTeamSet()

  const players = (data || []).map((p) => {
    const matchup = matchupByTeam[p.team] || null
    return {
      ...p,
      used: usedIds.has(p.id),
      on_bye: !matchup,
      matchup,
      season_tds: tdMap[p.id] || 0,
      // Flagged rather than filtered out, matching the single-stat contests:
      // seeing who has scored is the point of a board sorted by season TDs,
      // and dropping the leaders once their game kicks off hides exactly the
      // players a manager is weighing. The submit path already refuses them.
      is_locked: lockedTeams.has(p.team),
    }
  })

  // Sort: bye-week to bottom, then by season TDs (if stats exist) or search_rank
  players.sort((a, b) => {
    if (a.on_bye !== b.on_bye) return a.on_bye ? 1 : -1
    if (hasStats) return b.season_tds - a.season_tds || (a.search_rank || 999) - (b.search_rank || 999)
    return (a.search_rank || 999) - (b.search_rank || 999)
  })

  // targetPeriod, not activePeriod — activePeriod is null before the
  // period opens and this would throw. It also has to be the upcoming
  // period's id, because the client passes period.id back as week_id
  // when submitting an advance pick.
  res.json({ players, period: { id: targetPeriod.id, week_number: targetPeriod.week_number, ends_at: targetPeriod.ends_at } })
})

router.get('/:id/survivor/board', requireAuth, async (req, res) => {
  const board = await getSurvivorBoard(req.params.id, req.user.id)
  res.json(board)
})

router.get('/:id/survivor/used-teams', requireAuth, async (req, res) => {
  const teams = await getUsedTeams(req.params.id, req.user.id)
  res.json(teams)
})

router.post('/:id/survivor/settle', requireAuth, async (req, res) => {
  const result = await settleSurvivorLeague(req.params.id, req.user.id)
  res.json({ success: true, ...result })
})

// ============================================
// Squares
// ============================================

router.get('/:id/squares/board', requireAuth, async (req, res) => {
  const board = await getBoard(req.params.id)
  res.json(board)
})

const claimSquareSchema = z.object({
  row_pos: z.number().int().min(0).max(9),
  col_pos: z.number().int().min(0).max(9),
})

router.post('/:id/squares/claim', requireAuth, validate(claimSquareSchema), async (req, res) => {
  const claim = await claimSquare(req.params.id, req.user.id, req.validated.row_pos, req.validated.col_pos)
  res.status(201).json(claim)
})

router.post('/:id/squares/unclaim', requireAuth, validate(claimSquareSchema), async (req, res) => {
  const result = await unclaimSquare(req.params.id, req.user.id, req.validated.row_pos, req.validated.col_pos)
  res.json(result)
})

router.post('/:id/squares/random-assign', requireAuth, async (req, res) => {
  const count = await randomAssignSquares(req.params.id, req.user.id)
  res.json({ assigned: count })
})

router.post('/:id/squares/lock-digits', requireAuth, async (req, res) => {
  const board = await lockDigits(req.params.id, req.user.id)
  res.json(board)
})

const scoreQuarterSchema = z.object({
  quarter: z.number().int().min(1).max(4),
  away_score: z.number().int().min(0),
  home_score: z.number().int().min(0),
})

router.post('/:id/squares/score-quarter', requireAuth, validate(scoreQuarterSchema), async (req, res) => {
  const result = await scoreQuarter(
    req.params.id,
    req.user.id,
    req.validated.quarter,
    req.validated.away_score,
    req.validated.home_score
  )
  res.json(result)
})

const updateBoardSettingsSchema = z.object({
  row_team_name: z.string().min(1).max(50).optional(),
  col_team_name: z.string().min(1).max(50).optional(),
})

router.patch('/:id/squares/board', requireAuth, validate(updateBoardSettingsSchema), async (req, res) => {
  const board = await updateBoardSettings(req.params.id, req.user.id, req.validated)
  res.json(board)
})

// ============================================
// Bracket
// ============================================

router.get('/:id/bracket/tournament', requireAuth, async (req, res) => {
  const tournament = await getTournament(req.params.id)
  res.json(tournament)
})

const updateBracketTournamentSchema = z.object({
  locks_at: z.string().optional(),
})

router.patch('/:id/bracket/tournament', requireAuth, validate(updateBracketTournamentSchema), async (req, res) => {
  const league = await getLeagueDetails(req.params.id, req.user.id)
  if (league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can update bracket settings' })
  }
  const tournament = await getTournament(req.params.id)
  const updated = await updateBracketTournament(tournament.id, req.body)
  res.json(updated)
})

router.get('/:id/bracket/entry', requireAuth, async (req, res) => {
  const tournament = await getTournament(req.params.id)
  const entry = await getBracketEntry(tournament.id, req.user.id)
  res.json(entry)
})

router.get('/:id/bracket/entries', requireAuth, async (req, res) => {
  const tournament = await getTournament(req.params.id)
  const entries = await getAllEntries(tournament.id)
  res.json(entries)
})

router.get('/:id/bracket/entries/:userId', requireAuth, async (req, res) => {
  const tournament = await getTournament(req.params.id)
  const entry = await getEntryByUser(tournament.id, req.params.userId)
  res.json(entry)
})

router.get('/:id/bracket/series-games', requireAuth, async (req, res) => {
  const { team1, team2 } = req.query
  if (!team1 || !team2) return res.status(400).json({ error: 'team1 and team2 required' })
  const league = await getLeagueDetails(req.params.id, req.user.id)
  // Get the bracket tournament's lock time — only show games after this (playoff games)
  const { data: tournament } = await supabase
    .from('bracket_tournaments')
    .select('locks_at')
    .eq('league_id', league.id)
    .single()
  // Find the sport_id for this league's sport
  const { data: sport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', league.sport)
    .single()
  if (!sport) return res.json([])
  // Query completed games between these two teams after the bracket locked (playoff games only).
  // We don't use a SQL .eq match on team names because `games.home_team` is the raw ESPN/feed
  // name (e.g. "Montréal Canadiens") while the bracket matchup stores the normalized form
  // ("Montreal Canadiens"). bracketService already strips accents the same way when counting
  // series wins — mirror that here so the per-game list isn't empty while the series score is right.
  let query = supabase
    .from('games')
    .select('id, home_team, away_team, home_score, away_score, winner, starts_at, status, season')
    .eq('sport_id', sport.id)
    .eq('status', 'final')
    .order('starts_at', { ascending: true })
  if (tournament?.locks_at) {
    query = query.gte('starts_at', tournament.locks_at)
  }
  const { data: allGames } = await query
  const stripAccents = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  const nTeam1 = stripAccents(team1)
  const nTeam2 = stripAccents(team2)
  const filtered = (allGames || []).filter((g) => {
    const nHome = stripAccents(g.home_team)
    const nAway = stripAccents(g.away_team)
    return (nHome === nTeam1 && nAway === nTeam2) || (nHome === nTeam2 && nAway === nTeam1)
  })
  // Attach top scorers for each game
  if (filtered.length) {
    const gameIds = filtered.map((g) => g.id)
    const { data: scorers } = await supabase
      .from('game_top_scorers')
      .select('game_id, team, player_name, points, headshot_url, category, stat_line')
      .in('game_id', gameIds)
    const scorerMap = {}
    for (const s of scorers || []) {
      if (!scorerMap[s.game_id]) scorerMap[s.game_id] = []
      scorerMap[s.game_id].push(s)
    }

    // On-demand backfill: fetch top scorers for final games that are missing them
    const { findESPNEventId, fetchGameTopScorers } = await import('../services/espnService.js')
    const missingGames = filtered.filter((g) => !scorerMap[g.id] && g.status === 'final')
    for (const g of missingGames) {
      try {
        const espnEventId = await findESPNEventId(league.sport, g.home_team, g.away_team, g.starts_at)
        if (!espnEventId) continue
        const fetched = await fetchGameTopScorers(league.sport, espnEventId)
        if (!fetched.length) continue
        for (const s of fetched) {
          await supabase
            .from('game_top_scorers')
            .upsert({
              game_id: g.id,
              team: s.team,
              player_name: s.playerName,
              points: s.points,
              headshot_url: s.headshotUrl,
              category: s.category || 'overall',
              stat_line: s.statLine || null,
            }, { onConflict: 'game_id,team,category' })
        }
        scorerMap[g.id] = fetched.map((s) => ({
          game_id: g.id,
          team: s.team,
          player_name: s.playerName,
          points: s.points,
          headshot_url: s.headshotUrl,
          category: s.category || 'overall',
          stat_line: s.statLine || null,
        }))
      } catch {}
    }

    for (const g of filtered) {
      g.top_scorers = scorerMap[g.id] || []
    }
  }
  res.json(filtered)
})

router.get('/:id/bracket/my-other-entries', requireAuth, async (req, res) => {
  const tournament = await getTournament(req.params.id)
  const entries = await getUserEntriesForTemplate(
    tournament.template_id,
    req.user.id,
    tournament.id
  )
  res.json(entries)
})

const submitBracketSchema = z.object({
  picks: z.array(
    z.object({
      template_matchup_id: z.string().uuid(),
      picked_team: z.string().min(1),
      // Deliberately permissive: this schema validates the BODY SHAPE and has
      // no tournament context, so it cannot know a round's best_of. It used to
      // say min(4).max(7) — the best-of-7 range — which rejected every
      // best-of-3 First Round pick (2 or 3 games) before the handler ran, with
      // a bare "Validation failed". submitBracket does the real per-round check
      // against roundSeriesConfig, which is the single source of truth.
      series_length: z.number().int().min(1).max(7).optional(),
    })
  ).min(1),
  entry_name: z.string().max(50).optional(),
  tiebreaker_score: z.number().int().min(0).max(500),
})

router.post('/:id/bracket/entry', requireAuth, validate(submitBracketSchema), async (req, res) => {
  const tournament = await getTournament(req.params.id)
  const result = await submitBracket(
    tournament.id,
    req.user.id,
    req.validated.picks,
    req.validated.entry_name,
    req.validated.tiebreaker_score
  )
  res.status(201).json(result)
})

// ============================================
// Thread (League Chat)
// ============================================

import { getThreadMessages, postThreadMessage, markThreadRead, hasUnreadMessages } from '../services/leagueThreadService.js'

const threadMessageSchema = z.object({
  // Text is optional when at least one image is attached; the service
  // enforces "must have text or image" so we can't reject empty text here.
  content: z.string().max(2000).optional().default(''),
  user_tags: z.array(z.string().uuid()).max(10).optional(),
  image_urls: z.array(z.string().url()).max(4).optional(),
})

router.get('/:id/thread', requireAuth, async (req, res) => {
  const before = req.query.before || null
  const result = await getThreadMessages(req.params.id, req.user.id, before)
  res.json(result)
})

router.post('/:id/thread', requireAuth, validate(threadMessageSchema), async (req, res) => {
  const message = await postThreadMessage(
    req.params.id,
    req.user.id,
    req.validated.content,
    req.validated.user_tags || [],
    req.validated.image_urls || []
  )
  res.status(201).json(message)
})

router.post('/:id/thread/read', requireAuth, async (req, res) => {
  await markThreadRead(req.params.id, req.user.id)
  res.status(204).end()
})

router.get('/:id/thread/unread', requireAuth, async (req, res) => {
  const unread = await hasUnreadMessages(req.params.id, req.user.id)
  res.json({ unread })
})

// Commissioner "Report a Problem" — sends a support message from the
// league commissioner directly to the admin. Admin sees these in the
// support panel and can reply, which fires a notification back.
const reportProblemSchema = z.object({
  message: z.string().min(1).max(4000),
})
router.post('/:id/report-problem', requireAuth, validate(reportProblemSchema), async (req, res) => {
  try {
    const report = await createCommissionerReport(req.params.id, req.user.id, req.validated.message)
    res.status(201).json(report)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Commissioner-side: list every report I've filed for this league (with
// hydrated message threads). Used by the ReportProblemModal to show the
// running back-and-forth with the admin.
router.get('/:id/report-problem', requireAuth, async (req, res) => {
  try {
    const reports = await listReportsForCommissioner(req.params.id, req.user.id)
    res.json(reports)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Commissioner-side: post a follow-up message to an existing report thread.
router.post('/:id/report-problem/:reportId/message', requireAuth, validate(reportProblemSchema), async (req, res) => {
  try {
    const msg = await postReportMessage(req.params.reportId, req.user.id, 'commissioner', req.validated.message)
    res.status(201).json(msg)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Commissioner-side: mark all 'replied' reports as read (flips them to
// 'open') so the unread badge on the Commish tab clears once they've
// actually opened the thread. Fires when the ReportProblemSection mounts.
router.post('/:id/report-problem/mark-read', requireAuth, async (req, res) => {
  try {
    const result = await markCommissionerReportsRead(req.params.id, req.user.id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// ============================================
// Fantasy Football
// ============================================

import {
  createFantasySettings,
  getFantasySettings,
  updateFantasySettings,
  initializeDraft,
  reorderDraft,
  startDraft,
  makeDraftPick,
  makeOfflineDraftPick,
  startOfflineDraft,
  undoLastDraftPick,
  getDraftBoard,
  getDraftQueue,
  setDraftQueue,
  pauseDraft,
  resumeDraft,
  setUserAutoDraft,
  cancelMyAutoDraft,
  getMyRankings,
  setMyRankings,
  resetMyRankings,
  getGlobalRank,
  getDraftPlayerDetail,
  getFantasyStandings,
  getRoster,
  searchAvailablePlayers,
  generateMatchups,
  autoFillLineupsForLeague,
  setFantasyLineup,
  setFantasyLineupAsCommissioner,
  addDropPlayer,
  addDropPlayerAsCommissioner,
  resolveIneligibleIr,
  dropRosterPlayer,
  proposeTrade,
  acceptTrade,
  declineTrade,
  counterTrade,
  cancelTrade,
  approveTrade,
  vetoTrade,
  getTradesForLeague,
  submitWaiverClaim,
  cancelWaiverClaim,
  reorderWaiverClaims,
  getMyWaiverClaims,
  getWaiverState,
  getWaiverStateForLeague,
  processLeagueWaivers,
  getPlayerDetail,
  getCurrentWeekMatchupMap,
  resizeFantasyLeague,
  cancelFantasyLeague,
  computeFantasyUnderfillState,
  setFantasyWeeklyLineup,
  getFantasyWeeklyLineup,
  promoteWeeklyLineup,
} from '../services/fantasyService.js'

// Get fantasy settings
router.get('/:id/fantasy/settings', requireAuth, async (req, res) => {
  const data = await getFantasySettings(req.params.id)
  res.json(data)
})

// Update fantasy settings (commissioner, pre-draft)
//
// The comment above described the intent but nothing enforced it: this
// route had requireAuth only, and updateFantasySettings does no
// authorization of its own, so ANY signed-in user could PATCH ANY
// league's scoring rules, salary cap, roster slots, team count, draft
// date or champion metric. Every other commissioner action in this file
// checks (reorderDraft, undoDraftPick, startOfflineDraft, updateLeague).
//
// Guarded here rather than in the service because this route is its only
// caller, so the service signature stays stable for future internal use.
router.patch('/:id/fantasy/settings', requireAuth, async (req, res) => {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', req.params.id)
    .single()
  if (!league) return res.status(404).json({ error: 'League not found' })
  if (league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can update league settings' })
  }
  const data = await updateFantasySettings(req.params.id, req.body)
  res.json(data)
})

// Initialize draft (randomize order, create pick slots)
// Commissioner only — same gap as draft/start had. initializeDraft takes
// only a leagueId and does no authorization, so any signed-in user could
// randomize another league's draft order.
router.post('/:id/fantasy/draft/init', requireAuth, async (req, res) => {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', req.params.id)
    .single()
  if (!league) return res.status(404).json({ error: 'League not found' })
  if (league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can set the draft order' })
  }
  const result = await initializeDraft(req.params.id)
  res.json(result)
})

// Reorder draft (commissioner only, pre-start). Body: { order: [user_id...] }
// Handles both manual reorder and "randomize again" (client shuffles + sends).
router.post('/:id/fantasy/draft/reorder', requireAuth, async (req, res) => {
  try {
    const result = await reorderDraft(req.params.id, req.user.id, req.body?.order)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Underfill state for the commissioner banner / modal
router.get('/:id/fantasy/underfill-state', requireAuth, async (req, res) => {
  try {
    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('league_id, num_teams, format')
      .eq('league_id', req.params.id)
      .single()
    if (!settings || settings.format !== 'traditional') {
      return res.json({ state: 'ok', currentCount: 0, targetEven: null, willDrop: 0 })
    }
    const { count } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', req.params.id)
    res.json(computeFantasyUnderfillState(count || 0, settings.num_teams))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Resize an underfilled league down to the closest valid even count.
// Drops the most recent N signups. Commissioner only.
router.post('/:id/fantasy/resize', requireAuth, async (req, res) => {
  try {
    const { data: league } = await supabase.from('leagues').select('commissioner_id').eq('id', req.params.id).single()
    if (!league || league.commissioner_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the commissioner can resize the league' })
    }
    const result = await resizeFantasyLeague(req.params.id, { reason: 'commissioner' })
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Cancel a fantasy league. Commissioner only.
router.post('/:id/fantasy/cancel', requireAuth, async (req, res) => {
  try {
    const { data: league } = await supabase.from('leagues').select('commissioner_id').eq('id', req.params.id).single()
    if (!league || league.commissioner_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the commissioner can cancel the league' })
    }
    const result = await cancelFantasyLeague(req.params.id, { reason: 'commissioner' })
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Renew a completed fantasy league into a fresh next-season league.
// Commissioner only. Body: { invitedUserIds: string[] } — user IDs to
// send pending invitations to (typically the prior season's members
// the commish wants back). Returns { league, alreadyRenewed } so the
// client can redirect to the new league's page.
router.post('/:id/fantasy/renew', requireAuth, async (req, res) => {
  try {
    const invitedUserIds = Array.isArray(req.body?.invitedUserIds) ? req.body.invitedUserIds : []
    const result = await renewLeague(req.params.id, req.user.id, { invitedUserIds })
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// League history: walk parent_league_id in both directions and return
// every league in the lineage with its season ordinal, status, and
// champion snapshot. Any member of the current league can view.
router.get('/:id/history', requireAuth, async (req, res) => {
  try {
    // Verify caller is a member of this league (visibility guard).
    const { data: membership } = await supabase
      .from('league_members')
      .select('id')
      .eq('league_id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle()
    if (!membership) return res.status(403).json({ error: 'League members only' })

    const lineage = await getLeagueLineage(req.params.id)
    res.json(lineage)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Full final standings for one season in a lineage. Same visibility rule.
router.get('/:id/history/:seasonLeagueId/standings', requireAuth, async (req, res) => {
  try {
    const { data: membership } = await supabase
      .from('league_members')
      .select('id')
      .eq('league_id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle()
    if (!membership) return res.status(403).json({ error: 'League members only' })

    // Extra guard: the requested season league must be in the same lineage
    // as the one the user is a member of (prevents lateral snooping).
    const lineage = await getLeagueLineage(req.params.id)
    if (!lineage.some((l) => l.id === req.params.seasonLeagueId)) {
      return res.status(404).json({ error: 'Season not in this league\'s history' })
    }

    const standings = await getLineageSeasonStandings(req.params.seasonLeagueId)
    res.json(standings)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Postpone the draft. Commissioner only. Resets the underfill notification
// dedup flags so the commish gets fresh alerts based on the new date.
router.post('/:id/fantasy/postpone-draft', requireAuth, async (req, res) => {
  try {
    const { data: league } = await supabase.from('leagues').select('commissioner_id').eq('id', req.params.id).single()
    if (!league || league.commissioner_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the commissioner can postpone the draft' })
    }
    const { draft_date } = req.body
    if (!draft_date) return res.status(400).json({ error: 'draft_date required' })
    const newDate = new Date(draft_date)
    if (isNaN(newDate.getTime())) return res.status(400).json({ error: 'Invalid draft_date' })
    if (newDate.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'New draft date must be in the future' })
    }
    await supabase
      .from('fantasy_settings')
      .update({
        draft_date: newDate.toISOString(),
        underfill_notified_3d_at: null,
        underfill_notified_1d_at: null,
        underfill_notified_10m_at: null,
        draft_pre_start_notified_at: null,
      })
      .eq('league_id', req.params.id)

    // Notify every league member that the draft has moved + nudge them
    // to invite friends so the league actually fills up before the new
    // draft date
    try {
      const { data: leagueRow } = await supabase
        .from('leagues')
        .select('name, invite_code')
        .eq('id', req.params.id)
        .single()
      const { data: members } = await supabase
        .from('league_members')
        .select('user_id')
        .eq('league_id', req.params.id)
      const { createNotification } = await import('../services/notificationService.js')
      const leagueName = leagueRow?.name || 'your league'
      for (const m of members || []) {
        if (m.user_id === req.user.id) continue // skip the commish themselves
        await createNotification(
          m.user_id,
          'fantasy_draft_postponed',
          `${leagueName} draft has been postponed. Help fill the league — invite friends to join before the new draft time!`,
          { leagueId: req.params.id, draft_date: newDate.toISOString(), inviteCode: leagueRow?.invite_code }
        )
      }
    } catch (err) {
      // Don't fail the whole request if notifications fail
    }

    res.json({ ok: true, draft_date: newDate.toISOString() })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Start the draft
// Commissioner only. startDraft takes just a leagueId and does no
// authorization of its own, and this route had requireAuth alone -- so
// any signed-in user could start ANY league's draft, days before its
// scheduled date, locking every member into a live clock they weren't
// sitting at. startOfflineDraft right below already guards this way.
router.post('/:id/fantasy/draft/start', requireAuth, async (req, res) => {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', req.params.id)
    .single()
  if (!league) return res.status(404).json({ error: 'League not found' })
  if (league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can start the draft' })
  }
  const result = await startDraft(req.params.id)
  res.json(result)
})

// Pause the draft (commissioner only)
router.post('/:id/fantasy/draft/pause', requireAuth, async (req, res) => {
  const { data: league } = await supabase.from('leagues').select('commissioner_id').eq('id', req.params.id).single()
  if (!league || league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can pause the draft' })
  }
  const result = await pauseDraft(req.params.id)
  res.json(result)
})

// Resume the draft (commissioner only)
router.post('/:id/fantasy/draft/resume', requireAuth, async (req, res) => {
  const { data: league } = await supabase.from('leagues').select('commissioner_id').eq('id', req.params.id).single()
  if (!league || league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can resume the draft' })
  }
  const result = await resumeDraft(req.params.id)
  res.json(result)
})

// Make a draft pick
router.post('/:id/fantasy/draft/pick', requireAuth, async (req, res) => {
  const { playerId } = req.body
  if (!playerId) return res.status(400).json({ error: 'playerId is required' })
  const result = await makeDraftPick(req.params.id, req.user.id, playerId)
  res.json(result)
})

// Commissioner offline pick (records on behalf of whoever is on the clock)
router.post('/:id/fantasy/draft/offline-pick', requireAuth, async (req, res) => {
  const { playerId } = req.body
  if (!playerId) return res.status(400).json({ error: 'playerId is required' })
  const result = await makeOfflineDraftPick(req.params.id, req.user.id, playerId)
  res.json(result)
})

// Start draft in offline mode (commissioner enters results after in-person draft)
router.post('/:id/fantasy/draft/start-offline', requireAuth, async (req, res) => {
  const result = await startOfflineDraft(req.params.id, req.user.id)
  res.json(result)
})

// Undo last draft pick (commissioner only)
router.post('/:id/fantasy/draft/undo', requireAuth, async (req, res) => {
  const result = await undoLastDraftPick(req.params.id, req.user.id)
  res.json(result)
})

// Get draft board
router.get('/:id/fantasy/draft', requireAuth, async (req, res) => {
  const data = await getDraftBoard(req.params.id)
  res.json(data)
})

// Fantasy traditional standings (W-L-T, PF, PA, streak)
router.get('/:id/fantasy/standings', requireAuth, async (req, res) => {
  const data = await getFantasyStandings(req.params.id)
  res.json(data)
})

// Draft-context player detail (separate from in-season player detail)
router.get('/:id/fantasy/draft-player-detail/:playerId', requireAuth, async (req, res) => {
  const data = await getDraftPlayerDetail(req.params.playerId, { leagueId: req.params.id })
  try {
    const { getPublishedBlurbsForPlayer } = await import('../services/playerBlurbService.js')
    const blurbs = await getPublishedBlurbsForPlayer(req.params.playerId)
    data.blurbs = blurbs
    if (blurbs[0]) data.blurb = blurbs[0] // back-compat for legacy field
  } catch {}
  res.json(data)
})

// Get my global rank against all teams across IKB with the same format
router.get('/:id/fantasy/global-rank', requireAuth, async (req, res) => {
  const data = await getGlobalRank(req.params.id, req.user.id)
  res.json(data)
})

// Get my custom rankings (lazily seeds from ADP on first call)
router.get('/:id/fantasy/my-rankings', requireAuth, async (req, res) => {
  const data = await getMyRankings(req.params.id, req.user.id)
  res.json(data)
})

// Replace my custom rankings
router.put('/:id/fantasy/my-rankings', requireAuth, async (req, res) => {
  const { playerIds } = req.body
  const result = await setMyRankings(req.params.id, req.user.id, playerIds || [])
  res.json(result)
})

// Reset my rankings — wipe and re-seed from current ADP
router.post('/:id/fantasy/my-rankings/reset', requireAuth, async (req, res) => {
  const result = await resetMyRankings(req.params.id, req.user.id)
  res.json(result)
})

// Get my pre-rank draft queue
router.get('/:id/fantasy/draft/queue', requireAuth, async (req, res) => {
  const data = await getDraftQueue(req.params.id, req.user.id)
  res.json(data)
})

// Replace my pre-rank draft queue
router.put('/:id/fantasy/draft/queue', requireAuth, async (req, res) => {
  const { playerIds } = req.body
  const result = await setDraftQueue(req.params.id, req.user.id, playerIds || [])
  res.json(result)
})

// Commissioner sets autodraft status for a user
router.post('/:id/fantasy/draft/autodraft', requireAuth, async (req, res) => {
  const { data: league } = await supabase.from('leagues').select('commissioner_id').eq('id', req.params.id).single()
  if (!league || league.commissioner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the commissioner can set autodraft' })
  }
  const { userId, enabled } = req.body
  if (!userId || typeof enabled !== 'boolean') return res.status(400).json({ error: 'userId and enabled are required' })
  const result = await setUserAutoDraft(req.params.id, userId, enabled)
  res.json(result)
})

// User cancels their own autodraft
router.post('/:id/fantasy/draft/autodraft/cancel', requireAuth, async (req, res) => {
  const result = await cancelMyAutoDraft(req.params.id, req.user.id)
  res.json(result)
})

// Get user's roster (with lazy promotion of pre-set weekly lineup)
router.get('/:id/fantasy/roster', requireAuth, async (req, res) => {
  try {
    // Promote pre-set weekly lineup if one exists for the current week
    const settings = await getFantasySettings(req.params.id)
    if (settings?.current_week && settings?.season) {
      await promoteWeeklyLineup(req.params.id, req.user.id, settings.current_week, settings.season)
    }
  } catch {}
  const data = await getRoster(req.params.id, req.user.id)
  res.json(data)
})

// Get another user's roster
router.get('/:id/fantasy/roster/:userId', requireAuth, async (req, res) => {
  const data = await getRoster(req.params.id, req.params.userId)
  res.json(data)
})

// Player detail (for the player modal — works for any NFL player)
router.get('/:id/fantasy/players/:playerId/detail', requireAuth, async (req, res) => {
  try {
    const data = await getPlayerDetail(req.params.id, req.params.playerId)
    // Attach full published blurb history (most recent first). The modal
    // shows the latest as Player Notes and folds the rest into a
    // "Previous notes" toggle.
    try {
      const { getPublishedBlurbsForPlayer } = await import('../services/playerBlurbService.js')
      const blurbs = await getPublishedBlurbsForPlayer(req.params.playerId)
      data.blurbs = blurbs
      if (blurbs[0]) data.blurb = blurbs[0] // back-compat
    } catch {}
    res.json(data)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Search available players
router.get('/:id/fantasy/players', requireAuth, async (req, res) => {
  const { q, position, sort } = req.query
  const data = await searchAvailablePlayers(req.params.id, q, position, sort)
  res.json(data)
})

// Player IDs that have published blurbs + the id of each player's
// LATEST published blurb. The client uses latest_id as the "seen"
// key so a newly published blurb re-triggers the unread indicator
// even if the user already opened the player's prior blurb.
// fetchAll: published-blurb count grows past 1000 over a season, and
// truncation silently hides the blurb indicator on late players.
router.get('/:id/fantasy/blurb-ids', requireAuth, async (req, res) => {
  const data = await fetchAll(
    supabase
      .from('player_blurbs')
      .select('id, player_id, created_at')
      .eq('status', 'published')
      .order('created_at', { ascending: false })
  )
  // First occurrence per player wins (rows are already newest-first).
  const seen = new Map()
  for (const r of data) {
    if (!seen.has(r.player_id)) seen.set(r.player_id, r.id)
  }
  res.json([...seen.entries()].map(([player_id, latest_id]) => ({ player_id, latest_id })))
})

// Latest published blurb CONTENT for every player on the caller's roster,
// for the "Updates" sheet on My Team. /blurb-ids above answers "who has an
// unread update" but carries no text, so the sheet needs this.
//
// `latest_id` is picked the SAME way /blurb-ids picks it — newest by
// created_at, first occurrence per player. These two must agree: the unread
// dot compares the user's stored seen-id against blurb-ids' latest_id, so if
// this endpoint nominated a different row as "latest", marking it seen would
// store an id the dot never checks and the dot would never clear.
router.get('/:id/fantasy/roster-updates', requireAuth, async (req, res) => {
  const { data: roster } = await supabase
    .from('fantasy_rosters')
    .select('player_id, slot, nfl_players(id, full_name, position, team, headshot_url, injury_status)')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)

  const playerIds = [...new Set((roster || []).map((r) => r.player_id).filter(Boolean))]
  if (!playerIds.length) return res.json([])

  // Scoped to this roster (~15 players), so unlike /blurb-ids this doesn't
  // need to page the whole published-blurb table.
  const { data: blurbs } = await supabase
    .from('player_blurbs')
    .select('id, player_id, content, created_at, published_at, generated_by')
    .eq('status', 'published')
    .in('player_id', playerIds)
    .order('created_at', { ascending: false })

  const latestByPlayer = new Map()
  for (const b of blurbs || []) {
    if (!latestByPlayer.has(b.player_id)) latestByPlayer.set(b.player_id, b)
  }

  const out = []
  for (const r of roster || []) {
    const blurb = latestByPlayer.get(r.player_id)
    if (!blurb) continue // nothing to show for a player with no published note
    out.push({
      player_id: r.player_id,
      slot: r.slot,
      player_name: r.nfl_players?.full_name || null,
      position: r.nfl_players?.position || null,
      team: r.nfl_players?.team || null,
      headshot_url: r.nfl_players?.headshot_url || null,
      injury_status: r.nfl_players?.injury_status || null,
      latest_id: blurb.id,
      content: blurb.content,
      source: blurb.generated_by,
      published_at: blurb.published_at || blurb.created_at,
    })
  }
  // Newest first. The client re-sorts unread above read; this just makes the
  // within-group order sensible.
  out.sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')))
  res.json(out)
})

// Set fantasy team name
router.patch('/:id/fantasy/team-name', requireAuth, async (req, res) => {
  const { team_name } = req.body
  if (team_name != null && typeof team_name !== 'string') return res.status(400).json({ error: 'team_name must be a string' })
  const { error } = await supabase
    .from('league_members')
    .update({ fantasy_team_name: team_name?.trim() || null })
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ updated: true })
})

// Set starting lineup (current week)
router.post('/:id/fantasy/lineup', requireAuth, async (req, res) => {
  try {
    const { slots } = req.body
    if (!Array.isArray(slots)) {
      return res.status(400).json({ error: 'slots array required: [{ player_id, slot }, ...]' })
    }
    const result = await setFantasyLineup(req.params.id, req.user.id, slots)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Commissioner override: force another user's current-week lineup.
// Authorization is enforced inside the service against league.commissioner_id.
router.post('/:id/fantasy/rosters/:userId/lineup', requireAuth, async (req, res) => {
  try {
    const { slots } = req.body
    if (!Array.isArray(slots)) {
      return res.status(400).json({ error: 'slots array required: [{ player_id, slot }, ...]' })
    }
    const result = await setFantasyLineupAsCommissioner(req.params.id, req.user.id, req.params.userId, slots)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Commissioner override: execute an add/drop on another manager's roster.
// Clear healed players off IR, dropping one roster player if the manager is
// at the active-roster cap. One call so the roster never sits in an illegal
// state, and so the manager isn't caught between "move him off IR" (needs
// room) and "drop someone" (blocked while he's on IR).
//
// Omit drop_player_id to ask: a 400 with needs_drop = true comes back, naming
// who must come off IR, and the client prompts for the drop.
router.post('/:id/fantasy/resolve-ir', requireAuth, async (req, res) => {
  try {
    // activate_player_id names ONE player on IR to move to the bench. Omitted,
    // the call clears every healed player — what the Clear IR banner wants.
    const result = await resolveIneligibleIr(
      req.params.id,
      req.user.id,
      req.body?.drop_player_id || null,
      req.body?.activate_player_id || null,
    )
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message,
      needs_drop: err.needs_drop || undefined,
      ineligible_ir_players: err.ineligible_ir_players || undefined,
    })
  }
})

router.post('/:id/fantasy/rosters/:userId/add-drop', requireAuth, async (req, res) => {
  try {
    const { add_player_id, drop_player_id } = req.body
    if (!add_player_id) {
      return res.status(400).json({ error: 'add_player_id required' })
    }
    const result = await addDropPlayerAsCommissioner(
      req.params.id,
      req.user.id,
      req.params.userId,
      add_player_id,
      drop_player_id || null,
    )
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Get pre-set weekly lineup for a future week
router.get('/:id/fantasy/lineup/week/:week', requireAuth, async (req, res) => {
  try {
    const settings = await getFantasySettings(req.params.id)
    const season = settings?.season || new Date().getUTCFullYear()
    const result = await getFantasyWeeklyLineup(req.params.id, req.user.id, parseInt(req.params.week), season)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Per-week projections + opponents for the My Team weekly nav — returns
//   { projections: { [player_id]: number }, opponents: { [team]: { opponent, is_home } } }
// so the client can overlay both onto whatever displayRoster source it
// is using (current roster, lineup history, or pre-set weekly lineup)
// when the user scrolls to a different week. Teams missing from the
// opponents map = bye week that week.
router.get('/:id/fantasy/projections/week/:week', requireAuth, async (req, res) => {
  try {
    const settings = await getFantasySettings(req.params.id)
    const season = settings?.season || new Date().getUTCFullYear()
    const week = parseInt(req.params.week)
    if (!Number.isInteger(week) || week < 1 || week > 18) {
      return res.status(400).json({ error: 'week must be 1..18' })
    }
    const projCol = settings?.scoring_format === 'ppr' ? 'pts_ppr'
      : settings?.scoring_format === 'standard' ? 'pts_std'
      : 'pts_half_ppr'
    // fetchAll on projections: ~2000+ rows per week (one per active
    // NFL player), silently truncates at 1000. Players past the cap
    // silently show 0 projection on the My Team weekly view.
    const [projRows, schedRes] = await Promise.all([
      fetchAll(
        supabase
          .from('nfl_player_projections')
          .select(`player_id, ${projCol}`)
          .eq('season', season)
          .eq('week', week)
          .order('player_id')
      ),
      supabase
        .from('nfl_schedule')
        .select('home_team, away_team, game_date')
        .eq('season', season)
        .eq('week', week),
    ])
    const projections = {}
    for (const r of projRows) {
      if (r[projCol] != null) projections[r.player_id] = Math.round(Number(r[projCol]) * 10) / 10
    }
    // Same builder the current-week roster uses, so the opponent and the
    // kickoff time on a row always describe the same game.
    const opponents = {}
    for (const [team, m] of await getCurrentWeekMatchupMap(season, week)) {
      opponents[team] = {
        opponent: m.opponent,
        is_home: m.is_home,
        starts_at: m.starts_at || null,
        game_status: m.game_status || null,
      }
    }
    // Has any game in this week kicked off yet? Drives Live tab visibility
    // on salary-cap leagues — Live only appears once there's actual live
    // action to look at. Uses the games table (Odds API) for precise
    // kickoff timestamps; falls back to game_date < today ET for any
    // schedule row the games table is missing.
    let liveStarted = false
    const dates = [...new Set((schedRes.data || []).map((r) => r.game_date).filter(Boolean))].sort()
    if (dates.length) {
      const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
      for (const d of dates) {
        if (d < todayET) { liveStarted = true; break }
      }
      if (!liveStarted) {
        const { data: nflSport } = await supabase
          .from('sports')
          .select('id')
          .eq('key', 'americanfootball_nfl')
          .single()
        if (nflSport?.id) {
          const { count } = await supabase
            .from('games')
            .select('id', { count: 'exact', head: true })
            .eq('sport_id', nflSport.id)
            .gte('starts_at', `${dates[0]}T00:00:00Z`)
            // +1 day: game_date is an ET calendar date, starts_at a UTC
            // instant, so a Monday night kickoff (game_date 09-14) lands at
            // 09-15T00:15Z and fell outside the old bound. The `d < todayET`
            // loop above doesn't cover it either -- Monday isn't < Monday --
            // so the Live tab stayed hidden through the Monday night game.
            .lt('starts_at', `${new Date(new Date(`${dates[dates.length - 1]}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10)}T23:59:59Z`)
            .lte('starts_at', new Date().toISOString())
          if (count && count > 0) liveStarted = true
        }
      }
    }
    res.json({ week, season, projections, opponents, liveStarted })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Save pre-set weekly lineup for a future week
router.post('/:id/fantasy/lineup/week/:week', requireAuth, async (req, res) => {
  try {
    const { slots } = req.body
    if (!Array.isArray(slots)) {
      return res.status(400).json({ error: 'slots array required: [{ player_id, slot }, ...]' })
    }
    const settings = await getFantasySettings(req.params.id)
    const season = settings?.season || new Date().getUTCFullYear()
    const result = await setFantasyWeeklyLineup(req.params.id, req.user.id, parseInt(req.params.week), season, slots)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Add a free agent (optionally dropping a player to make room)
router.post('/:id/fantasy/add-drop', requireAuth, async (req, res) => {
  try {
    const { add_player_id, drop_player_id } = req.body
    const result = await addDropPlayer(req.params.id, req.user.id, add_player_id, drop_player_id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Standalone drop — remove a player from your roster, leave the slot empty
router.delete('/:id/fantasy/roster/:playerId', requireAuth, async (req, res) => {
  try {
    const result = await dropRosterPlayer(req.params.id, req.user.id, req.params.playerId)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// === Transactions log ===
router.get('/:id/fantasy/transactions', requireAuth, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500)
  const { data, error } = await supabase
    .from('fantasy_transactions')
    .select('*, users(id, username, display_name, avatar_url, avatar_emoji), nfl_players(id, full_name, position, team, headshot_url)')
    .eq('league_id', req.params.id)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) return res.status(500).json({ error: error.message })
  res.json(data || [])
})

// === Trades ===
router.get('/:id/fantasy/trades', requireAuth, async (req, res) => {
  const data = await getTradesForLeague(req.params.id)
  res.json(data)
})

router.post('/:id/fantasy/trades', requireAuth, async (req, res) => {
  try {
    const { receiver_user_id, proposer_player_ids, receiver_player_ids, message, counters_trade_id, proposer_drop_player_ids } = req.body
    const result = await proposeTrade(
      req.params.id,
      req.user.id,
      receiver_user_id,
      proposer_player_ids || [],
      receiver_player_ids || [],
      message,
      counters_trade_id,
      proposer_drop_player_ids || [],
    )
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, requires_drop: err.requires_drop, drops_needed: err.drops_needed, side: err.side })
  }
})

router.post('/:id/fantasy/trades/:tradeId/accept', requireAuth, async (req, res) => {
  try {
    const dropPlayerIds = req.body?.drop_player_ids || []
    const result = await acceptTrade(req.params.tradeId, req.user.id, dropPlayerIds)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, requires_drop: err.requires_drop, drops_needed: err.drops_needed })
  }
})

router.post('/:id/fantasy/trades/:tradeId/decline', requireAuth, async (req, res) => {
  try {
    const result = await declineTrade(req.params.tradeId, req.user.id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

router.post('/:id/fantasy/trades/:tradeId/counter', requireAuth, async (req, res) => {
  try {
    const result = await counterTrade(req.params.tradeId, req.user.id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

router.post('/:id/fantasy/trades/:tradeId/cancel', requireAuth, async (req, res) => {
  try {
    const result = await cancelTrade(req.params.tradeId, req.user.id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

router.post('/:id/fantasy/trades/:tradeId/approve', requireAuth, async (req, res) => {
  try {
    const result = await approveTrade(req.params.tradeId, req.user.id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message,
      roster_over_cap: err.roster_over_cap,
      target_user_name: err.target_user_name,
      drops_needed: err.drops_needed,
    })
  }
})

router.post('/:id/fantasy/trades/:tradeId/veto', requireAuth, async (req, res) => {
  try {
    const result = await vetoTrade(req.params.tradeId, req.user.id, req.body?.reason)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// === Waivers ===
router.get('/:id/fantasy/waivers/state', requireAuth, async (req, res) => {
  const all = await getWaiverStateForLeague(req.params.id)
  const me = all.find((s) => s.user_id === req.user.id) || null
  res.json({ league: all, me })
})

router.get('/:id/fantasy/waivers/claims', requireAuth, async (req, res) => {
  const data = await getMyWaiverClaims(req.params.id, req.user.id)
  res.json(data)
})

router.post('/:id/fantasy/waivers/claims', requireAuth, async (req, res) => {
  try {
    const { add_player_id, drop_player_id, bid_amount } = req.body
    const result = await submitWaiverClaim(req.params.id, req.user.id, add_player_id, drop_player_id, bid_amount || 0)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Reorder the caller's own pending claims — most-wanted first. The resolver
// works through each manager's claims in this order, so it decides which one
// he actually ends up with when more than one could land.
router.patch('/:id/fantasy/waivers/claims/order', requireAuth, async (req, res) => {
  try {
    const result = await reorderWaiverClaims(req.params.id, req.user.id, req.body?.claim_ids)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

router.delete('/:id/fantasy/waivers/claims/:claimId', requireAuth, async (req, res) => {
  try {
    const result = await cancelWaiverClaim(req.params.claimId, req.user.id)
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

// Commissioner can manually process waivers (e.g. mid-week)
router.post('/:id/fantasy/waivers/process', requireAuth, async (req, res) => {
  // Verify commissioner
  const { data: member } = await supabase
    .from('league_members')
    .select('role')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)
    .maybeSingle()
  if (member?.role !== 'commissioner') {
    return res.status(403).json({ error: 'Only the commissioner can manually process waivers' })
  }
  const result = await processLeagueWaivers(req.params.id)
  res.json(result)
})

// Generate matchups (commissioner, after draft)
// Commissioner only. generateMatchups takes just a leagueId, and this had
// requireAuth alone -- so any signed-in user could regenerate another
// league's schedule. Mirrors the check on lineups/auto-fill below.
router.post('/:id/fantasy/matchups/generate', requireAuth, async (req, res) => {
  const { data: member } = await supabase
    .from('league_members')
    .select('role')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)
    .maybeSingle()
  if (member?.role !== 'commissioner') {
    return res.status(403).json({ error: 'Only the commissioner can generate matchups' })
  }
  const result = await generateMatchups(req.params.id)
  res.json(result)
})

// Auto-fill starting lineups from draft order (commissioner backfill — runs
// automatically post-draft via makeDraftPick, this endpoint is for re-running
// it on already-drafted leagues that drafted before the fix shipped).
router.post('/:id/fantasy/lineups/auto-fill', requireAuth, async (req, res) => {
  const { data: member } = await supabase
    .from('league_members')
    .select('role')
    .eq('league_id', req.params.id)
    .eq('user_id', req.user.id)
    .maybeSingle()
  if (member?.role !== 'commissioner') {
    return res.status(403).json({ error: 'Only the commissioner can run auto-fill' })
  }
  await autoFillLineupsForLeague(req.params.id)
  res.json({ ok: true })
})

// League Activity Report
router.get('/:id/report', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('dfs_league_reports')
    .select('report_data, generated_at')
    .eq('league_id', req.params.id)
    .maybeSingle()

  if (error) throw error
  if (!data) return res.status(404).json({ error: 'No report available for this league' })
  res.json({ report: data.report_data, generated_at: data.generated_at })
})

export default router
