import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { effectiveAdp as computeEffectiveAdp } from '../utils/effectiveAdp.js'
import { getLeagueSyncInfo } from './draftPrepService.js'
import { fetchAll } from '../utils/fetchAll.js'
import { buildStarterSlots, buildLineupValidationMaps, isStarterSlot } from '../utils/rosterSlots.js'
import { isIrEligible } from '../utils/injuryStatus.js'
import { isUnavailable } from '../utils/injuryStatus.js'
import { sportsDayBoundsUtc } from '../utils/sportsDay.js'
import { cached } from '../utils/memoCache.js'
import { throwIfInfra } from '../utils/dbError.js'

// =====================================================================
// SCORING RULES
// =====================================================================

/**
 * Default NFL fantasy scoring rules. Commissioners can override any field
 * via fantasy_settings.scoring_rules. The "rec" field is set to 1 by default
 * (PPR); set it to 0.5 for Half PPR or 0 for Standard.
 *
 * Bonuses are off by default. When enabled, each tier in the bonus arrays
 * fires independently — so a 220-yard rusher with the default ladder gets
 * +5 (100) +5 (150) +5 (200) = +15 bonus pts on top of regular yardage.
 */
export const DEFAULT_SCORING_RULES = {
  // Passing
  pass_yd: 0.04,        // 1 pt per 25 yards
  pass_td: 4,
  pass_int: -2,
  pass_2pt: 2,
  // Rushing
  rush_yd: 0.1,         // 1 pt per 10 yards
  rush_td: 6,
  rush_2pt: 2,
  // Receiving
  rec: 1,               // PPR default
  rec_yd: 0.1,
  rec_td: 6,
  rec_2pt: 2,
  // Misc
  fum_lost: -2,
  // Returns. return_td covers kick, punt, interception and fumble return
  // scores (Sleeper aggregates them), and was previously stored but never
  // awarded — a punt returned for a touchdown was worth nothing. return_yd
  // applies to kick and punt return yardage combined, at the conventional
  // 1 point per 25 yards.
  return_td: 6,
  return_yd: 0.04,
  // Kicker
  fgm_0_39: 3,
  fgm_40_49: 4,
  fgm_50_plus: 5,
  fgmiss_0_39: -3,
  fgmiss_40_49: -2,
  fgmiss_50_plus: -1,
  xpm: 1,
  xpmiss: -1,
  // Team defense
  def_sack: 1,
  def_int: 2,
  def_fum_rec: 2,
  def_td: 6,
  def_safety: 2,
  // IDP — applied only when a player has the corresponding idp_* stat, so
  // having these in DEFAULT_SCORING_RULES is harmless for team-DEF leagues
  // (their players have no idp_* stats and these contribute zero).
  idp_tkl_solo: 1,
  idp_tkl_ast: 0.5,
  idp_tkl_loss: 2,
  idp_sack: 2,
  idp_int: 3,
  idp_pass_def: 1,
  idp_qb_hit: 0,
  idp_ff: 2,
  idp_fum_rec: 2,
  // Interception return yards, at the same 1-per-25 rate as kick and punt
  // returns. A defender used to get the INT and nothing for taking it back.
  idp_int_ret_yd: 0.04,
  // Points allowed brackets (max points first)
  def_pa_brackets: [
    { max: 0,  pts: 10 },
    { max: 6,  pts: 7 },
    { max: 13, pts: 4 },
    { max: 20, pts: 1 },
    { max: 27, pts: 0 },
    { max: 34, pts: -1 },
    { max: 999, pts: -4 },
  ],
  // Yardage bonuses
  bonuses_enabled: false,
  pass_yd_bonuses: [
    { threshold: 300, points: 5 },
    { threshold: 350, points: 5 },
    { threshold: 400, points: 5 },
    { threshold: 450, points: 5 },
  ],
  rush_yd_bonuses: [
    { threshold: 100, points: 5 },
    { threshold: 150, points: 5 },
    { threshold: 200, points: 5 },
    { threshold: 250, points: 5 },
    { threshold: 300, points: 5 },
  ],
  rec_yd_bonuses: [
    { threshold: 100, points: 5 },
    { threshold: 150, points: 5 },
    { threshold: 200, points: 5 },
    { threshold: 250, points: 5 },
    { threshold: 300, points: 5 },
  ],
}

/** Build a starter rule set from a preset (ppr / half_ppr / standard) */
export function buildScoringRulesFromPreset(preset = 'half_ppr') {
  const base = { ...DEFAULT_SCORING_RULES }
  if (preset === 'standard') base.rec = 0
  else if (preset === 'half_ppr') base.rec = 0.5
  else base.rec = 1 // ppr
  return base
}

// The individual-defense stat categories, in one place. Used both to ask
// "does this league score IDP?" (any non-zero rule) and "did this player
// produce on defense?" (any non-zero stat) — questions that were previously
// answered by proxy from roster slots, which is not the same thing.
export const IDP_STAT_KEYS = [
  'idp_tkl_solo', 'idp_tkl_ast', 'idp_tkl_loss', 'idp_sack',
  'idp_int', 'idp_pass_def', 'idp_ff', 'idp_fum_rec',
]

/**
 * Apply a league's scoring_rules to a single nfl_player_stats row and
 * return the total fantasy points.
 */
/**
 * Every nfl_player_stats column applyScoringRules reads.
 *
 * Exported and shared because this list was previously written out by hand in
 * a dozen separate .select() literals, and a column missing from one of them
 * is INVISIBLE: the field arrives undefined, multiplies to zero, and the
 * player simply scores less with no error anywhere. That is not hypothetical
 * — it shipped three times in one night. Return yards scored nothing because
 * kr_yd was in no list; a missed field goal cost nothing in the matchup view
 * because fgmiss_* was in none of dfs.js's; and every IDP tackle and sack
 * scored zero there for the same reason, so the live matchup view and the
 * persisted score disagreed.
 *
 * Add a scored column here and to applyScoringRules, and every query that
 * uses this constant picks it up. Do not inline the list again.
 */
export const SCORING_STAT_COLUMNS = [
  'pass_att', 'pass_cmp', 'pass_yd', 'pass_td', 'pass_int',
  'rush_att', 'rush_yd', 'rush_td',
  'rec', 'rec_yd', 'rec_td', 'rec_tgt',
  'fum_lost', 'two_pt',
  'fgm', 'fga', 'fgm_0_39', 'fgm_40_49', 'fgm_50_plus',
  'fgmiss_0_39', 'fgmiss_40_49', 'fgmiss_50_plus', 'xpm', 'xpa',
  'def_sack', 'def_int', 'def_fum_rec', 'def_td', 'def_safety', 'def_pts_allowed',
  'idp_tkl_solo', 'idp_tkl_ast', 'idp_tkl_loss', 'idp_sack', 'idp_int',
  'idp_pass_def', 'idp_qb_hit', 'idp_ff', 'idp_fum_rec', 'idp_int_ret_yd',
  'return_td', 'kr', 'kr_yd', 'pr', 'pr_yd',
].join(', ')

export function applyScoringRules(stat, rules) {
  if (!stat) return 0
  const r = { ...DEFAULT_SCORING_RULES, ...(rules || {}) }
  let pts = 0

  // Passing
  pts += (Number(stat.pass_yd) || 0) * (r.pass_yd || 0)
  pts += (stat.pass_td || 0) * (r.pass_td || 0)
  pts += (stat.pass_int || 0) * (r.pass_int || 0)

  // Rushing
  pts += (Number(stat.rush_yd) || 0) * (r.rush_yd || 0)
  pts += (stat.rush_td || 0) * (r.rush_td || 0)

  // Receiving
  pts += (stat.rec || 0) * (r.rec || 0)
  pts += (Number(stat.rec_yd) || 0) * (r.rec_yd || 0)
  pts += (stat.rec_td || 0) * (r.rec_td || 0)

  // Misc
  pts += (stat.fum_lost || 0) * (r.fum_lost || 0)

  // Returns. Kick and punt yardage are stored separately to stay faithful to
  // the feed and summed here, because combining them is a scoring decision.
  pts += (stat.return_td || 0) * (r.return_td || 0)
  pts += ((Number(stat.kr_yd) || 0) + (Number(stat.pr_yd) || 0)) * (r.return_yd || 0)
  // Two-point conversions. Sleeper rolls all 2pt types into a single
  // `two_pt` field — no type distinction at the source. We infer the
  // most-likely type from the same stat row's offensive activity:
  // a passer (pass_att > 0) is presumed to have thrown the 2pt, a
  // rusher (rush_att > 0) ran it, a receiver (rec_tgt > 0) caught it.
  // For a row that ONLY has two_pt (rare — a 2pt-only appearance like
  // a special-teams contributor), fall back to the average of the
  // three rates. With default rules all three are 2 so this is a no-op
  // for standard leagues; custom rules that differentiate types get
  // approximated correctly when there's any other offensive activity
  // and split the difference when there isn't.
  if (stat.two_pt) {
    let twoPtRate
    if ((stat.pass_att || 0) > 0) twoPtRate = r.pass_2pt || 0
    else if ((stat.rush_att || 0) > 0) twoPtRate = r.rush_2pt || 0
    else if ((stat.rec_tgt || 0) > 0 || (stat.rec || 0) > 0) twoPtRate = r.rec_2pt || 0
    else twoPtRate = ((r.pass_2pt || 0) + (r.rush_2pt || 0) + (r.rec_2pt || 0)) / 3
    pts += stat.two_pt * twoPtRate
  }

  // Kicker
  pts += (stat.fgm_0_39 || 0) * (r.fgm_0_39 || 0)
  pts += (stat.fgm_40_49 || 0) * (r.fgm_40_49 || 0)
  pts += (stat.fgm_50_plus || 0) * (r.fgm_50_plus || 0)
  pts += (stat.fgmiss_0_39 || 0) * (r.fgmiss_0_39 || 0)
  pts += (stat.fgmiss_40_49 || 0) * (r.fgmiss_40_49 || 0)
  pts += (stat.fgmiss_50_plus || 0) * (r.fgmiss_50_plus || 0)
  pts += (stat.xpm || 0) * (r.xpm || 0)
  // xpa (attempts) - xpm (made) = misses. No dedicated xpmiss field
  // needed since we already sync both from Sleeper.
  const xpMisses = Math.max(0, (Number(stat.xpa) || 0) - (Number(stat.xpm) || 0))
  pts += xpMisses * (r.xpmiss || 0)

  // Team defense
  pts += (Number(stat.def_sack) || 0) * (r.def_sack || 0)
  pts += (stat.def_int || 0) * (r.def_int || 0)
  pts += (stat.def_fum_rec || 0) * (r.def_fum_rec || 0)
  pts += (stat.def_td || 0) * (r.def_td || 0)
  pts += (stat.def_safety || 0) * (r.def_safety || 0)
  // Defense points-allowed bracket — gate on actual offensive activity so an
  // offensive player whose nfl_player_stats row happens to have
  // def_pts_allowed=0 (instead of null — seeder or sync gap) doesn't silently
  // pick up the shutout bonus. A real DEF row has no offensive activity, so
  // we only apply the bracket when pass/rush/rec activity is zero across
  // the board. Sim league exposed this: Cook with 21 carries + 68 rush_yd
  // + def_pts_allowed=0 was getting +10 pts (6.8 rushing + 10 shutout = 16.8).
  if (stat.def_pts_allowed != null && Array.isArray(r.def_pa_brackets)) {
    const hasOffensiveActivity =
      (Number(stat.pass_yd) || 0) > 0 || (Number(stat.rush_yd) || 0) > 0 ||
      (Number(stat.rec_yd) || 0) > 0 || (stat.pass_td || 0) > 0 ||
      (stat.rush_td || 0) > 0 || (stat.rec_td || 0) > 0 ||
      (stat.rec || 0) > 0 || (stat.rec_tgt || 0) > 0 ||
      (stat.rush_att || 0) > 0 || (stat.pass_att || 0) > 0 ||
      (stat.fgm_0_39 || 0) > 0 || (stat.fgm_40_49 || 0) > 0 ||
      (stat.fgm_50_plus || 0) > 0 || (stat.xpm || 0) > 0
    if (!hasOffensiveActivity) {
      const pa = stat.def_pts_allowed
      for (const b of r.def_pa_brackets) {
        if (pa <= (b.max ?? 999)) {
          pts += (b.pts || 0)
          break
        }
      }
    }
  }

  // IDP — only active when the player has individual-defensive stats.
  // Team-DEF rows have no idp_* values, so every term contributes zero and
  // this block is effectively a no-op for non-IDP leagues.
  pts += (Number(stat.idp_tkl_solo) || 0) * (r.idp_tkl_solo || 0)
  pts += (Number(stat.idp_tkl_ast) || 0) * (r.idp_tkl_ast || 0)
  pts += (Number(stat.idp_tkl_loss) || 0) * (r.idp_tkl_loss || 0)
  pts += (Number(stat.idp_sack) || 0) * (r.idp_sack || 0)
  pts += (stat.idp_int || 0) * (r.idp_int || 0)
  pts += (Number(stat.idp_pass_def) || 0) * (r.idp_pass_def || 0)
  pts += (Number(stat.idp_qb_hit) || 0) * (r.idp_qb_hit || 0)
  pts += (stat.idp_ff || 0) * (r.idp_ff || 0)
  pts += (stat.idp_fum_rec || 0) * (r.idp_fum_rec || 0)
  pts += (Number(stat.idp_int_ret_yd) || 0) * (r.idp_int_ret_yd || 0)

  // Yardage bonuses
  if (r.bonuses_enabled) {
    const passYd = Number(stat.pass_yd) || 0
    for (const tier of r.pass_yd_bonuses || []) {
      if (passYd >= (tier.threshold || 0)) pts += (tier.points || 0)
    }
    const rushYd = Number(stat.rush_yd) || 0
    for (const tier of r.rush_yd_bonuses || []) {
      if (rushYd >= (tier.threshold || 0)) pts += (tier.points || 0)
    }
    const recYd = Number(stat.rec_yd) || 0
    for (const tier of r.rec_yd_bonuses || []) {
      if (recYd >= (tier.threshold || 0)) pts += (tier.points || 0)
    }
  }

  return Math.round(pts * 100) / 100
}

// IDP positions per Sleeper player.position values. Used by the
// projection compute path to decide whether to derive points from
// raw IDP stat projections instead of reading the offense-only
// pre-baked total (which scores defenders as ~0).
const IDP_POSITIONS = new Set([
  'DL', 'DE', 'DT', 'NT',
  'LB', 'ILB', 'OLB', 'MLB',
  'DB', 'CB', 'S', 'FS', 'SS',
])

/**
 * Returns projected points for a player for one week, choosing between:
 *  - applyScoringRules over raw IDP stat fields (for defenders)
 *  - pre-baked pts_* total (for everyone else)
 * Falls back to the pre-baked total if no projection row exists.
 */
export function computeIdpAwareProjection(projRow, position, projCol, rules) {
  if (!projRow) return null
  if (IDP_POSITIONS.has(position)) {
    const idpPoints = applyScoringRules({
      idp_sack: projRow.idp_sack || 0,
      idp_int: projRow.idp_int || 0,
      idp_tkl_solo: projRow.idp_tkl_solo || 0,
      idp_tkl_ast: projRow.idp_tkl_ast || 0,
      idp_tkl_loss: projRow.idp_tkl_loss || 0,
      idp_pass_def: projRow.idp_pass_def || 0,
      idp_qb_hit: projRow.idp_qb_hit || 0,
      idp_ff: projRow.idp_ff || 0,
      idp_fum_rec: projRow.idp_fum_rec || 0,
      idp_int_ret_yd: projRow.idp_int_ret_yd || 0,
    }, rules)

    // Plus whatever he is projected to do on offence. This used to return the
    // IDP total ALONE, which zeroed out two-way players: Travis Hunter is
    // listed DB, projects no defensive stats at all, and so read 0.0 while
    // Sleeper projected him 3.6 as a receiver. His actual score has always
    // included it — applyScoringRules runs over the whole stat row, receiving
    // and defensive alike — so the projection was computed on a different
    // basis than the number it gets compared against.
    //
    // Safe to add rather than double-counting, which was the worry: measured
    // across all 421 defenders with a Week 1 projection, pts_* is FLAT with
    // respect to IDP production — averaging 0.31 for 4+ projected
    // tackles/sacks, 0.34 for 2-4, 0.20 for 0-2. It carries no IDP scoring of
    // its own, just the small odds of a defensive or return touchdown, which
    // genuinely does belong in the total.
    return (Number(idpPoints) || 0) + (Number(projRow[projCol]) || 0) + returnProjection(projRow, rules)
  }
  return (Number(projRow[projCol]) || 0) + returnProjection(projRow, rules)
}

/**
 * Projected points from returns. Punt only — Sleeper's projection payload has
 * pr / pr_yd / pr_td and no kick-return equivalent, so a kick returner scores
 * return points he is never projected for. That asymmetry is upstream; the
 * alternative is projecting nothing at all for returns, which is further from
 * the truth than projecting the half we can see.
 */
function returnProjection(projRow, rules) {
  if (!projRow || !rules) return 0
  return (Number(projRow.pr_yd) || 0) * (rules.return_yd || 0)
    + (Number(projRow.pr_td) || 0) * (rules.return_td || 0)
}

/**
 * Playoff start week is derived from bracket size + championship week, not
 * commish-picked. 4 teams = 2 rounds (semis, finals). 6-8 teams = 3 rounds
 * (wild card / quarters, semis, finals). Fewer than 3 or more than 8 falls
 * back to a safe 3-round default. Server is authoritative — client sends
 * are ignored on both create and update.
 */
/**
 * Resolve a trade-deadline NFL WEEK to the calendar date trading closes.
 *
 * The UI picks a week; `fantasy_settings.trade_deadline` stores a date,
 * which is what the two enforcement checks read. Converting here, at
 * creation, keeps that column's meaning unchanged.
 *
 * The date is the LAST game of the chosen week (its Monday nighter), so
 * "deadline: week 12" means you can trade all the way THROUGH week 12
 * rather than being cut off before its games — the way the phrase reads to
 * a commissioner.
 *
 * `nfl_schedule.game_date` is already ET, matching the PT-day comparison
 * the enforcement does. Returns null if the week is unknown, which leaves
 * the league with no deadline rather than inventing one.
 */
async function resolveTradeDeadlineDate(week, season) {
  if (!week) return null
  const { data, error } = await supabase
    .from('nfl_schedule')
    .select('game_date')
    .eq('season', season)
    .eq('week', week)
    .order('game_date', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error || !data?.game_date) {
    logger.warn({ week, season, error }, 'Could not resolve trade deadline week to a date')
    return null
  }
  return data.game_date
}

function derivePlayoffStartWeek(playoffTeams, championshipWeek) {
  const rounds = playoffTeams <= 2 ? 1 : playoffTeams <= 4 ? 2 : 3
  return championshipWeek - (rounds - 1)
}

/**
 * Create fantasy league settings after the league is created.
 */
export async function createFantasySettings(leagueId, settings = {}, leagueFormat = null) {
  const {
    scoring_format = 'half_ppr',
    num_teams = 10,
    roster_slots = { qb: 1, rb: 2, wr: 3, te: 1, flex: 1, k: 1, def: 1, bench: 6, ir: 1 },
    draft_date = null,
    draft_pick_timer = 90,
    draft_mode = 'live',
    draft_location = null,
    waiver_type = 'priority',
    trade_review = 'commissioner',
    playoff_teams = 4,
    championship_week = 17,
    trade_deadline_week = null,
    season = 2026,
    format: dfsFormat,
    salary_cap,
    season_type,
    champion_metric,
    single_week,
    scoring_rules,
    pick_reuse,
  } = settings

  // NFL salary cap specifically: leagues.format 'fantasy' + this format
  // 'salary_cap'. NBA/WNBA/MLB DFS leagues ALSO store fantasy_settings
  // .format = 'salary_cap' and are told apart only by leagues.format, so
  // checking dfsFormat alone would hand a basketball league NFL weeks.
  const isNflSalaryCap = leagueFormat === 'fantasy' && dfsFormat === 'salary_cap'

  // The NFL week this league is being created in, resolved ONCE so the
  // three fields that depend on it can't disagree. Falls back to 1 (the
  // preseason answer, and the fallback every reader already uses).
  const needsNflWeek = isNflSalaryCap
    || (season_type === 'single_week' && dfsFormat !== 'nba_dfs' && dfsFormat !== 'wnba_dfs')
  let nflWeekNow = null
  if (needsNflWeek) {
    try {
      const { getCurrentNflWeek } = await import('./tdPassService.js')
      const { week } = await getCurrentNflWeek()
      nflWeekNow = week || null
    } catch {
      nflWeekNow = null
    }
  }

  const { data, error } = await supabase
    .from('fantasy_settings')
    .insert({
      league_id: leagueId,
      scoring_format,
      // Salary cap sends num_teams: null (no H2H schedule); DB has a
      // NOT NULL constraint, so coerce null → 10 as a harmless
      // placeholder. Destructuring default above only handles
      // undefined, not null.
      num_teams: num_teams ?? 10,
      // Immutable snapshot for underfill-notification copy — never
      // changes even if the commish resizes down later.
      initial_num_teams: num_teams ?? 10,
      roster_slots,
      draft_date,
      draft_pick_timer,
      draft_mode,
      draft_location,
      waiver_type,
      trade_review,
      trade_deadline: await resolveTradeDeadlineDate(trade_deadline_week, season),
      playoff_teams,
      // Server-authoritative — ignore any incoming client value.
      playoff_start_week: derivePlayoffStartWeek(playoff_teams, championship_week),
      championship_week,
      season,
      scoring_rules: scoring_rules || buildScoringRulesFromPreset(scoring_format),
      ...(dfsFormat && { format: dfsFormat }),
      ...(salary_cap && { salary_cap }),
      ...(season_type && { season_type }),
      ...(champion_metric && { champion_metric }),
      // Salary cap "This Week" leagues pass single_week=null from the
      // client (no picker). Resolve to the current NFL week server-side
      // so the league is always pegged to whatever week is in progress
      // when it was created. NBA/WNBA single-night still pass an
      // explicit single_week from the client's date picker.
      ...(single_week
        ? { single_week }
        : (season_type === 'single_week' && dfsFormat !== 'nba_dfs' && dfsFormat !== 'wnba_dfs')
          ? { single_week: nflWeekNow || 1 }
          : {}),
      // A salary cap league runs from the week it was CREATED, not from
      // Week 1. Nothing recorded that, so a full-season league started in
      // Week 12 to play out the season inherited Week 1 everywhere: the
      // join gate closed it to new members the moment it existed ("Week 1
      // is over"), its card advertised the September opener as its start
      // date, and completeLeagues thought it had been live since Week 1.
      //
      // current_week was never set here either — it sat at the DB default
      // of 1 until the 3 AM rollover job, so for its first hours the league
      // showed "Week 1" and served Week 1's roster pool, in which every
      // player is long since locked.
      //
      // Preseason creates resolve to Week 1, which is what they already got.
      ...(isNflSalaryCap && nflWeekNow
        ? { start_week: nflWeekNow, current_week: nflWeekNow }
        : {}),
      ...(pick_reuse && { pick_reuse }),
    })
    .select()
    .single()

  if (error) throw error
  return data
}

/**
 * Get fantasy settings for a league.
 */
export async function getFantasySettings(leagueId) {
  const { data, error } = await supabase
    .from('fantasy_settings')
    .select('*')
    .eq('league_id', leagueId)
    .maybeSingle()

  if (error) throw error
  // Ensure scoring_rules is always populated (build from preset if not stored)
  if (data && !data.scoring_rules) {
    data.scoring_rules = buildScoringRulesFromPreset(data.scoring_format)
  }
  return data
}

/**
 * Renew a completed traditional fantasy league into a fresh next-season
 * league. Copies settings (scoring, roster, waivers, playoff shape),
 * name, backdrop, and commissioner_note; resets everything season-
 * specific (draft state, current_week, matchups) and gets a fresh
 * invite_code. New league starts at status='open' with just the
 * commissioner as a member; invitedUserIds gets a pending invitation
 * for each.
 *
 * Guarded to fantasy leagues only per the initial scope decision (see
 * the renewal design conversation) — pickem/survivor/DFS renewal can
 * follow later if there's demand.
 *
 * Not idempotent: the guard on line ~N below prevents renewing twice
 * (a completed league with an existing child league throws). If the
 * commish wants to re-renew, they can delete/complete the child first.
 */
export async function renewLeague(parentLeagueId, callerId, { invitedUserIds = [] } = {}) {
  const { data: parent, error: parentErr } = await supabase
    .from('leagues')
    .select('id, name, format, sport, duration, visibility, max_members, commissioner_id, commissioner_note, backdrop_image, backdrop_y, status, use_league_picks, season_ordinal, survey_enabled')
    .eq('id', parentLeagueId)
    .single()
  if (parentErr || !parent) {
    const err = new Error('League not found')
    err.status = 404
    throw err
  }
  if (parent.commissioner_id !== callerId) {
    const err = new Error('Only the commissioner can renew this league')
    err.status = 403
    throw err
  }
  if (parent.format !== 'fantasy') {
    const err = new Error('Renewal is only supported for fantasy leagues right now')
    err.status = 400
    throw err
  }
  if (parent.status !== 'completed') {
    const err = new Error('This league can only be renewed after it completes')
    err.status = 400
    throw err
  }

  // Idempotency: prevent double-renewal that would leave stray Season 2
  // shells. If a child already exists, return it so the client can
  // navigate there instead of minting a duplicate.
  const { data: existingChild } = await supabase
    .from('leagues')
    .select('id, name, invite_code, season_ordinal')
    .eq('parent_league_id', parentLeagueId)
    .maybeSingle()
  if (existingChild) {
    return { league: existingChild, alreadyRenewed: true }
  }

  const parentSettings = await getFantasySettings(parentLeagueId)
  if (!parentSettings) {
    const err = new Error('Parent league has no fantasy_settings — cannot renew')
    err.status = 500
    throw err
  }
  // Salary cap fantasy is not in scope for renewal (different data model,
  // no draft, weekly re-set of lineups).
  if (parentSettings.format === 'salary_cap') {
    const err = new Error('Salary cap fantasy renewal is not supported yet')
    err.status = 400
    throw err
  }

  // Generate a unique invite code (up to 10 tries). Same alphabet/length
  // as leagueService.generateInviteCode — inlined rather than importing
  // to avoid circular-dep risk (leagueService already imports from here).
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const makeCode = () => {
    let code = ''
    for (let i = 0; i < 8; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
    return code
  }
  let inviteCode
  for (let i = 0; i < 10; i++) {
    inviteCode = makeCode()
    const { data: taken } = await supabase
      .from('leagues')
      .select('id')
      .eq('invite_code', inviteCode)
      .maybeSingle()
    if (!taken) break
  }

  // 1) Insert the new leagues row. Season-specific fields (starts_at,
  // ends_at, joins_locked_at) start null — the commish sets them when
  // scheduling the draft. status='open' so the join UI is visible.
  const { data: newLeague, error: leagueErr } = await supabase
    .from('leagues')
    .insert({
      name: parent.name,
      format: parent.format,
      sport: parent.sport,
      duration: parent.duration,
      invite_code: inviteCode,
      max_members: parent.max_members,
      commissioner_id: parent.commissioner_id,
      commissioner_note: parent.commissioner_note,
      backdrop_image: parent.backdrop_image,
      backdrop_y: parent.backdrop_y,
      visibility: parent.visibility || 'closed',
      status: 'open',
      use_league_picks: parent.use_league_picks || false,
      survey_enabled: parent.survey_enabled || false,
      parent_league_id: parentLeagueId,
      season_ordinal: (parent.season_ordinal || 1) + 1,
    })
    .select('id, name, invite_code, season_ordinal, parent_league_id')
    .single()
  if (leagueErr) throw leagueErr

  // 2) Copy fantasy_settings. Scoring, roster, waivers, playoff shape
  // carry over. Draft + week + season-specific fields reset.
  const { error: settingsErr } = await supabase
    .from('fantasy_settings')
    .insert({
      league_id: newLeague.id,
      scoring_format: parentSettings.scoring_format,
      scoring_rules: parentSettings.scoring_rules,
      num_teams: parentSettings.num_teams,
      initial_num_teams: parentSettings.num_teams,
      roster_slots: parentSettings.roster_slots,
      draft_pick_timer: parentSettings.draft_pick_timer,
      draft_mode: parentSettings.draft_mode || 'live',
      waiver_type: parentSettings.waiver_type,
      faab_starting_budget: parentSettings.faab_starting_budget,
      trade_review: parentSettings.trade_review,
      playoff_teams: parentSettings.playoff_teams,
      playoff_start_week: parentSettings.playoff_start_week,
      championship_week: parentSettings.championship_week,
      current_week: 1,
      season: (parentSettings.season || new Date().getFullYear()) + 1,
      draft_status: 'pending',
    })
  if (settingsErr) {
    // Best-effort cleanup: drop the orphan league so a retry can succeed.
    await supabase.from('leagues').delete().eq('id', newLeague.id)
    throw settingsErr
  }

  // 3) Add the commissioner as a member so the standard "you're in the
  // league" surfaces work.
  await supabase.from('league_members').insert({
    league_id: newLeague.id,
    user_id: parent.commissioner_id,
    role: 'commissioner',
    lives_remaining: 1,
  })

  // 4) Fire invitations for every requested user. Best-effort: if one
  // insert fails (e.g. FK missing), we log and continue — the commish
  // can re-invite that user via the normal flow. Skip self.
  const uniqueInvitees = [...new Set(invitedUserIds)].filter((id) => id && id !== parent.commissioner_id)
  if (uniqueInvitees.length) {
    const inviteRows = uniqueInvitees.map((uid) => ({
      league_id: newLeague.id,
      invited_by: parent.commissioner_id,
      invited_user_id: uid,
      status: 'pending',
      created_at: new Date().toISOString(),
    }))
    const { error: invErr } = await supabase
      .from('league_invitations')
      .upsert(inviteRows, { onConflict: 'league_id,invited_user_id' })
    if (invErr) logger.error({ err: invErr, leagueId: newLeague.id }, 'Renewal: partial invitation failure')

    // Notify each invitee — mirror sendInvitation's copy.
    try {
      const { createNotification } = await import('./notificationService.js')
      for (const uid of uniqueInvitees) {
        await createNotification(
          uid,
          'league_invitation',
          `You've been invited to ${parent.name} — Season ${newLeague.season_ordinal}`,
          { leagueId: newLeague.id, leagueName: parent.name, isRenewal: true }
        )
      }
    } catch (err) {
      logger.error({ err, leagueId: newLeague.id }, 'Renewal: invitation notification failure')
    }
  }

  return { league: newLeague, alreadyRenewed: false }
}

/**
 * Walk the parent_league_id chain from a given league both directions
 * (ancestors + descendants) and return every league in the lineage,
 * ordered oldest → newest. Each entry carries season_ordinal, name,
 * status, and a champion snapshot { user_id, username, display_name }
 * for the completed seasons.
 *
 * Any member of any league in the chain can call this — the visibility
 * check upstream (route) verifies the caller is a member of the league
 * they navigated from.
 */
export async function getLeagueLineage(leagueId) {
  // Ancestors: walk parent_league_id upward.
  const ancestors = []
  let cursor = leagueId
  const safety = new Set([leagueId])
  while (cursor) {
    const { data: row } = await supabase
      .from('leagues')
      .select('parent_league_id')
      .eq('id', cursor)
      .maybeSingle()
    const parentId = row?.parent_league_id
    if (!parentId || safety.has(parentId)) break
    safety.add(parentId)
    ancestors.unshift(parentId)
    cursor = parentId
  }

  // Descendants: walk parent_league_id downward. A given league can have
  // at most one child today (enforced in renewLeague) but keep the walk
  // resilient by breaking on cycles.
  const descendants = []
  let child = leagueId
  while (child) {
    const { data: row } = await supabase
      .from('leagues')
      .select('id')
      .eq('parent_league_id', child)
      .maybeSingle()
    if (!row?.id || safety.has(row.id)) break
    safety.add(row.id)
    descendants.push(row.id)
    child = row.id
  }

  const orderedIds = [...ancestors, leagueId, ...descendants]
  if (!orderedIds.length) return []

  // Bulk load league metadata for the lineage.
  const { data: leagues } = await supabase
    .from('leagues')
    .select('id, name, status, season_ordinal, parent_league_id')
    .in('id', orderedIds)
  const byId = Object.fromEntries((leagues || []).map((l) => [l.id, l]))

  // Champion lookup: only completed leagues have a final_rank=1 member.
  const { data: champRows } = await supabase
    .from('league_members')
    .select('league_id, user_id, users(username, display_name, avatar_url, avatar_emoji)')
    .in('league_id', orderedIds)
    .eq('final_rank', 1)
  const champByLeague = {}
  for (const c of champRows || []) champByLeague[c.league_id] = c

  return orderedIds.map((id) => {
    const l = byId[id]
    const champ = champByLeague[id]
    return {
      id,
      name: l?.name || 'Unknown',
      status: l?.status || null,
      season_ordinal: l?.season_ordinal || 1,
      isCurrent: id === leagueId,
      champion: champ ? {
        user_id: champ.user_id,
        username: champ.users?.username,
        display_name: champ.users?.display_name,
        avatar_url: champ.users?.avatar_url,
        avatar_emoji: champ.users?.avatar_emoji,
      } : null,
    }
  })
}

/**
 * Full standings for a specific league in a lineage. Used by the league
 * history view when a season row is expanded.
 */
export async function getLineageSeasonStandings(leagueId) {
  const { data } = await supabase
    .from('league_members')
    .select('user_id, final_rank, users(username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', leagueId)
    .not('final_rank', 'is', null)
    .order('final_rank', { ascending: true })
  return (data || []).map((r) => ({
    rank: r.final_rank,
    user_id: r.user_id,
    username: r.users?.username,
    display_name: r.users?.display_name,
    avatar_url: r.users?.avatar_url,
    avatar_emoji: r.users?.avatar_emoji,
  }))
}

/**
 * Update fantasy settings (commissioner only, pre-draft).
 */
// Fields that can only be changed before the draft completes
const PRESEASON_ONLY_FIELDS = new Set([
  'scoring_format', 'scoring_rules', 'roster_slots', 'waiver_type',
  'faab_starting_budget', 'num_teams', 'playoff_teams',
  'playoff_start_week', 'championship_week', 'format',
])

// Scoring is not a commissioner choice in salary cap leagues — see the guard
// in updateFantasySettings.
const SALARY_CAP_LOCKED_FIELDS = new Set(['scoring_rules', 'scoring_format'])

// Fields the commissioner can change during the season
const SEASON_ALLOWED_FIELDS = new Set([
  'trade_deadline', 'trade_review', 'current_week',
])

export async function updateFantasySettings(leagueId, updates) {
  let current = await getFantasySettings(leagueId)
  // Lazy-init: pre-existing single-stat contest leagues were created before
  // we started inserting a fantasy_settings row for them. Create one now so
  // the commissioner edit lands somewhere instead of throwing.
  if (!current) {
    const { data: league } = await supabase
      .from('leagues')
      .select('format')
      .eq('id', leagueId)
      .single()
    const isSingleStatContest = league && ['sacks', 'ints', 'tackles', 'receptions', 'hr_derby', 'strikeouts', 'three_point', 'wnba_three_point'].includes(league.format)
    if (isSingleStatContest) {
      current = await createFantasySettings(leagueId, { format: league.format })
    }
  }
  // Salary cap leagues are locked to Half PPR at every stage, draft or not.
  // The salary algorithm is calibrated against that scoring, so re-weighting
  // it would quietly invalidate every price on the board while the prices
  // themselves stayed put. Neither the create page nor the gear modal offers
  // the editor for them, but that only made it unreachable, not disallowed —
  // and champion_metric is the precedent for a settings field that looked
  // protected because no screen exposed it.
  if (current?.format === 'salary_cap') {
    const locked = Object.keys(updates).filter((k) => SALARY_CAP_LOCKED_FIELDS.has(k))
    if (locked.length) {
      const err = new Error(`Cannot change ${locked.join(', ')} in a salary cap league — scoring is fixed to Half PPR, which the salary pricing is calibrated against`)
      err.status = 400
      throw err
    }
  }

  const draftDone = current?.draft_status === 'completed'
  const draftLive = current?.draft_status === 'in_progress'

  if (draftDone || draftLive) {
    const blocked = Object.keys(updates).filter((k) => PRESEASON_ONLY_FIELDS.has(k))
    if (blocked.length) {
      const when = draftDone ? 'after the draft has completed' : 'while the draft is in progress'
      const err = new Error(`Cannot change ${blocked.join(', ')} ${when}`)
      err.status = 400
      throw err
    }
  }

  // Changing num_teams: validate against allowed counts, current member count,
  // and keep leagues.max_members in sync so joins aren't blocked / over-allowed.
  if (updates.num_teams != null && updates.num_teams !== current?.num_teams) {
    const isTraditional = (current?.format || 'traditional') !== 'salary_cap'
    if (isTraditional && !VALID_FANTASY_TEAM_COUNTS.includes(updates.num_teams)) {
      const err = new Error(`Number of teams must be one of ${VALID_FANTASY_TEAM_COUNTS.join(', ')}`)
      err.status = 400
      throw err
    }
    const { count: memberCount } = await supabase
      .from('league_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('league_id', leagueId)
    if (memberCount && updates.num_teams < memberCount) {
      const err = new Error(`Can't shrink below current member count (${memberCount}). Use the resize flow to drop members first.`)
      err.status = 400
      throw err
    }
    const { error: leagueErr } = await supabase
      .from('leagues')
      .update({ max_members: updates.num_teams })
      .eq('id', leagueId)
    if (leagueErr) throw leagueErr
    // Legit commissioner edits to the target size also update the
    // immutable-by-default initial_num_teams — the commish's current
    // intent IS the new baseline for the underfill notification copy.
    // (Internal code paths like generateDraftOrder that overwrite
    // num_teams as a side effect deliberately do NOT touch this.)
    updates.initial_num_teams = updates.num_teams

    // If bumping num_teams above the current member count re-opens a
    // slot on a traditional-fantasy league that had already been
    // flipped to status='active' by the fill logic in completeLeagues.js,
    // demote it back to 'open'. Otherwise the client's join UI (which
    // treats a fantasy active league with no joins_locked_at as closed)
    // silently hides Join/Invite actions and the newly-opened seats
    // stay unfillable until draft time.
    if (isTraditional && (memberCount || 0) < updates.num_teams) {
      const { data: leagueRow } = await supabase
        .from('leagues')
        .select('status')
        .eq('id', leagueId)
        .single()
      if (leagueRow?.status === 'active' && current?.draft_status === 'pending') {
        await supabase
          .from('leagues')
          .update({ status: 'open', updated_at: new Date().toISOString() })
          .eq('id', leagueId)
      }
    }
  }

  // If playoff_teams or championship_week is being changed, recompute
  // playoff_start_week from them. Server is authoritative — a client
  // that tries to send playoff_start_week directly is overridden.
  if (updates.playoff_teams != null || updates.championship_week != null) {
    const nextTeams = updates.playoff_teams ?? current?.playoff_teams ?? 4
    const nextChamp = updates.championship_week ?? current?.championship_week ?? 17
    updates.playoff_start_week = derivePlayoffStartWeek(nextTeams, nextChamp)
  } else if (updates.playoff_start_week != null) {
    // Client tried to set it directly without changing teams/champ_week —
    // ignore. Fields it should recompute from didn't change, so no update needed.
    delete updates.playoff_start_week
  }

  const { data, error } = await supabase
    .from('fantasy_settings')
    .update(updates)
    .eq('league_id', leagueId)
    .select()
    .single()

  if (error) throw error

  // If roster_slots changed, normalize every member's roster — orphan slots
  // (e.g. wr3 in a wr=2 league) get demoted to bench and any newly empty
  // starter slot gets back-filled from the bench. Without this step a
  // commissioner shrinking 'wr' from 3 to 2 leaves stranded rows that
  // count toward the cap but don't render anywhere in the UI.
  if (updates.roster_slots) {
    try {
      await normalizeAllRostersForLeague(leagueId)
    } catch (err) {
      logger.error({ err, leagueId }, 'Failed to normalize rosters after roster_slots change')
    }
  }

  // If draft_date changed (first-time set OR reschedule), notify every
  // member. First-time set gets "scheduled" wording; reschedule gets
  // "rescheduled" wording. Skip if the field wasn't in updates at all,
  // or if the value is unchanged, or if being cleared to null.
  if (Object.prototype.hasOwnProperty.call(updates, 'draft_date') && updates.draft_date && updates.draft_date !== current?.draft_date) {
    // Re-arm the one-shot reminders against the new date. Both
    // processDraftPreStartNotifications and the underfill jobs select only
    // rows where their flag IS NULL, so once stamped they never fire again.
    // Rescheduling therefore silently killed the "draft starting soon"
    // reminder: members were told the draft had MOVED, but never nudged
    // when the new time came around. POST /fantasy/postpone-draft already
    // nulls these; this path — the Draft Date & Time field in league
    // settings, which is the one commissioners actually use — did not.
    try {
      await supabase
        .from('fantasy_settings')
        .update({
          draft_pre_start_notified_at: null,
          underfill_notified_3d_at: null,
          underfill_notified_1d_at: null,
          underfill_notified_10m_at: null,
        })
        .eq('league_id', leagueId)
    } catch (err) {
      logger.warn({ err, leagueId }, 'Failed to re-arm draft reminders after reschedule')
    }

    try {
      const isFirstTime = !current?.draft_date
      const { data: league } = await supabase
        .from('leagues')
        .select('name')
        .eq('id', leagueId)
        .single()
      const { data: members } = await supabase
        .from('league_members')
        .select('user_id')
        .eq('league_id', leagueId)
      // Render in PT (with zone label) so a UTC-hosted server doesn't
      // shift the time forward. Members in other timezones see a labeled
      // PT time — still unambiguous, just requires a mental convert.
      const when = new Date(updates.draft_date).toLocaleString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        timeZone: 'America/Los_Angeles', timeZoneName: 'short',
      })
      const leaguePrefix = league?.name ? `${league.name}: ` : ''
      const message = isFirstTime
        ? `${leaguePrefix}Draft scheduled for ${when}`
        : `${leaguePrefix}Draft rescheduled to ${when}`
      const { createNotification } = await import('./notificationService.js')
      for (const m of members || []) {
        await createNotification(m.user_id, 'fantasy_draft_scheduled', message, {
          leagueId,
          leagueName: league?.name,
          draftDate: updates.draft_date,
          isReschedule: !isFirstTime,
        })
      }
    } catch (err) {
      logger.error({ err, leagueId }, 'Failed to send draft-scheduled notifications')
    }
  }

  return data
}

async function normalizeAllRostersForLeague(leagueId) {
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)
  for (const m of members || []) {
    await fillEmptyStarterSlots(leagueId, m.user_id)
  }
}

/**
 * Generate snake draft order and pick slots.
 */
export async function initializeDraft(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (settings.draft_status !== 'pending') {
    const err = new Error('Draft has already been initialized')
    err.status = 400
    throw err
  }

  // Get league members
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)

  if (!members?.length) {
    const err = new Error('No members in this league')
    err.status = 400
    throw err
  }

  const numTeams = members.length
  const rosterSlots = settings.roster_slots
  const totalRosterSize = Object.entries(rosterSlots).reduce((a, [k, v]) => a + (k === 'ir' ? 0 : v), 0)

  // Randomize draft order
  const shuffled = members.map((m) => m.user_id).sort(() => Math.random() - 0.5)

  // Generate snake draft picks
  const picks = []
  let pickNum = 1
  for (let round = 1; round <= totalRosterSize; round++) {
    const isReverse = round % 2 === 0
    const order = isReverse ? [...shuffled].reverse() : shuffled
    for (const userId of order) {
      picks.push({
        league_id: leagueId,
        round,
        pick_number: pickNum++,
        user_id: userId,
      })
    }
  }

  // Insert picks
  const { error: picksError } = await supabase
    .from('fantasy_draft_picks')
    .insert(picks)

  if (picksError) throw picksError

  // Update settings with draft order
  await supabase
    .from('fantasy_settings')
    .update({ draft_order: shuffled, num_teams: numTeams })
    .eq('league_id', leagueId)

  // Notify every member that the order has been set, with their slot.
  // Lets people anticipate and look forward to their pick number.
  try {
    const { data: leagueRow } = await supabase
      .from('leagues')
      .select('name')
      .eq('id', leagueId)
      .single()
    const leagueName = leagueRow?.name || 'your league'
    const { createNotification } = await import('./notificationService.js')
    for (let i = 0; i < shuffled.length; i++) {
      const userId = shuffled[i]
      const slot = i + 1
      await createNotification(
        userId,
        'fantasy_draft_order_set',
        `${leagueName} draft order is set — you're picking #${slot} of ${numTeams}.`,
        { leagueId, slot, total: numTeams },
      )
    }
  } catch (err) {
    logger.error({ err, leagueId }, 'Failed to send draft order notifications')
  }

  logger.info({ leagueId, numTeams, totalPicks: picks.length }, 'Draft initialized')
  return { numTeams, totalPicks: picks.length, draftOrder: shuffled }
}

/**
 * Rebuild the draft order + pick slots from a commissioner-supplied
 * ordered array of user_ids. Used for manual reorder AND "randomize
 * again" (client shuffles + sends). Only valid while draft_status is
 * 'pending' — once the draft has started, positions are locked.
 */
export async function reorderDraft(leagueId, commissionerId, order) {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id, name')
    .eq('id', leagueId)
    .single()
  if (!league || league.commissioner_id !== commissionerId) {
    const err = new Error('Only the commissioner can reorder the draft')
    err.status = 403
    throw err
  }
  const settings = await getFantasySettings(leagueId)
  if (settings?.draft_status !== 'pending') {
    const err = new Error('Draft has already started — order is locked')
    err.status = 400
    throw err
  }
  // Manual reorder is only exposed for offline drafts, where the
  // commissioner may need to enter a real-world randomization (out of
  // a hat, dice, etc.). Live drafts stick with the initial randomize.
  if (settings?.draft_mode !== 'offline') {
    const err = new Error('Manual reorder is only available for offline drafts')
    err.status = 400
    throw err
  }
  if (!Array.isArray(order) || !order.length) {
    const err = new Error('order (array of user_ids) required')
    err.status = 400
    throw err
  }

  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)

  const memberSet = new Set((members || []).map((m) => m.user_id))
  const orderSet = new Set(order)
  // Must be a permutation of the current member set — same length, same
  // members, no duplicates. Prevents kicking someone out of the draft or
  // adding a stranger via a hand-crafted payload.
  if (orderSet.size !== order.length) {
    const err = new Error('order contains duplicate user_ids')
    err.status = 400
    throw err
  }
  if (orderSet.size !== memberSet.size || [...orderSet].some((id) => !memberSet.has(id))) {
    const err = new Error('order must contain every league member exactly once')
    err.status = 400
    throw err
  }

  const numTeams = order.length
  const rosterSlots = settings.roster_slots
  const totalRosterSize = Object.entries(rosterSlots).reduce((a, [k, v]) => a + (k === 'ir' ? 0 : v), 0)

  // Rebuild snake picks with the new order
  const picks = []
  let pickNum = 1
  for (let round = 1; round <= totalRosterSize; round++) {
    const isReverse = round % 2 === 0
    const roundOrder = isReverse ? [...order].reverse() : order
    for (const userId of roundOrder) {
      picks.push({
        league_id: leagueId,
        round,
        pick_number: pickNum++,
        user_id: userId,
      })
    }
  }

  await supabase.from('fantasy_draft_picks').delete().eq('league_id', leagueId)
  const { error: insertErr } = await supabase.from('fantasy_draft_picks').insert(picks)
  if (insertErr) throw insertErr

  await supabase
    .from('fantasy_settings')
    .update({ draft_order: order, num_teams: numTeams })
    .eq('league_id', leagueId)

  // Notify each member of their new slot. Reuses fantasy_draft_order_set
  // (already in the notif type constraint from initializeDraft's first
  // fire). Members can silence via notification preferences if the
  // commish is trigger-happy.
  try {
    const leagueName = league?.name || 'your league'
    const { createNotification } = await import('./notificationService.js')
    for (let i = 0; i < order.length; i++) {
      await createNotification(
        order[i],
        'fantasy_draft_order_set',
        `${leagueName} draft order updated — you're now picking #${i + 1} of ${numTeams}.`,
        { leagueId, slot: i + 1, total: numTeams },
      )
    }
  } catch (err) {
    logger.error({ err, leagueId }, 'Failed to send draft-reorder notifications')
  }

  logger.info({ leagueId, numTeams, totalPicks: picks.length }, 'Draft reordered')
  return { numTeams, totalPicks: picks.length, draftOrder: order }
}

/**
 * Make a draft pick.
 */
export async function makeDraftPick(leagueId, userId, playerId) {
  const settings = await getFantasySettings(leagueId)

  if (settings.draft_status === 'pending') {
    const err = new Error('Draft has not started yet')
    err.status = 400
    throw err
  }

  if (settings.draft_status === 'completed') {
    const err = new Error('Draft is already completed')
    err.status = 400
    throw err
  }

  // The room can be opened before the scheduled time so people can look
  // around and build a queue, but no pick may land early. Without this the
  // deferred autopick clock would be pointless: one eager manager picking
  // two days out sets lastPick.picked_at, which becomes the baseline for
  // pick 2, and the whole draft cascades forward off-schedule.
  //
  // Offline drafts are exempt — the commissioner is transcribing a draft
  // that already happened, whenever they get to it.
  if (settings.draft_date && settings.draft_mode !== 'offline') {
    const scheduledMs = new Date(settings.draft_date).getTime()
    if (Number.isFinite(scheduledMs) && Date.now() < scheduledMs) {
      const err = new Error(
        `The draft begins ${new Date(settings.draft_date).toLocaleString('en-US', {
          timeZone: 'America/Los_Angeles',
          weekday: 'short', month: 'short', day: 'numeric',
          hour: 'numeric', minute: '2-digit',
        })} PT. Set your queue until then.`,
      )
      err.status = 400
      throw err
    }
  }

  // Get next pick
  const { data: nextPick, error: nextPickError } = await supabase
    .from('fantasy_draft_picks')
    .select('*')
    .eq('league_id', leagueId)
    .is('player_id', null)
    .order('pick_number', { ascending: true })
    .limit(1)
    .single()

  // Without this, a pool timeout here surfaces to the drafter as "No picks
  // remaining" or "It is not your turn to pick" — both of which read as a
  // draft-state bug rather than a transient server problem, and neither of
  // which tells them to just try again. Seen live on 2026-09-04.
  throwIfInfra(nextPickError)
  if (!nextPick) {
    const err = new Error('No picks remaining')
    err.status = 400
    throw err
  }

  if (nextPick.user_id !== userId) {
    const err = new Error('It is not your turn to pick')
    err.status = 400
    throw err
  }

  // Check player not already drafted
  const { data: existing } = await supabase
    .from('fantasy_draft_picks')
    .select('id')
    .eq('league_id', leagueId)
    .eq('player_id', playerId)
    .maybeSingle()

  if (existing) {
    const err = new Error('This player has already been drafted')
    err.status = 409
    throw err
  }

  // Make the pick
  const { data: pick, error } = await supabase
    .from('fantasy_draft_picks')
    .update({
      player_id: playerId,
      picked_at: new Date().toISOString(),
      is_auto_pick: false,
    })
    .eq('id', nextPick.id)
    .select('*, nfl_players(full_name, position, team, headshot_url)')
    .single()

  if (error) throw error

  // Add to roster
  const slot = getDefaultSlot(pick.nfl_players?.position)
  await supabase.from('fantasy_rosters').insert({
    league_id: leagueId,
    user_id: userId,
    player_id: playerId,
    slot,
    acquired_via: 'draft',
  })

  // Check if draft is complete
  const { count: remaining } = await supabase
    .from('fantasy_draft_picks')
    .select('id', { count: 'exact', head: true })
    .eq('league_id', leagueId)
    .is('player_id', null)

  if (remaining === 0) {
    await supabase
      .from('fantasy_settings')
      .update({ draft_status: 'completed' })
      .eq('league_id', leagueId)
    logger.info({ leagueId }, 'Draft completed')
    // Auto-fill every user's starting lineup with their best players
    try {
      await autoFillLineupsForLeague(leagueId)
    } catch (err) {
      logger.error({ err, leagueId }, 'Failed to auto-fill lineups post-draft')
    }
    // Initialize waiver priority + FAAB budget for every member
    try {
      await initializeWaiverState(leagueId)
    } catch (err) {
      logger.error({ err, leagueId }, 'Failed to initialize waiver state post-draft')
    }
    // Generate the regular-season matchup schedule
    try {
      await generateMatchups(leagueId)
    } catch (err) {
      logger.error({ err, leagueId }, 'Failed to generate matchups post-draft')
    }
  }

  return { pick, remaining }
}

/**
 * Commissioner-only: record a pick for whoever is currently on the clock.
 * Used for in-person / offline drafts where the commish enters every pick
 * manually. Skips the "it is your turn" check that makeDraftPick enforces.
 */
export async function makeOfflineDraftPick(leagueId, commissionerId, playerId) {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', leagueId)
    .single()
  if (!league || league.commissioner_id !== commissionerId) {
    const err = new Error('Only the commissioner can record offline picks')
    err.status = 403
    throw err
  }

  const { data: nextPick } = await supabase
    .from('fantasy_draft_picks')
    .select('user_id')
    .eq('league_id', leagueId)
    .is('player_id', null)
    .order('pick_number', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (!nextPick) {
    const err = new Error('No picks remaining')
    err.status = 400
    throw err
  }

  // Delegate to makeDraftPick using the on-the-clock user's ID
  return makeDraftPick(leagueId, nextPick.user_id, playerId)
}

/**
 * Start a draft in offline mode. Commissioner enters all picks manually
 * after an in-person draft. No timers, no autopick.
 */
export async function startOfflineDraft(leagueId, commissionerId) {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', leagueId)
    .single()
  if (!league || league.commissioner_id !== commissionerId) {
    const err = new Error('Only the commissioner can start an offline draft')
    err.status = 403
    throw err
  }

  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('draft_status')
    .eq('league_id', leagueId)
    .single()

  if (settings?.draft_status !== 'pending') {
    const err = new Error('Draft has already been started')
    err.status = 400
    throw err
  }

  // Verify pick slots exist
  const { count } = await supabase
    .from('fantasy_draft_picks')
    .select('id', { count: 'exact', head: true })
    .eq('league_id', leagueId)
  if (!count) {
    const err = new Error('Initialize draft order first')
    err.status = 400
    throw err
  }

  await supabase
    .from('fantasy_settings')
    .update({ draft_status: 'in_progress', draft_started_at: new Date().toISOString(), draft_mode: 'offline' })
    .eq('league_id', leagueId)

  return { status: 'in_progress', mode: 'offline' }
}

/**
 * Commissioner undo: revert the most recent draft pick. Removes the player
 * from the roster and clears the pick slot so it can be re-picked.
 */
export async function undoLastDraftPick(leagueId, commissionerId) {
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', leagueId)
    .single()
  if (!league || league.commissioner_id !== commissionerId) {
    const err = new Error('Only the commissioner can undo picks')
    err.status = 403
    throw err
  }

  // Find the most recent completed pick
  const { data: lastPick } = await supabase
    .from('fantasy_draft_picks')
    .select('id, player_id, user_id, pick_number')
    .eq('league_id', leagueId)
    .not('player_id', 'is', null)
    .order('pick_number', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (!lastPick) {
    const err = new Error('No picks to undo')
    err.status = 400
    throw err
  }

  // Remove player from roster. Delete is by (league_id, user_id, player_id)
  // not primary key, so verify the row count as a silent-noop guard.
  const { error: rosterDelErr, count: rosterDeletedCount } = await supabase
    .from('fantasy_rosters')
    .delete({ count: 'exact' })
    .eq('league_id', leagueId)
    .eq('user_id', lastPick.user_id)
    .eq('player_id', lastPick.player_id)
  if (rosterDelErr) {
    logger.error({ err: rosterDelErr, leagueId, lastPick }, 'undo draft pick: roster delete failed')
    throw rosterDelErr
  }
  if ((rosterDeletedCount ?? 0) !== 1) {
    logger.error({ leagueId, lastPick, rosterDeletedCount }, 'undo draft pick: expected to delete 1 roster row but did not')
    const err = new Error('Failed to undo the draft pick — refresh and try again')
    err.status = 500
    throw err
  }

  // Clear the pick slot
  await supabase
    .from('fantasy_draft_picks')
    .update({ player_id: null, picked_at: null, is_auto_pick: null })
    .eq('id', lastPick.id)

  // If draft was completed, revert to in_progress
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('draft_status')
    .eq('league_id', leagueId)
    .single()

  if (settings?.draft_status === 'completed') {
    await supabase
      .from('fantasy_settings')
      .update({ draft_status: 'in_progress' })
      .eq('league_id', leagueId)
  }

  return { undone: lastPick }
}

/**
 * After the draft completes, fill every user's starting lineup using
 * DRAFT ORDER: the first player drafted at each position becomes the
 * starter, subsequent picks fall to FLEX (if eligible) or BENCH.
 *
 * Slot count comes from the league's `roster_slots` config so leagues
 * with non-default lineups (e.g., 2WR instead of 3) don't get extra
 * players forced into nonexistent starter slots.
 */
export async function autoFillLineupsForLeague(leagueId) {
  const settings = await getFantasySettings(leagueId)
  const rosterSlots = settings?.roster_slots || { qb: 1, rb: 2, wr: 2, te: 1, flex: 1, k: 1, def: 1, bench: 6 }

  // Build the ordered starter slot plan. Keys must match STARTER_SLOTS_TRAD
  // convention (qb / rb1..rbN / wr1..wrN / te / flex / k / def). FLEX accepts
  // RB/WR/TE; SUPERFLEX (if config has it) additionally accepts QB.
  // Ordered starter slots come from utils/rosterSlots — the single
  // definition shared with the lineup validator, routes/dfs and the
  // client mirror. This used to be an inline list here and in one other
  // function, and the two drifted.
  const starterPlan = buildStarterSlots(rosterSlots).map((sl) => ({ key: sl.key, accepts: sl.positions }))

  // Picks in draft order — earliest pick at each position wins the starter slot.
  const { data: picks } = await supabase
    .from('fantasy_draft_picks')
    .select('user_id, player_id, pick_number, nfl_players(position)')
    .eq('league_id', leagueId)
    .not('player_id', 'is', null)
    .order('pick_number', { ascending: true })

  if (!picks?.length) return

  const { data: rosters } = await supabase
    .from('fantasy_rosters')
    .select('id, user_id, player_id, slot')
    .eq('league_id', leagueId)

  // Map player_id → roster row id so we can update by id later
  const rosterByPlayer = {}
  for (const r of rosters || []) rosterByPlayer[r.player_id] = r

  // Group picks by user, keep draft-order via the picks query above
  const picksByUser = {}
  for (const p of picks) {
    if (!picksByUser[p.user_id]) picksByUser[p.user_id] = []
    picksByUser[p.user_id].push(p)
  }

  let updatedTotal = 0
  for (const [userId, userPicks] of Object.entries(picksByUser)) {
    const slotByKey = {} // key (e.g. 'rb1') → player_id

    for (const pick of userPicks) {
      const pos = pick.nfl_players?.position
      if (!pos) continue
      for (const slotDef of starterPlan) {
        if (!slotDef.accepts.includes(pos)) continue
        if (slotByKey[slotDef.key]) continue
        slotByKey[slotDef.key] = pick.player_id
        break
      }
    }

    // Inverse: player_id → slot
    const slotByPlayer = {}
    for (const [key, playerId] of Object.entries(slotByKey)) slotByPlayer[playerId] = key

    for (const pick of userPicks) {
      const rosterRow = rosterByPlayer[pick.player_id]
      if (!rosterRow) continue
      const newSlot = slotByPlayer[pick.player_id] || 'bench'
      if (newSlot === rosterRow.slot) continue
      const { error } = await supabase
        .from('fantasy_rosters')
        .update({ slot: newSlot })
        .eq('id', rosterRow.id)
      if (error) {
        logger.error({ error, rosterId: rosterRow.id, leagueId, userId, newSlot }, 'Failed to update roster slot')
      } else {
        updatedTotal++
      }
    }
  }

  logger.info({ leagueId, users: Object.keys(picksByUser).length, updated: updatedTotal }, 'Auto-filled post-draft lineups')
}

/**
 * Promote bench-eligible players into any empty starter slots for one
 * user. Used after trades and waiver swaps so vacated lineup slots get
 * refilled instead of sitting empty while new players pile up on the
 * bench — which would otherwise leave the lineup looking incomplete and
 * trip the roster-cap check on the next add.
 */
export async function fillEmptyStarterSlots(leagueId, userId) {
  if (!leagueId || !userId) return
  const settings = await getFantasySettings(leagueId)
  const rosterSlots = settings?.roster_slots || { qb: 1, rb: 2, wr: 2, te: 1, flex: 1, k: 1, def: 1, bench: 6 }

  // Ordered starter slots come from utils/rosterSlots — the single
  // definition shared with the lineup validator, routes/dfs and the
  // client mirror. This used to be an inline list here and in one other
  // function, and the two drifted.
  const starterPlan = buildStarterSlots(rosterSlots).map((sl) => ({ key: sl.key, accepts: sl.positions }))
  const starterKeys = new Set(starterPlan.map((s) => s.key))

  const { data: roster } = await supabase
    .from('fantasy_rosters')
    .select('id, slot, player_id, nfl_players(position)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
  if (!roster?.length) return

  // Step 1: demote orphan starter rows. A row counts as orphan if its slot
  // looks starter-shaped (qb/rb*/wr*/te/flex/superflex/k/def) but isn't in
  // the league's current starter plan — e.g. 'wr3' in a wr=2 league after a
  // commissioner shrunk the position count, or after a draft that ran with
  // a different config.
  function isOrphanStarterSlot(slot) {
    if (!slot) return false
    const s = String(slot).toLowerCase()
    if (starterKeys.has(s)) return false
    if (s === 'bench' || s.startsWith('bench')) return false
    if (s === 'ir' || s.startsWith('ir')) return false
    // Slot looks like a starter key (qb / rb1 / wr1 / te / flex / etc.) but
    // isn't valid for this league — orphan.
    return /^(qb|te|flex|superflex|k|def|rb[0-9]+|wr[0-9]+|dl[0-9]+|lb[0-9]+|db[0-9]+|s[0-9]+)$/.test(s)
  }
  for (const r of roster) {
    if (!isOrphanStarterSlot(r.slot)) continue
    const { error } = await supabase
      .from('fantasy_rosters')
      .update({ slot: 'bench' })
      .eq('id', r.id)
    if (error) {
      logger.error({ error, leagueId, userId, oldSlot: r.slot }, 'Failed to demote orphan slot')
      continue
    }
    r.slot = 'bench'
  }

  const filledStarterKeys = new Set(
    roster.filter((r) => starterKeys.has(r.slot)).map((r) => r.slot)
  )

  // Step 2: walk slot plan in priority order; promote the first eligible
  // benched player into each empty starter slot.
  for (const slotDef of starterPlan) {
    if (filledStarterKeys.has(slotDef.key)) continue
    const candidate = roster.find((r) => {
      const pos = r.nfl_players?.position
      if (!pos || !slotDef.accepts.includes(pos)) return false
      if (starterKeys.has(r.slot)) return false // already in another starter slot
      if (r.slot && r.slot.startsWith('ir')) return false // skip IR
      return true
    })
    if (!candidate) continue
    const { error } = await supabase
      .from('fantasy_rosters')
      .update({ slot: slotDef.key })
      .eq('id', candidate.id)
    if (error) {
      logger.error({ error, leagueId, userId, slot: slotDef.key }, 'Failed to promote bench player')
      continue
    }
    candidate.slot = slotDef.key
    filledStarterKeys.add(slotDef.key)
  }
}

/**
 * Auto-pick for a user who missed their timer. Order of preference:
 *   1. The user's in-room draft queue (fantasy_draft_queues)
 *   2. The user's big-board rankings (fantasy_user_rankings — the same
 *      table their Draft Prep / My Rankings board writes to)
 *   3. League-wide ADP fallback (nfl_players.search_rank)
 */
export async function autoDraftPick(leagueId, userId) {
  // Get drafted set
  const { data: draftedIds } = await supabase
    .from('fantasy_draft_picks')
    .select('player_id')
    .eq('league_id', leagueId)
    .not('player_id', 'is', null)

  const drafted = new Set((draftedIds || []).map((d) => d.player_id))

  // Compute the user's current roster (position counts) + total rounds
  // so autodraft respects position caps and force-fills required starter
  // slots (K/DEF) in the final rounds. Human drafters can skip slots
  // deliberately; an autodrafted team should end up with a legal roster.
  const settings = await getFantasySettings(leagueId)
  const rosterSlots = settings?.roster_slots || { qb: 1, rb: 2, wr: 2, te: 1, flex: 1, k: 1, def: 1, bench: 6 }
  const totalRounds = Object.entries(rosterSlots).reduce((sum, [k, v]) => sum + (k === 'ir' ? 0 : (v || 0)), 0)

  const { data: userPickRows } = await supabase
    .from('fantasy_draft_picks')
    .select('nfl_players(full_name, position, team)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .not('player_id', 'is', null)

  // Overrides matter here too, or autopick counts a roster differently
  // than every other surface. searchAvailablePlayers, getRoster and both
  // setLineup paths already overlay them; this was the one that didn't,
  // so an overridden player counted toward the wrong position cap.
  const autoOverrideMap = await loadNflPositionOverrides()
  const have = { QB: 0, RB: 0, WR: 0, TE: 0, K: 0, DEF: 0, DL: 0, LB: 0, DB: 0, S: 0 }
  for (const p of userPickRows || []) {
    const row = p.nfl_players
    if (!row) continue
    applyNflPositionOverride(row, autoOverrideMap)
    // Count a two-way player against the first slot family he fits.
    for (const part of String(row.position || '').split('/').map((x) => x.trim())) {
      if (part && have[part] != null) { have[part] += 1; break }
    }
  }
  const userPicksMade = userPickRows?.length || 0
  const roundsRemaining = totalRounds - userPicksMade

  // Position caps — mirrors the mock-draft heuristic: starters + flex
  // overflow + a small buffer for depth. Beyond this, autodraft won't
  // hoard a position it can't use.
  const flex = rosterSlots.flex || 0
  // The +1 depth buffer must only apply when the league actually starts
  // that position. Unconditionally, `(rosterSlots.dl || 0) + 1` evaluates
  // to 1 in a league with ZERO defensive slots, which made every IDP look
  // draftable to autopick. Travis Hunter is listed at DB and sits on all
  // 14 John Madden Invitational boards, so an expired clock could have put
  // a defensive back on a roster that has no defensive slot -- a player
  // human drafters cannot even see in the pool.
  const idpCap = (slots) => (slots > 0 ? slots + 1 : 0)
  const maxByPos = {
    QB: (rosterSlots.qb || 0) + 1 + (rosterSlots.superflex || 0),
    RB: (rosterSlots.rb || 0) + flex + 2,
    WR: (rosterSlots.wr || 0) + flex + 2,
    TE: (rosterSlots.te || 0) + flex + 1,
    K: (rosterSlots.k || 0),
    DEF: (rosterSlots.def || 0),
    DL: idpCap(rosterSlots.dl || 0),
    LB: idpCap(rosterSlots.lb || 0),
    DB: idpCap(rosterSlots.db || 0),
    S: idpCap(rosterSlots.s || 0),
  }

  // Belt-and-braces: mirror the pool searchAvailablePlayers builds, so
  // autopick can never select someone the drafters can't see. The cap
  // table above governs how MANY of a position a team may hold; this
  // governs whether the position exists in this league at all.
  const hasIdpSlots = (rosterSlots.lb || 0) + (rosterSlots.dl || 0)
    + (rosterSlots.db || 0) + (rosterSlots.s || 0) > 0
  const IDP_RAW = new Set(['DE', 'DT', 'NT', 'DL', 'LB', 'ILB', 'OLB', 'MLB', 'CB', 'S', 'FS', 'SS', 'DB'])
  const OFFENSE_RAW = new Set(['QB', 'RB', 'WR', 'TE', 'K', 'DEF'])
  // Split-aware, matching searchAvailablePlayers: an admin override like
  // "LB/DL" counts as IDP on either part.
  function inLeaguePool(pos) {
    const parts = String(pos || '').split('/').map((p) => p.trim()).filter(Boolean)
    if (!parts.length) return false
    return parts.some((p) => (IDP_RAW.has(p) ? hasIdpSlots : OFFENSE_RAW.has(p)))
  }

  // Starter forcing: once there are no more rounds to spare than unfilled
  // REQUIRED starting slots, autopick may only take players who fill one.
  //
  // This used to cover K and DEF only, so nothing stopped an autodrafted
  // team from finishing with zero running backs. The caps above merely
  // prevent hoarding -- in a 14-team superflex league the QB cap is 3, so
  // a queue listing three quarterbacks got all three before a single RB.
  // Yahoo and ESPN both draft for need rather than pure best-available for
  // exactly this reason; a fully autodrafted roster has to be startable.
  //
  // Only true starting slots count. flex / superflex / bench / IR are
  // deliberately excluded: they accept several positions, so they create
  // no specific need and would otherwise force picks that aren't required.
  const SLOT_KEY_BY_FAMILY = {
    QB: 'qb', RB: 'rb', WR: 'wr', TE: 'te', K: 'k', DEF: 'def',
    DL: 'dl', LB: 'lb', DB: 'db', S: 's',
  }
  const need = {}
  for (const [family, key] of Object.entries(SLOT_KEY_BY_FAMILY)) {
    need[family] = Math.max(0, (rosterSlots[key] || 0) - (have[family] || 0))
  }
  const totalNeed = Object.values(need).reduce((sum, n) => sum + n, 0)
  const mustFillStarters = totalNeed > 0 && roundsRemaining <= totalNeed

  // Does this player fill one of the still-empty required slots? Raw NFL
  // codes are normalized to slot families first (DE -> DL, CB -> DB), and
  // it's split-aware so a two-way "WR/DB" can satisfy either.
  function fillsNeed(pos) {
    return String(pos || '').split('/').map((p) => p.trim()).filter(Boolean)
      .some((p) => (need[normalizeSinglePosition(p)] || 0) > 0)
  }

  // Helper: is this position still eligible for this user?
  // Split-aware: a two-way player is eligible if ANY of his positions has
  // room. Travis Hunter overrides to "WR/DB" — matching on the whole
  // string found no cap entry and silently rejected him, so autopick would
  // never take a player the drafters can see and select by hand.
  function isEligible(pos) {
    if (!pos) return true
    const parts = String(pos).split('/').map((p) => p.trim()).filter(Boolean)
    if (!parts.length) return true
    const roundNum = userPicksMade + 1
    return parts.some((p) => {
      if ((have[p] || 0) >= (maxByPos[p] || 0)) return false
      // Delay K/DEF unless forced (mock-draft logic: no K/DEF before final rounds)
      if (!mustFillStarters && (p === 'K' || p === 'DEF') && roundNum < 11) return false
      return true
    })
  }

  // Given a list of candidate player IDs, filter to eligible ones by
  // fetching their positions and applying isEligible + drafted checks.
  async function firstEligible(candidateIds) {
    if (!candidateIds?.length) return null
    const undrafted = candidateIds.filter((id) => !drafted.has(id))
    if (!undrafted.length) return null
    // Fetch positions for the candidates. Preserve the input order.
    const { data: rows } = await supabase
      .from('nfl_players')
      .select('id, full_name, position, team')
      .in('id', undrafted)
    const posById = {}
    for (const r of rows || []) {
      applyNflPositionOverride(r, autoOverrideMap)
      posById[r.id] = r.position
    }
    // If K/DEF is forced, only return K or DEF candidates.
    let fallbackId = null
    for (const id of undrafted) {
      const pos = posById[id]
      // A queued or highly-ranked player from outside this league's pool
      // is skipped, not drafted. Boards are shared across leagues (and
      // Draft Prep boards span every format), so they routinely contain
      // players this particular league has no slot for.
      if (!inLeaguePool(pos)) continue
      if (mustFillStarters) {
        // Still honours the user's ORDER — it walks the queue, then the
        // rankings, and takes the first entry that fills a hole. It only
        // skips players who would leave a starting slot empty.
        if (fillsNeed(pos)) return id
        continue
      }
      if (isEligible(pos)) {
        // Prefer a player who fills a still-empty REQUIRED starter slot over
        // pure best-available, and remember the best non-filler as a fallback.
        //
        // Without this, autopick was best-available-within-caps until the
        // late-round forcing kicked in, and early ADP is RB-heavy — so in a
        // league starting 2 RB and 1 FLEX an autodrafter took FIVE running
        // backs before its first quarterback, which is the RB cap
        // (rb + flex + 2) exactly. It never broke a rule; it just had no
        // reason to prefer the position it actually still needed.
        //
        // This is a preference, not a restriction: it still walks the user's
        // queue and rankings in order and still takes the best available, it
        // just asks "does this fill a hole?" first. K and DEF are excluded
        // until round 11 by isEligible above, so they don't get pulled early
        // just for being unfilled. FLEX and SUPERFLEX are excluded from the
        // need table by design, so depth still comes from best-available once
        // the required slots are covered.
        if (fillsNeed(pos)) return id
        if (fallbackId == null) fallbackId = id
      }
    }
    // Nobody filled a hole — take the best eligible player we saw. This is
    // the old behaviour, now the fallback rather than the first answer.
    return fallbackId
  }

  // 1. Try the user's in-room draft queue first
  const { data: queueRows } = await supabase
    .from('fantasy_draft_queues')
    .select('player_id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .order('rank', { ascending: true })
  let pickId = await firstEligible((queueRows || []).map((q) => q.player_id))

  // 2. Fallback: best available from the user's big-board rankings.
  //    If the league is synced to Draft Prep, the rankings live in
  //    draft_prep_rankings — same branch logic getMyRankings uses.
  if (!pickId) {
    const syncInfo = await getLeagueSyncInfo(leagueId, userId)
    let rankingRows = null
    if (syncInfo.isSynced) {
      // Paged for the same reason as getMyRankings — clipping here would
      // make a late-round autopick fall through to ADP even though the
      // user had ranked that player.
      rankingRows = await fetchAll(
        supabase
          .from('draft_prep_rankings')
          .select('player_id')
          .eq('user_id', userId)
          .eq('roster_config_hash', syncInfo.roster_config_hash)
          .eq('scoring_format', syncInfo.scoring_format)
          .order('rank', { ascending: true }),
      )
    } else {
      const { data } = await supabase
        .from('fantasy_user_rankings')
        .select('player_id')
        .eq('league_id', leagueId)
        .eq('user_id', userId)
        .order('rank', { ascending: true })
      rankingRows = data
    }
    pickId = await firstEligible((rankingRows || []).map((r) => r.player_id))
  }

  // 3. Fallback: best available by Sleeper search_rank (league-wide ADP).
  //    Filter positions server-side too when K/DEF is forced.
  if (!pickId) {
    // IDP positions are included only when the league starts them —
    // otherwise this fallback could never fill a DL/LB/DB/S slot in a
    // league that has them.
    let positionFilter = hasIdpSlots
      ? ['QB', 'RB', 'WR', 'TE', 'K', 'DEF', ...IDP_RAW]
      : ['QB', 'RB', 'WR', 'TE', 'K', 'DEF']
    if (mustFillStarters) {
      // Narrow to the raw NFL codes that roll up to a still-unfilled slot
      // family, so the query itself can't return a player who doesn't help.
      const RAW_BY_FAMILY = {
        QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'],
        DL: ['DE', 'DT', 'NT', 'DL'], LB: ['LB', 'ILB', 'OLB', 'MLB'],
        DB: ['CB', 'DB'], S: ['S', 'FS', 'SS'],
      }
      positionFilter = Object.keys(need)
        .filter((family) => need[family] > 0)
        .flatMap((family) => RAW_BY_FAMILY[family] || [])
    }
    // No .limit(): matches searchAvailablePlayers/getAdpList depth so a
    // late-round autopick in a deep league never falls off the end of a
    // 300-cap and returns null.
    // Cached: this is a global ADP-ordered list, identical for every league
    // and every user, but it was re-scanning ~800 rows on every single
    // autopick. With several drafts running at once the autopick loop is
    // serial, so each uncached scan delayed every other league's clock.
    const bestAvailable = await cached(
      `nflAdpFallback:${positionFilter.join(',')}`,
      PLAYER_POOL_TTL_MS,
      () => fetchAll(
        supabase
          .from('nfl_players')
          .select('id, position')
          .in('position', positionFilter)
          .not('team', 'is', null)
          .order('search_rank', { ascending: true })
      )
    )
    for (const p of bestAvailable || []) {
      if (drafted.has(p.id)) continue
      if (!mustFillStarters && !isEligible(p.position)) continue
      pickId = p.id
      break
    }
  }

  if (!pickId) {
    logger.warn({ leagueId, userId }, 'No available players for auto-pick')
    return null
  }

  // Use makeDraftPick but mark as auto
  const result = await makeDraftPick(leagueId, userId, pickId)

  // Mark as auto-pick
  await supabase
    .from('fantasy_draft_picks')
    .update({ is_auto_pick: true })
    .eq('id', result.pick.id)

  return result
}

/**
 * Start the draft.
 */
export async function startDraft(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (settings.draft_status !== 'pending') {
    const err = new Error('Draft cannot be started')
    err.status = 400
    throw err
  }

  // Check draft picks exist
  const { count } = await supabase
    .from('fantasy_draft_picks')
    .select('id', { count: 'exact', head: true })
    .eq('league_id', leagueId)

  if (!count) {
    const err = new Error('Initialize the draft order first')
    err.status = 400
    throw err
  }

  await supabase
    .from('fantasy_settings')
    .update({ draft_status: 'in_progress', draft_started_at: new Date().toISOString() })
    .eq('league_id', leagueId)

  logger.info({ leagueId }, 'Draft started')
  return { status: 'in_progress' }
}

/**
 * Look up the global rank of a user's team in this league. Returns the
 * format group definition, the user's row, and the top 10 + 2 above/below
 * the user (sandwich) for context. Null if no group exists yet.
 */
export async function getGlobalRank(leagueId, userId) {
  // First find the user's row
  const { data: mine } = await supabase
    .from('fantasy_global_rankings')
    .select('format_hash, total_points, games_played, rank_in_group')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .maybeSingle()

  if (!mine) {
    // No ranking row — figure out why so the UI can explain it
    // 1. Has the cron ever run at all?
    const { count: anyGroups } = await supabase
      .from('fantasy_format_groups')
      .select('format_hash', { count: 'exact', head: true })
    if (!anyGroups) {
      return { status: 'pending', reason: 'not_yet_computed' }
    }

    // 2. Does this league use custom scoring rules?
    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('scoring_rules, num_teams, scoring_format')
      .eq('league_id', leagueId)
      .single()

    const hasCustomRules = !!(settings?.scoring_rules && Object.keys(settings.scoring_rules).length)
    return {
      status: 'no_group',
      reason: hasCustomRules ? 'custom_rules' : 'unique_format',
      league_settings: settings || null,
    }
  }

  // Format group details
  const { data: group } = await supabase
    .from('fantasy_format_groups')
    .select('*')
    .eq('format_hash', mine.format_hash)
    .single()

  if (!group) return null

  // Top 10
  const { data: top10 } = await supabase
    .from('fantasy_global_rankings')
    .select('rank_in_group, total_points, games_played, league_id, user_id, leagues(name), users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('format_hash', mine.format_hash)
    .order('rank_in_group', { ascending: true })
    .limit(10)

  // Sandwich (2 above, user, 2 below) — only if user is outside top 10
  let sandwich = null
  if (mine.rank_in_group > 10) {
    const lo = Math.max(1, mine.rank_in_group - 2)
    const hi = mine.rank_in_group + 2
    const { data: surround } = await supabase
      .from('fantasy_global_rankings')
      .select('rank_in_group, total_points, games_played, league_id, user_id, leagues(name), users(id, username, display_name, avatar_url, avatar_emoji)')
      .eq('format_hash', mine.format_hash)
      .gte('rank_in_group', lo)
      .lte('rank_in_group', hi)
      .order('rank_in_group', { ascending: true })
    sandwich = surround || []
  }

  return {
    status: 'ok',
    format: group,
    me: mine,
    top10: top10 || [],
    sandwich,
  }
}

/**
 * Get a user's per-league custom rankings. If empty, lazily seeds with the
 * top 400 active players ordered by the league's scoring projection.
 * Returns a flat ordered list with full player data joined.
 */
const RANKINGS_SEED_SIZE = 400
const SCORING_PROJ_COL = {
  ppr: 'projected_pts_ppr',
  half_ppr: 'projected_pts_half_ppr',
  standard: 'projected_pts_std',
}

async function seedUserRankings(leagueId, userId) {
  const settings = await getFantasySettings(leagueId)
  const scoringFormat = settings?.scoring_format || 'half_ppr'
  const rosterSlots = settings?.roster_slots || {}
  const isSuperflex = (rosterSlots.superflex || 0) > 0 || (rosterSlots.qb || 0) >= 2

  // Pull every draftable player so we can rank them ourselves with the
  // same effective-ADP function the draft player browser uses. This
  // means new league copies seed in the EXACT order the user will see
  // on the draft board (scoring-aware + SuperFlex-aware).
  // DEFs queried separately so they're guaranteed in the pool even though
  // they typically have very high (or null) search_rank values.
  // No .limit(): full offensive pool feeds the rankings-seed generator so
  // even 20-team superflex deep configs get a complete ADP-ordered seed.
  const [offensiveRows, defResult] = await Promise.all([
    fetchAll(
      supabase
        .from('nfl_players')
        .select('id, position, search_rank, adp_ppr, adp_half_ppr')
        .in('position', ['QB', 'RB', 'WR', 'TE', 'K'])
        .not('team', 'is', null)
        .order('search_rank', { ascending: true, nullsFirst: false })
    ),
    supabase
      .from('nfl_players')
      .select('id, position, search_rank, adp_ppr, adp_half_ppr')
      .eq('position', 'DEF')
      .not('team', 'is', null),
  ])
  const pool = [...offensiveRows, ...(defResult.data || [])]

  if (!pool.length) return

  const ranked = pool
    .map((p) => ({ ...p, _adp: computeEffectiveAdp(p, scoringFormat, isSuperflex) }))
    .sort((a, b) => a._adp - b._adp)
    .slice(0, RANKINGS_SEED_SIZE)

  const rows = ranked.map((p, i) => ({
    league_id: leagueId,
    user_id: userId,
    player_id: p.id,
    rank: i,
  }))
  const { error } = await supabase.from('fantasy_user_rankings').insert(rows)
  if (error) throw error
}

export async function getMyRankings(leagueId, userId) {
  // Check if this league is synced to draft prep
  const syncInfo = await getLeagueSyncInfo(leagueId, userId)
  if (syncInfo.isSynced) {
    // Paged: a synced prep board can exceed Supabase's silent 1000-row cap
    // (largest live board is 1097). Ordered by rank ascending, an unpaged
    // read clips the LOWEST-ranked players -- exactly the deep bench that
    // late-round autodraft falls back on.
    const data = await fetchAll(
      supabase
        .from('draft_prep_rankings')
        .select('player_id, rank, nfl_players(id, full_name, position, team, headshot_url, injury_status, bye_week, projected_pts_half_ppr, projected_pts_ppr, projected_pts_std, search_rank)')
        .eq('user_id', userId)
        .eq('roster_config_hash', syncInfo.roster_config_hash)
        .eq('scoring_format', syncInfo.scoring_format)
        .order('rank', { ascending: true }),
    )
    return data || []
  }

  const { data: existing, error: existingErr } = await supabase
    .from('fantasy_user_rankings')
    .select('player_id, rank')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .limit(1)
  if (existingErr) throw existingErr

  if (!existing?.length) {
    await seedUserRankings(leagueId, userId)
  }

  const { data, error } = await supabase
    .from('fantasy_user_rankings')
    .select('player_id, rank, nfl_players(id, full_name, position, team, headshot_url, injury_status, bye_week, projected_pts_half_ppr, projected_pts_ppr, projected_pts_std, search_rank)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .order('rank', { ascending: true })
  if (error) throw error
  return data || []
}

/**
 * Replace a user's rankings with the given ordered list of player IDs.
 * Wipes existing and re-inserts in order — simple and correct.
 */
export async function setMyRankings(leagueId, userId, playerIds) {
  if (!Array.isArray(playerIds)) {
    const err = new Error('playerIds must be an array')
    err.status = 400
    throw err
  }

  // If synced, write to draft prep rankings (same underlying data)
  const syncInfo = await getLeagueSyncInfo(leagueId, userId)
  if (syncInfo.isSynced) {
    await supabase
      .from('draft_prep_rankings')
      .delete()
      .eq('user_id', userId)
      .eq('roster_config_hash', syncInfo.roster_config_hash)
      .eq('scoring_format', syncInfo.scoring_format)

    if (!playerIds.length) return { count: 0 }
    const rows = playerIds.map((pid, i) => ({
      user_id: userId,
      roster_config_hash: syncInfo.roster_config_hash,
      scoring_format: syncInfo.scoring_format,
      player_id: pid,
      rank: i,
    }))
    const { error } = await supabase.from('draft_prep_rankings').insert(rows)
    if (error) throw error
    return { count: rows.length }
  }

  await supabase
    .from('fantasy_user_rankings')
    .delete()
    .eq('league_id', leagueId)
    .eq('user_id', userId)

  if (!playerIds.length) return { count: 0 }
  const rows = playerIds.map((pid, i) => ({
    league_id: leagueId,
    user_id: userId,
    player_id: pid,
    rank: i,
  }))
  const { error } = await supabase.from('fantasy_user_rankings').insert(rows)
  if (error) throw error
  return { count: rows.length }
}

/**
 * Wipe + re-seed from current ADP. Used when projections have shifted and
 * the user wants a fresh starting point.
 */
export async function resetMyRankings(leagueId, userId) {
  // If synced, reset draft prep rankings instead
  const syncInfo = await getLeagueSyncInfo(leagueId, userId)
  if (syncInfo.isSynced) {
    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('roster_slots')
      .eq('league_id', leagueId)
      .single()
    const { resetDraftPrepRankings } = await import('./draftPrepService.js')
    await resetDraftPrepRankings(userId, syncInfo.roster_config_hash, syncInfo.scoring_format, settings?.roster_slots)
    return { reset: true }
  }

  await supabase
    .from('fantasy_user_rankings')
    .delete()
    .eq('league_id', leagueId)
    .eq('user_id', userId)
  await seedUserRankings(leagueId, userId)
  return { reset: true }
}

/**
 * Pause an in-progress draft (commissioner only — caller must enforce).
 * Autopick loop will skip paused drafts entirely.
 */
export async function pauseDraft(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (settings.draft_status !== 'in_progress') {
    const err = new Error('Only an in-progress draft can be paused')
    err.status = 400
    throw err
  }
  await supabase
    .from('fantasy_settings')
    .update({ draft_status: 'paused' })
    .eq('league_id', leagueId)
  logger.info({ leagueId }, 'Draft paused')
  return { status: 'paused' }
}

/**
 * Resume a paused draft. Stamps draft_resumed_at so the autopick clock
 * baseline starts fresh — users don't get insta-picked because their clock
 * "ran out" while paused.
 */
export async function resumeDraft(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (settings.draft_status !== 'paused') {
    const err = new Error('Only a paused draft can be resumed')
    err.status = 400
    throw err
  }
  await supabase
    .from('fantasy_settings')
    .update({ draft_status: 'in_progress', draft_resumed_at: new Date().toISOString() })
    .eq('league_id', leagueId)
  logger.info({ leagueId }, 'Draft resumed')
  return { status: 'in_progress' }
}

/**
 * Commissioner sets a user's autodraft status.
 * When enabled, the user's picks fire immediately (no timer wait).
 */
export async function setUserAutoDraft(leagueId, userId, enabled) {
  const settings = await getFantasySettings(leagueId)
  if (settings.draft_status !== 'in_progress') {
    const err = new Error('Draft must be in progress')
    err.status = 400
    throw err
  }
  const current = settings.auto_drafting_users || []
  let updated
  if (enabled) {
    updated = current.includes(userId) ? current : [...current, userId]
  } else {
    updated = current.filter((id) => id !== userId)
  }
  await supabase
    .from('fantasy_settings')
    .update({
      auto_drafting_users: updated,
      // Records WHEN the flag changed, so processDraftAutopicks can tell a
      // flag set before this turn (absent manager — pick instantly) from one
      // set during it (present manager mid-decision — let their clock run).
      auto_draft_updated_at: new Date().toISOString(),
    })
    .eq('league_id', leagueId)
  logger.info({ leagueId, userId, enabled }, 'Autodraft status updated')
  return { auto_drafting_users: updated }
}

/**
 * User cancels their own autodraft. Also resets the timer baseline
 * so they get a fresh pick clock if they're currently on the clock.
 */
export async function cancelMyAutoDraft(leagueId, userId) {
  const settings = await getFantasySettings(leagueId)
  if (settings.draft_status !== 'in_progress') {
    const err = new Error('Draft must be in progress')
    err.status = 400
    throw err
  }
  const updated = (settings.auto_drafting_users || []).filter((id) => id !== userId)
  await supabase
    .from('fantasy_settings')
    .update({ auto_drafting_users: updated, draft_resumed_at: new Date().toISOString() })
    .eq('league_id', leagueId)
  logger.info({ leagueId, userId }, 'User cancelled autodraft')
  return { auto_drafting_users: updated }
}

/**
 * Get a user's pre-rank draft queue (ordered).
 */
export async function getDraftQueue(leagueId, userId) {
  const { data, error } = await supabase
    .from('fantasy_draft_queues')
    .select('player_id, rank, nfl_players(id, full_name, position, team, headshot_url, injury_status, search_rank)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .order('rank', { ascending: true })
  if (error) throw error
  return data || []
}

/**
 * Replace a user's draft queue with the given ordered list of player IDs.
 * The order of the array is the rank (index 0 = top).
 */
export async function setDraftQueue(leagueId, userId, playerIds) {
  if (!Array.isArray(playerIds)) {
    const err = new Error('playerIds must be an array')
    err.status = 400
    throw err
  }
  // De-dupe while preserving order. A repeated id in one payload violates
  // UNIQUE (league_id, user_id, player_id) and 500s the whole request.
  const unique = [...new Set(playerIds)]

  if (!unique.length) {
    const { error: wipeError } = await supabase
      .from('fantasy_draft_queues')
      .delete()
      .eq('league_id', leagueId)
      .eq('user_id', userId)
    throwIfInfra(wipeError)
    if (wipeError) throw wipeError
    return { count: 0 }
  }

  const rows = unique.map((pid, i) => ({
    league_id: leagueId,
    user_id: userId,
    player_id: pid,
    rank: i,
  }))

  // Upsert rather than wipe-then-insert. The old order was DELETE followed
  // by INSERT, which is not atomic: two concurrent saves interleave as
  // delete/delete/insert/insert and the second insert dies on the unique
  // constraint. That is exactly what happened on 2026-09-04 — the same
  // player queued three times inside 190ms, three unhandled 23505s, three
  // 500s back to a drafter who was just reordering their queue.
  // Upserting is idempotent, so identical concurrent saves both succeed.
  const { error } = await supabase
    .from('fantasy_draft_queues')
    .upsert(rows, { onConflict: 'league_id,user_id,player_id' })
  throwIfInfra(error)
  if (error) throw error

  // Drop anything the user removed from the queue. Done after the upsert
  // so a failure here leaves a superset (harmless — the autopicker skips
  // drafted players) rather than an empty queue.
  const { data: existing, error: readError } = await supabase
    .from('fantasy_draft_queues')
    .select('player_id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
  throwIfInfra(readError)
  const wanted = new Set(unique)
  const stale = (existing || []).map((r) => r.player_id).filter((pid) => !wanted.has(pid))
  if (stale.length) {
    const { error: pruneError } = await supabase
      .from('fantasy_draft_queues')
      .delete()
      .eq('league_id', leagueId)
      .eq('user_id', userId)
      .in('player_id', stale)
    throwIfInfra(pruneError)
    if (pruneError) throw pruneError
  }

  return { count: rows.length }
}

/**
 * Compute traditional fantasy league standings from fantasy_matchups.
 *
 * Wins/losses/ties are counted only from `status='completed'` matchups
 * (which means scoreFantasyMatchupsWeek has flipped them to completed
 * after the late Monday Night Football tick). PF/PA accumulate across
 * all scored matchups regardless of status, so users see live totals
 * during the week, but W/L only updates once Monday night is over.
 *
 * Sorted by wins DESC, then PF DESC as the tiebreaker.
 */
export async function getFantasyStandings(leagueId) {
  // Salary cap leagues have no head-to-head matchups, and everything below
  // derives from fantasy_matchups — so this returned every member with zeroes
  // and the Standings tab showed "--" for wins and points while
  // dfs_weekly_results already held real totals.
  //
  // Delegates to getDFSStandings and maps it onto the shape the shared
  // FantasyStandings component reads: it already relabels these columns as
  // "Wins" and "Points" for salary cap, it just never received the numbers.
  const { data: leagueFormat } = await supabase
    .from('fantasy_settings')
    .select('format')
    .eq('league_id', leagueId)
    .maybeSingle()

  if (leagueFormat?.format === 'salary_cap') {
    const { getDFSStandings } = await import('./dfsService.js')
    const dfs = await getDFSStandings(leagueId)
    const rows = Array.isArray(dfs) ? dfs : (dfs?.standings || [])
    return rows.map((r) => ({
      user: r.user,
      user_id: r.user?.id,
      fantasy_team_name: null,
      fantasy_clinched_at: null,
      fantasy_eliminated_at: null,
      final_rank: null,
      // weeklyWins is "weeks won", the salary cap analogue of a W. There are
      // no losses or ties to report, and PA is meaningless without an
      // opponent, so those stay zero rather than being invented.
      wins: r.weeklyWins || 0,
      losses: 0,
      ties: 0,
      pf: r.totalPoints || 0,
      pa: 0,
      streak: null,
      games_played: (r.weeks || []).length,
      rank: r.rank,
    }))
  }

  // Pull league members for the base list (so 0-game teams still show up).
  // final_rank is set by finalizeFantasyChampion and drives the sort order
  // on completed leagues; null for active/open leagues.
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id, fantasy_team_name, fantasy_clinched_at, fantasy_eliminated_at, final_rank, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', leagueId)

  if (!members?.length) return []

  // Detect completed state so we can override the wins-DESC sort with
  // playoff-aware final placement (see the sort branch below).
  const { data: leagueRow } = await supabase
    .from('leagues')
    .select('status')
    .eq('id', leagueId)
    .maybeSingle()
  const isCompleted = leagueRow?.status === 'completed'

  // For salary_cap leagues, sort respects champion_metric. Traditional
  // fantasy uses the H2H record (wins DESC, PF tiebreak) regardless.
  const { data: settingsRow } = await supabase
    .from('fantasy_settings')
    .select('format, champion_metric')
    .eq('league_id', leagueId)
    .maybeSingle()
  const isSalaryCap = settingsRow?.format === 'salary_cap'
  const championMetric = settingsRow?.champion_metric || 'total_points'

  // REGULAR SEASON ONLY — standings freeze when the playoffs start.
  //
  // `round is null` is the regular-season marker; every bracket and
  // consolation game carries a round. Without this filter playoff results
  // kept accruing into W-L-T, PF and PA, which is not how any other platform
  // behaves and produced a table that actively misled:
  //
  //   - A team knocked OUT of the playoffs climbed past a team still alive
  //     by winning a consolation game. In the John Madden Invitational the
  //     3 seed (10-4) sat 5th, below a 9-5 team that lost in round one.
  //   - The 1 seed's record got WORSE for reaching the semifinal and losing
  //     it (12-2 displayed as 12-3).
  //   - Byes make it structurally unfair: in a 6-team bracket the 1 and 2
  //     seeds skip round one, so teams end on different games played.
  //
  // PF freezes with the record deliberately. It is the sort tiebreaker, so
  // freezing W-L alone would leave a "frozen" table that still quietly
  // reordered itself underneath.
  //
  // The playoffs are not lost — the bracket is their record, and it keeps
  // the structure that makes them mean anything. /playoff-bracket has always
  // filtered this way; the two queries simply disagreed.
  //
  // Seeding is unaffected either way: generatePlayoffBracket reads
  // `.lt('week', startWeek)` rather than this.
  const matchups = await fetchAll(
    supabase
      .from('fantasy_matchups')
      .select('week, home_user_id, away_user_id, home_points, away_points, status')
      .eq('league_id', leagueId)
      .is('round', null)
      .order('week', { ascending: true })
  )

  // Initialize per-user buckets
  const tally = {}
  for (const m of members) {
    tally[m.user_id] = {
      user_id: m.user_id,
      user: m.users,
      fantasy_team_name: m.fantasy_team_name || null,
      fantasy_clinched_at: m.fantasy_clinched_at || null,
      fantasy_eliminated_at: m.fantasy_eliminated_at || null,
      final_rank: m.final_rank || null,
      wins: 0,
      losses: 0,
      ties: 0,
      pf: 0,
      pa: 0,
      results: [], // chronological 'W'|'L'|'T' for streak calc
    }
  }

  for (const m of (matchups || [])) {
    const home = tally[m.home_user_id]
    const away = tally[m.away_user_id]
    if (!home || !away) continue
    const hp = Number(m.home_points) || 0
    const ap = Number(m.away_points) || 0
    // PF/PA always accumulate (live during the week)
    home.pf += hp; home.pa += ap
    away.pf += ap; away.pa += hp
    // W/L/T only count once the matchup is completed (post-MNF tick)
    if (m.status !== 'completed') continue
    if (hp > ap) {
      home.wins++; away.losses++
      home.results.push('W'); away.results.push('L')
    } else if (ap > hp) {
      away.wins++; home.losses++
      away.results.push('W'); home.results.push('L')
    } else {
      home.ties++; away.ties++
      home.results.push('T'); away.results.push('T')
    }
  }

  // Compute streak from the tail of results
  function computeStreak(results) {
    if (!results.length) return null
    const last = results[results.length - 1]
    let n = 0
    for (let i = results.length - 1; i >= 0; i--) {
      if (results[i] === last) n++
      else break
    }
    return `${last}${n}`
  }

  const standings = Object.values(tally).map((t) => ({
    user: t.user,
    user_id: t.user_id,
    fantasy_team_name: t.fantasy_team_name,
    fantasy_clinched_at: t.fantasy_clinched_at,
    fantasy_eliminated_at: t.fantasy_eliminated_at,
    final_rank: t.final_rank,
    wins: t.wins,
    losses: t.losses,
    ties: t.ties,
    pf: Number(t.pf.toFixed(1)),
    pa: Number(t.pa.toFixed(1)),
    streak: computeStreak(t.results),
    games_played: t.wins + t.losses + t.ties,
  }))

  // Sort. Default cases:
  //   - Completed traditional fantasy: sort by final_rank ASC (playoff-
  //     aware placement set by finalizeFantasyChampion). Members without
  //     a final_rank (shouldn't happen post-finalize, but fall through
  //     safely) drop to the bottom.
  //   - Salary cap w/ total_points metric: PF DESC, wins tiebreak
  //   - Everything else: wins DESC, PF tiebreak
  if (isCompleted && !isSalaryCap) {
    standings.sort((a, b) => {
      const aR = a.final_rank ?? 999
      const bR = b.final_rank ?? 999
      if (aR !== bR) return aR - bR
      // Same-rank fallback (shouldn't happen): wins DESC
      if (b.wins !== a.wins) return b.wins - a.wins
      return b.pf - a.pf
    })
  } else if (isSalaryCap && championMetric === 'total_points') {
    standings.sort((a, b) => {
      if (b.pf !== a.pf) return b.pf - a.pf
      return b.wins - a.wins
    })
  } else {
    standings.sort((a, b) => {
      if (b.wins !== a.wins) return b.wins - a.wins
      return b.pf - a.pf
    })
  }

  return standings.map((s, i) => ({ ...s, rank: i + 1 }))
}

/**
 * Build the draft-context view of a player. Returns prior-season totals,
 * per-week log, ADP rank, projection, injury info, and recent news.
 *
 * Used by the new DraftPlayerDetailModal during the draft. The existing
 * in-season getPlayerDetail / PlayerDetailModal is intentionally untouched
 * so the in-season experience can never be broken by changes here.
 *
 * If `leagueId` is provided we use that league's scoring rules; otherwise
 * (mock draft) we fall back to the requested scoring_format.
 */
export async function getDraftPlayerDetail(playerId, { leagueId = null, scoringFormat = 'ppr' } = {}) {
  // Player core
  const { data: player } = await supabase
    .from('nfl_players')
    .select('id, full_name, position, team, headshot_url, injury_status, injury_body_part, bye_week, search_rank, projected_pts_ppr, projected_pts_half_ppr, projected_pts_std, age, years_exp, college, height, weight, espn_id')
    .eq('id', playerId)
    .single()

  if (!player) {
    const err = new Error('Player not found')
    err.status = 404
    throw err
  }

  // Overlay admin position overrides, matching every other surface. The
  // detail modal was the last place reading the raw Sleeper position, so
  // Travis Hunter showed "WR/DB" on the roster and in the player list but
  // plain "DB" the moment you tapped him.
  applyNflPositionOverride(player, await cached('nflPositionOverrides', OVERRIDES_TTL_MS, () => loadNflPositionOverrides()))

  // Resolve scoring rules — league overrides take precedence
  let rules = null
  let resolvedScoring = scoringFormat
  if (leagueId) {
    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('scoring_format, scoring_rules')
      .eq('league_id', leagueId)
      .single()
    if (settings) {
      resolvedScoring = settings.scoring_format
      rules = settings.scoring_rules
    }
  }
  if (!rules) {
    rules = buildScoringRulesFromPreset(resolvedScoring)
  }

  // Find the most recent season for which we have stats for this player
  // Exclude season 9999 (reserved for gameday simulator)
  const { data: latestRow } = await supabase
    .from('nfl_player_stats')
    .select('season')
    .eq('player_id', playerId)
    .lt('season', 9999)
    .order('season', { ascending: false })
    .limit(1)
    .maybeSingle()

  let priorSeason = null
  let weeklyStats = []
  let priorTotals = null
  if (latestRow?.season) {
    priorSeason = latestRow.season
    const { data: rows } = await supabase
      .from('nfl_player_stats')
      .select('*')
      .eq('player_id', playerId)
      .eq('season', priorSeason)
      .order('week', { ascending: true })

    weeklyStats = (rows || []).map((w) => ({
      ...w,
      pts: Number(applyScoringRules(w, rules).toFixed(2)),
    }))

    if (weeklyStats.length) {
      const totals = {}
      const numericKeys = [
        'pass_att','pass_cmp','pass_yd','pass_td','pass_int',
        'rush_att','rush_yd','rush_td',
        'rec_tgt','rec','rec_yd','rec_td',
        'fum_lost','two_pt',
        'fgm','fga','fgm_0_39','fgm_40_49','fgm_50_plus',
        'fgmiss_0_39','fgmiss_40_49','fgmiss_50_plus','xpm','xpa',
        'def_td','def_int','def_sack','def_fum_rec','def_safety',
      ]
      for (const k of numericKeys) totals[k] = 0
      let totalPts = 0
      for (const w of weeklyStats) {
        for (const k of numericKeys) totals[k] += Number(w[k]) || 0
        totalPts += w.pts || 0
      }
      priorTotals = {
        season: priorSeason,
        games_played: weeklyStats.length,
        total_pts: Number(totalPts.toFixed(1)),
        avg_pts: Number((totalPts / weeklyStats.length).toFixed(1)),
        ...totals,
      }
    }
  }

  // News (reuse the helper used by the in-season modal)
  let news = []
  try {
    news = await fetchEspnPlayerNews(player.espn_id, player.position)
  } catch {}

  return {
    player,
    scoring: { format: resolvedScoring, rules },
    prior: priorTotals,
    weekly_stats: weeklyStats,
    news,
  }
}

/**
 * Pre-start heads-up: 10 minutes before a draft is scheduled to start, send
 * every league member a notification. Deduped via draft_pre_start_notified_at.
 */
export async function processDraftPreStartNotifications() {
  const now = Date.now()
  const tenMinFromNow = new Date(now + 10 * 60 * 1000).toISOString()
  const fiveMinFromNow = new Date(now + 5 * 60 * 1000).toISOString()

  // Drafts pending, scheduled in the next ~10 min, not yet notified
  const { data: pending } = await supabase
    .from('fantasy_settings')
    .select('league_id, draft_date')
    .eq('draft_status', 'pending')
    .not('draft_date', 'is', null)
    .is('draft_pre_start_notified_at', null)
    .gte('draft_date', fiveMinFromNow)
    .lte('draft_date', tenMinFromNow)

  if (!pending?.length) return 0

  let notified = 0
  for (const row of pending) {
    try {
      const { createNotification } = await import('./notificationService.js')
      const { data: members } = await supabase
        .from('league_members')
        .select('user_id')
        .eq('league_id', row.league_id)
      for (const m of members || []) {
        await createNotification(m.user_id, 'fantasy_draft_starting_soon',
          'Your fantasy draft starts in 10 minutes — get ready!',
          { leagueId: row.league_id })
      }
      await supabase
        .from('fantasy_settings')
        .update({ draft_pre_start_notified_at: new Date().toISOString() })
        .eq('league_id', row.league_id)
      notified++
    } catch (err) {
      logger.error({ err, leagueId: row.league_id }, 'Pre-start draft notification failed')
    }
  }
  return notified
}

/**
 * Auto-randomize draft order 60 minutes before draft if commish hasn't.
 * This lets the draft board preview appear for all members in the final hour.
 */
export async function autoInitializeDraftOrder() {
  const sixtyMinFromNow = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const nowIso = new Date().toISOString()

  // Find drafts within 60 minutes that haven't been initialized yet
  const { data: candidates } = await supabase
    .from('fantasy_settings')
    .select('league_id, draft_date, num_teams, initial_num_teams')
    .eq('draft_status', 'pending')
    .not('draft_date', 'is', null)
    .lte('draft_date', sixtyMinFromNow)
    .gt('draft_date', nowIso)

  if (!candidates?.length) return 0

  let initialized = 0
  for (const row of candidates) {
    // Check if picks already exist (order already randomized)
    const { count } = await supabase
      .from('fantasy_draft_picks')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', row.league_id)

    const { count: memberCount } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', row.league_id)

    // The commissioner's intended size. initial_num_teams is the durable
    // one — num_teams gets overwritten by initializeDraft below, so reading
    // it here would compare the target against itself once an order exists.
    const target = row.initial_num_teams || row.num_teams || 0

    if (count > 0) {
      // Already initialized. Rebuild if people joined since — the order is
      // a SNAPSHOT of whoever was in the league when it was built, and
      // nothing else ever refreshes it. Safe because draft_status is
      // 'pending': no picks have been made, so there is nothing to lose.
      // Count DISTINCT managers in the existing order, not slots. Slot
      // arithmetic gives false negatives: an order built for 3 managers
      // divides evenly by 6 members and would look fine.
      const { data: pickUsers } = await supabase
        .from('fantasy_draft_picks')
        .select('user_id')
        .eq('league_id', row.league_id)
      const teamsInOrder = new Set((pickUsers || []).map((p) => p.user_id)).size
      if (!memberCount || teamsInOrder === memberCount) continue

      logger.warn({ leagueId: row.league_id, slots: count, teamsInOrder, memberCount },
        'Draft order was built for a different manager count — rebuilding before the draft')
      await supabase.from('fantasy_draft_picks').delete().eq('league_id', row.league_id)
    }

    // Don't build an order while the league is still filling. This job runs
    // at T-60, so a league created LESS than an hour before its draft got
    // its order built seconds after creation — with only the commissioner
    // in it. initializeDraft writes num_teams = members.length, so the
    // league was permanently recorded as a 1-team league, the board showed
    // one column, and everyone who joined afterwards was locked out of
    // their own draft. Hit live on 2026-09-05 setting up a test league with
    // the draft five minutes out.
    //
    // Waiting is safe: processScheduledDraftStarts initializes at kickoff
    // if this never fires, and it auto-resizes or cancels an underfilled
    // league at that point using the real member count.
    if (target > 0 && (memberCount || 0) < target) {
      logger.info({ leagueId: row.league_id, memberCount, target },
        'Skipping draft order auto-init — league still filling')
      continue
    }

    try {
      await initializeDraft(row.league_id)
      logger.info({ leagueId: row.league_id, memberCount }, 'Auto-initialized draft order at T-60min')
      initialized++
    } catch (err) {
      logger.error({ err, leagueId: row.league_id }, 'Failed to auto-initialize draft order')
    }
  }
  return initialized
}

/**
 * Scheduled draft starter: scan every pending draft whose draft_date has
 * arrived and start it. If the commissioner never randomized the order,
 * we auto-initialize first so the league isn't stuck. Notifies all members.
 *
 * Returns the number of drafts started.
 */
export async function processScheduledDraftStarts() {
  const nowIso = new Date().toISOString()
  const { data: pending } = await supabase
    .from('fantasy_settings')
    .select('league_id, draft_date')
    .eq('draft_status', 'pending')
    .not('draft_date', 'is', null)
    .lte('draft_date', nowIso)

  if (!pending?.length) return 0

  let started = 0
  for (const row of pending) {
    try {
      // Make sure pick slots exist; if not, randomize first
      // Underfill check before starting. Traditional fantasy only — pull
      // the league's settings + member count to decide whether to proceed.
      const { data: settings } = await supabase
        .from('fantasy_settings')
        .select('format, num_teams')
        .eq('league_id', row.league_id)
        .single()
      if (settings?.format === 'traditional') {
        const { count: memberCount } = await supabase
          .from('league_members')
          .select('id', { count: 'exact', head: true })
          .eq('league_id', row.league_id)
        const underfill = computeFantasyUnderfillState(memberCount || 0, settings.num_teams)
        if (underfill.state === 'below_threshold') {
          logger.warn({ leagueId: row.league_id, memberCount }, 'Scheduled draft: below threshold, auto-canceling league')
          try { await cancelFantasyLeague(row.league_id, { reason: 'underfilled' }) }
          catch (err) { logger.error({ err, leagueId: row.league_id }, 'Auto-cancel failed') }
          continue
        }
        if (underfill.state === 'resizable') {
          logger.warn({ leagueId: row.league_id, memberCount, willResizeTo: underfill.targetEven }, 'Scheduled draft: auto-resizing league')
          try { await resizeFantasyLeague(row.league_id, { reason: 'underfilled' }) }
          catch (err) {
            logger.error({ err, leagueId: row.league_id }, 'Auto-resize failed — skipping draft start')
            continue
          }
        }
      }

      const { count } = await supabase
        .from('fantasy_draft_picks')
        .select('id', { count: 'exact', head: true })
        .eq('league_id', row.league_id)

      if (!count) {
        try {
          await initializeDraft(row.league_id)
        } catch (err) {
          logger.error({ err, leagueId: row.league_id }, 'Scheduled draft: failed to auto-initialize order')
          continue
        }
      }

      await startDraft(row.league_id)
      started++
      logger.info({ leagueId: row.league_id }, 'Scheduled draft started')

      // Notify every league member
      try {
        const { createNotification } = await import('./notificationService.js')
        const { data: members } = await supabase
          .from('league_members')
          .select('user_id')
          .eq('league_id', row.league_id)
        for (const m of members || []) {
          await createNotification(m.user_id, 'fantasy_draft_started',
            'Your fantasy draft has started — get on the clock!',
            { leagueId: row.league_id })
        }
      } catch (err) {
        logger.error({ err, leagueId: row.league_id }, 'Failed to send draft started notifications')
      }
    } catch (err) {
      logger.error({ err, leagueId: row.league_id }, 'Scheduled draft start failed')
    }
  }
  return started
}

/**
 * Tick-loop helper: scan every in-progress draft, find the on-the-clock pick,
 * and if its deadline has passed, auto-pick for that user.
 *
 * Deadline = (last completed pick's picked_at OR draft_started_at) + draft_pick_timer.
 * Returns the number of autopicks made.
 */
export async function processDraftAutopicks() {
  const { data: liveDrafts } = await supabase
    .from('fantasy_settings')
    .select('league_id, draft_pick_timer, draft_started_at, draft_resumed_at, draft_date, draft_mode, auto_drafting_users, auto_draft_updated_at')
    .eq('draft_status', 'in_progress')

  if (!liveDrafts?.length) return 0

  let autopicks = 0
  for (const d of liveDrafts) {
    // Skip offline drafts — commissioner enters picks manually, no timer
    if (d.draft_mode === 'offline') continue
    const timerSec = d.draft_pick_timer || 90
    try {
      // Next on-the-clock pick (earliest unfilled)
      const { data: nextPick } = await supabase
        .from('fantasy_draft_picks')
        .select('id, user_id, pick_number')
        .eq('league_id', d.league_id)
        .is('player_id', null)
        .order('pick_number', { ascending: true })
        .limit(1)
        .maybeSingle()

      if (!nextPick) continue

      // Most recent completed pick (for the deadline baseline)
      const { data: lastPick } = await supabase
        .from('fantasy_draft_picks')
        .select('picked_at')
        .eq('league_id', d.league_id)
        .not('player_id', 'is', null)
        .order('pick_number', { ascending: false })
        .limit(1)
        .maybeSingle()

      // Baseline = max(last pick, draft start, draft resume, SCHEDULED time)
      //
      // draft_date is in there so a commissioner who opens the room early
      // doesn't put pick 1 on the clock early. "Start Draft" reads like
      // "enter the draft room" -- every other platform ties the first
      // timer to the scheduled start -- so a commissioner poking around
      // two days out used to burn their first-round manager's 90 seconds
      // without realising it. Now the room opens, queues can be set, and
      // the clock genuinely begins at the scheduled minute.
      //
      // A draft_date in the past contributes nothing to max(), so drafts
      // started on time or late behave exactly as before.
      const candidates = []
      if (lastPick?.picked_at) candidates.push(new Date(lastPick.picked_at).getTime())
      if (d.draft_started_at) candidates.push(new Date(d.draft_started_at).getTime())
      if (d.draft_resumed_at) candidates.push(new Date(d.draft_resumed_at).getTime())
      if (d.draft_date) candidates.push(new Date(d.draft_date).getTime())
      const baselineMs = candidates.length ? Math.max(...candidates) : null
      if (baselineMs == null) continue

      // Flagged auto-drafters normally pick instantly, with no timer wait —
      // that's the point of the flag, so an absent manager doesn't cost
      // everyone 60 seconds a round.
      //
      // But ONLY if they were flagged before this pick came on the clock.
      // The commissioner is prompted after someone misses a pick, and that
      // prompt refers to a pick that has already happened — so answering it
      // used to instantly end whoever's turn was in progress at that moment.
      // Reported live on 2026-09-05: "I thought I had 30 seconds and now I
      // only have 10", followed by a pick they didn't make. They were
      // present and deciding; the flag landed mid-turn and the next sweep
      // took the pick away from them.
      //
      // Comparing against baselineMs — the same instant this pick's clock
      // started — means a flag set mid-turn applies from their NEXT turn.
      // Absent managers are unaffected: their flag predates the turn, so
      // they still pick instantly.
      const flagChangedMs = d.auto_draft_updated_at ? new Date(d.auto_draft_updated_at).getTime() : null
      const flaggedBeforeThisTurn = flagChangedMs == null || flagChangedMs <= baselineMs
      if ((d.auto_drafting_users || []).includes(nextPick.user_id) && flaggedBeforeThisTurn) {
        logger.info({ leagueId: d.league_id, userId: nextPick.user_id, pickNumber: nextPick.pick_number }, 'Auto-drafting user on clock — instant pick')
        await autoDraftPick(d.league_id, nextPick.user_id)
        autopicks++
        continue
      }

      const elapsedSec = (Date.now() - baselineMs) / 1000
      if (elapsedSec < timerSec) continue

      // Time's up — autopick for the on-the-clock user
      logger.info({ leagueId: d.league_id, userId: nextPick.user_id, pickNumber: nextPick.pick_number, elapsedSec }, 'Draft pick timer expired — auto-picking')
      await autoDraftPick(d.league_id, nextPick.user_id)
      autopicks++
    } catch (err) {
      logger.error({ err, leagueId: d.league_id }, 'Draft autopick tick failed for league')
    }
  }
  return autopicks
}

/**
 * Valid traditional fantasy team counts. Anything else is "underfilled" and
 * the commish gets pinged. The auto-action will resize down to the closest
 * valid count >= 6 by dropping the most recent signups.
 */
export const VALID_FANTASY_TEAM_COUNTS = [6, 8, 10, 12, 14, 16, 20]
export const MIN_FANTASY_TEAMS = 6

/**
 * Computes the underfill state for a traditional fantasy league:
 *   - 'ok'              → member count is in VALID_FANTASY_TEAM_COUNTS and matches num_teams
 *   - 'resizable'       → member count >= 6 but doesn't match num_teams or is odd; auto-resizable
 *   - 'below_threshold' → member count < 6; can only be cancelled or wait
 *
 * Returns { state, currentCount, targetEven, willDrop }
 *   targetEven  = the closest valid even count <= currentCount (snapped down)
 *   willDrop    = how many recent members the auto-action would drop
 */
export function computeFantasyUnderfillState(currentCount, numTeams) {
  if (currentCount < MIN_FANTASY_TEAMS) {
    return { state: 'below_threshold', currentCount, targetEven: null, willDrop: 0 }
  }
  // Snap down to the largest valid count that is <= currentCount
  const targetEven = [...VALID_FANTASY_TEAM_COUNTS]
    .filter((n) => n <= currentCount)
    .pop() ?? MIN_FANTASY_TEAMS
  if (currentCount === targetEven && currentCount === numTeams) {
    return { state: 'ok', currentCount, targetEven, willDrop: 0 }
  }
  return {
    state: 'resizable',
    currentCount,
    targetEven,
    willDrop: currentCount - targetEven,
  }
}

/**
 * Underfill notification cron. Runs every tick, finds traditional fantasy
 * leagues with a draft_date in the next 3 days that don't have a valid
 * member count, and sends the commish an alert at three windows:
 *
 *   T-3 days (and any time before that within the 3-day window)
 *   T-1 day  (only if not yet resolved)
 *   T-10 min (last warning)
 *
 * Each window is gated by a timestamp on fantasy_settings so the commish
 * doesn't get spammed. If the league is resolved (member count valid),
 * we leave the timestamps alone in case it goes underfilled again.
 */
export async function processFantasyUnderfillNotifications() {
  const now = Date.now()
  const threeDaysOut = new Date(now + 3 * 86400000).toISOString()

  const { data: candidates } = await supabase
    .from('fantasy_settings')
    .select('league_id, draft_date, num_teams, initial_num_teams, format, underfill_notified_3d_at, underfill_notified_1d_at, underfill_notified_10m_at, leagues!inner(name, visibility, commissioner_id, status)')
    .eq('format', 'traditional')
    .eq('draft_status', 'pending')
    .not('draft_date', 'is', null)
    .lte('draft_date', threeDaysOut)
  if (!candidates?.length) return 0

  let sent = 0
  for (const row of candidates) {
    try {
      const draftAt = new Date(row.draft_date).getTime()
      const msUntil = draftAt - now
      // Skip leagues whose draft already passed (handled by scheduled-start)
      if (msUntil < -60 * 1000) continue
      // Skip cancelled / completed leagues
      if (row.leagues?.status && !['open', 'active'].includes(row.leagues.status)) continue

      const { count: memberCount } = await supabase
        .from('league_members')
        .select('id', { count: 'exact', head: true })
        .eq('league_id', row.league_id)
      const state = computeFantasyUnderfillState(memberCount || 0, row.num_teams)
      if (state.state === 'ok') continue

      const commishId = row.leagues?.commissioner_id
      const leagueName = row.leagues?.name || 'your league'
      if (!commishId) continue

      // Decide which window we're in and whether we've already sent it
      let window = null
      let columnToStamp = null
      const ONE_DAY = 86400000
      const TEN_MIN = 10 * 60 * 1000
      if (msUntil > ONE_DAY && !row.underfill_notified_3d_at) {
        window = '3d'; columnToStamp = 'underfill_notified_3d_at'
      } else if (msUntil > TEN_MIN && msUntil <= ONE_DAY && !row.underfill_notified_1d_at) {
        window = '1d'; columnToStamp = 'underfill_notified_1d_at'
      } else if (msUntil <= TEN_MIN && !row.underfill_notified_10m_at) {
        window = '10m'; columnToStamp = 'underfill_notified_10m_at'
      }
      if (!window) continue

      const { createNotification } = await import('./notificationService.js')
      const headline =
        window === '10m' ? `URGENT: ${leagueName} draft starts in ~10 min and isn't full`
        : window === '1d' ? `${leagueName} draft is tomorrow and the league isn't full`
        : `${leagueName} is underfilled — your draft is in 3 days`

      // Use the immutable initial_num_teams for the "of X" copy so the
      // commish sees their ORIGINAL target — not a stale num_teams that
      // may have been resized down after a previous notification.
      // Legit commish edits to num_teams (via settings modal or the
      // resize-down action) also update initial_num_teams, so this
      // stays in sync with the commish's current intent while being
      // immune to internal side-effect writes to num_teams.
      const targetForCopy = row.initial_num_teams || row.num_teams
      const body = state.state === 'below_threshold'
        ? `Only ${memberCount} of ${targetForCopy} have joined. IKB doesn't run traditional fantasy leagues with fewer than 6 members. Postpone the draft to give people more time to join, and make sure the league is set to open so anyone on IKB can join. Once you hit 6+ members you'll also be able to resize the league down. Let's prevent having to cancel.`
        : `Only ${memberCount} of ${targetForCopy} have joined. You can resize the league down to ${state.targetEven} (drops the ${state.willDrop} most recent signup${state.willDrop === 1 ? '' : 's'}), postpone the draft, or cancel.`

      await createNotification(commishId, 'fantasy_league_underfilled', `${headline}. ${body}`, {
        leagueId: row.league_id,
        currentCount: memberCount,
        targetCount: row.num_teams,
        state: state.state,
        willResizeTo: state.targetEven,
      })

      await supabase
        .from('fantasy_settings')
        .update({ [columnToStamp]: new Date().toISOString() })
        .eq('league_id', row.league_id)

      sent++
    } catch (err) {
      logger.error({ err, leagueId: row.league_id }, 'Underfill notification failed')
    }
  }
  return sent
}

/**
 * Auto-cancel traditional fantasy leagues that have no draft date AND are
 * underfilled (< 6 members) once the NFL season has started (any Week 1
 * game is live or final).
 *
 * Safety: only cancels leagues where ALL of these are true:
 *   1. format = 'traditional'
 *   2. draft_status = 'pending' (never drafted)
 *   3. draft_date IS NULL
 *   4. member count < 6
 *   5. At least one NFL Week 1 game is live or final
 */
export async function autoCancelDatelessUnderfilled() {
  // Check if NFL season has started — any Week 1 game live or final
  const { data: sportRow } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()
  if (!sportRow) return 0

  // Look for a Week 1 game that has started. We check the games table
  // for NFL games with status live/final in the current season's early window.
  // Since we don't store "week" on the games table, check if ANY NFL game is
  // live or final in the last 7 days (covers the first week of games).
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const { count: startedGames } = await supabase
    .from('games')
    .select('id', { count: 'exact', head: true })
    .eq('sport_id', sportRow.id)
    .in('status', ['live', 'final'])
    .gte('starts_at', sevenDaysAgo)
  if (!startedGames) return 0

  // Find all traditional fantasy leagues with no draft date, still pending
  const { data: candidates } = await supabase
    .from('fantasy_settings')
    .select('league_id, num_teams, leagues!inner(status)')
    .eq('format', 'traditional')
    .eq('draft_status', 'pending')
    .is('draft_date', null)
  if (!candidates?.length) return 0

  let canceled = 0
  for (const row of candidates) {
    if (row.leagues?.status && !['open', 'active'].includes(row.leagues.status)) continue

    const { count: memberCount } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', row.league_id)

    if ((memberCount || 0) >= MIN_FANTASY_TEAMS) continue

    // All 5 conditions met — safe to cancel
    logger.info({ leagueId: row.league_id, memberCount }, 'Auto-canceling dateless underfilled league — NFL season has started')
    try {
      await cancelFantasyLeague(row.league_id, { reason: 'underfilled_season_started' })
      canceled++
    } catch (err) {
      logger.error({ err, leagueId: row.league_id }, 'Failed to auto-cancel dateless underfilled league')
    }
  }
  return canceled
}

/**
 * Drop the most recent signups from a fantasy league until the member count
 * matches the closest valid even number (>= 6). Updates fantasy_settings.
 * num_teams to match. Sends `fantasy_league_member_dropped` notifications to
 * removed users and `fantasy_league_resized` notifications to survivors.
 *
 * No-ops if the league is already valid. Returns { dropped, newSize, dropped_user_ids }.
 */
export async function resizeFantasyLeague(leagueId, options = {}) {
  const { reason = 'underfilled' } = options
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('league_id, num_teams, format, draft_status')
    .eq('league_id', leagueId)
    .single()
  if (!settings || settings.format !== 'traditional') {
    const err = new Error('Only traditional fantasy leagues can be resized')
    err.status = 400
    throw err
  }
  // Resize can only run before rosters exist. Post-draft, dropping a member
  // would orphan their fantasy_rosters rows (no code path here cleans them
  // up + returns their players to the pool). If mid-season member removal
  // is ever needed, build a separate flow that also handles roster cleanup.
  if (settings.draft_status === 'completed') {
    const err = new Error('Cannot resize a league after the draft has completed')
    err.status = 400
    throw err
  }

  // league_members has no created_at column — only joined_at. Selecting and
  // ordering by it made PostgREST reject the whole query, and because the
  // error was swallowed `members` came back null. list.length was therefore
  // always 0, so every resize attempt failed the < 6 check below with
  // "fewer than 6 members" no matter how many members the league had.
  // Throw on error rather than silently treating a failed read as an empty
  // league, which is what let this masquerade as a business-rule rejection.
  const { data: members, error: membersErr } = await supabase
    .from('league_members')
    .select('user_id, role, joined_at')
    .eq('league_id', leagueId)
    .order('joined_at', { ascending: true, nullsFirst: true })
  if (membersErr) throw membersErr
  const list = members || []
  const state = computeFantasyUnderfillState(list.length, settings.num_teams)
  if (state.state === 'ok') return { dropped: 0, newSize: list.length, dropped_user_ids: [] }
  if (state.state === 'below_threshold') {
    const err = new Error('Cannot resize a league with fewer than 6 members — cancel instead')
    err.status = 400
    throw err
  }

  // Drop the LAST N members (most recent signups). Never drop the
  // commissioner — protect them at index 0.
  const willDrop = state.willDrop
  const sortedByRecency = [...list].reverse() // most recent first
  const dropTargets = []
  for (const m of sortedByRecency) {
    if (dropTargets.length >= willDrop) break
    if (m.role === 'commissioner') continue
    dropTargets.push(m.user_id)
  }
  // NOTE: no early return when dropTargets is empty. willDrop is 0 whenever
  // the member count is ALREADY a valid size (6 members in a league set to
  // 10 teams) — nobody needs removing, but num_teams still has to come down
  // to 6 or the league stays permanently underfilled. Returning here meant
  // "Resize to 6 teams" reported success and changed nothing.

  // Get league name for notification text
  const { data: league } = await supabase
    .from('leagues')
    .select('name')
    .eq('id', leagueId)
    .single()
  const leagueName = league?.name || 'your league'

  // Remove the dropped members. Guarded — an empty .in() list would match
  // nothing, but skipping the round trip is clearer about the intent.
  if (dropTargets.length) {
    await supabase
      .from('league_members')
      .delete()
      .in('user_id', dropTargets)
      .eq('league_id', leagueId)
  }

  // Update num_teams + max_members to the new size. Explicit commish
  // action → also update initial_num_teams so subsequent notifications
  // reflect the new intent instead of the pre-resize ambition.
  const newSize = state.targetEven
  await supabase
    .from('fantasy_settings')
    .update({ num_teams: newSize, initial_num_teams: newSize })
    .eq('league_id', leagueId)
  await supabase
    .from('leagues')
    .update({ max_members: newSize })
    .eq('id', leagueId)

  // Notify dropped users — deep link to /leagues so they can join another
  const { createNotification } = await import('./notificationService.js')
  for (const uid of dropTargets) {
    try {
      await createNotification(
        uid,
        'fantasy_league_member_dropped',
        `${leagueName} didn't get enough sign-ups and had to shrink. Because you were the most recent to join, you were removed. Try joining another open fantasy league!`,
        { leagueId, leagueName, reason },
      )
    } catch (err) { logger.error({ err, uid }, 'dropped notification failed') }
  }

  // Notify surviving members of the resize
  const survivors = list.filter((m) => !dropTargets.includes(m.user_id))
  for (const m of survivors) {
    try {
      await createNotification(
        m.user_id,
        'fantasy_league_resized',
        `${leagueName} was resized to ${newSize} teams.`,
        { leagueId, newSize },
      )
    } catch (err) { logger.error({ err, uid: m.user_id }, 'resize notification failed') }
  }

  logger.info({ leagueId, dropped: dropTargets.length, newSize }, 'Fantasy league resized')
  return { dropped: dropTargets.length, newSize, dropped_user_ids: dropTargets }
}

/**
 * Cancel a fantasy league. Notifies every member with the cancel reason
 * and a nudge to join a salary cap league instead. Then deletes the league
 * (cascade removes settings, rosters, draft picks, etc.).
 *
 * No commissioner check — caller is responsible for authorization.
 */
export async function cancelFantasyLeague(leagueId, options = {}) {
  const { reason = 'underfilled' } = options
  const { data: league } = await supabase
    .from('leagues')
    .select('id, name, format')
    .eq('id', leagueId)
    .single()
  if (!league) return { canceled: false }

  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)
  const memberIds = (members || []).map((m) => m.user_id)

  const { createNotification } = await import('./notificationService.js')
  const message = reason === 'underfilled'
    ? `${league.name} was canceled because fewer than 6 people joined. IKB doesn't run traditional fantasy leagues that small. Try a Weekly Salary Cap fantasy league instead — fresh lineup every week, no roster commitment.`
    : `${league.name} was canceled by the commissioner.`
  for (const uid of memberIds) {
    try {
      await createNotification(uid, 'fantasy_league_canceled', message, { leagueName: league.name, reason })
    } catch (err) { logger.error({ err, uid }, 'cancel notification failed') }
  }

  // Delete the league (cascades to fantasy_settings, rosters, picks, etc.)
  await supabase.from('leagues').delete().eq('id', leagueId)
  logger.info({ leagueId, reason, members: memberIds.length }, 'Fantasy league canceled')
  return { canceled: true, notified: memberIds.length }
}

/**
 * Two self-rescheduling loops on different cadences.
 *
 * These used to share one 10-second timer, which meant an expired clock sat
 * at 0:00 for up to a full 10 seconds before the auto-pick landed. Measured
 * live on 2026-09-05: exactly 10 seconds of staring at zeros. On a 60-second
 * pick timer that's a sixth of someone's turn, and it reads as the app being
 * frozen — which, a day after an outage, is the last impression you want.
 *
 * Lowering the shared interval wasn't the answer: five housekeeping jobs
 * rode the same timer and would have run 5x more often for no benefit. So
 * the clock-critical check gets its own fast loop and everything else stays
 * slow.
 *
 * AUTOPICK is deliberately cheap when idle — processDraftAutopicks opens
 * with a single indexed query for drafts in_progress and returns
 * immediately when there are none, which is almost always.
 */
let _draftTickTimer = null
let _autopickTimer = null
const DRAFT_TICK_MS = 10 * 1000        // housekeeping: notifications, scheduled starts, auto-init
const AUTOPICK_TICK_MS = 2 * 1000      // clock precision: worst-case delay at zero
export function startDraftAutopickLoop() {
  // Fast loop — the only thing a drafter can feel.
  async function autopickTick() {
    try {
      await processDraftAutopicks()
    } catch (err) {
      logger.error({ err }, 'Draft autopick loop tick error')
    }
    _autopickTimer = setTimeout(autopickTick, AUTOPICK_TICK_MS)
  }
  _autopickTimer = setTimeout(autopickTick, 5000)

  async function tick() {
    try {
      await processDraftPreStartNotifications()
    } catch (err) {
      logger.error({ err }, 'Draft pre-start notification tick error')
    }
    try {
      await processFantasyUnderfillNotifications()
    } catch (err) {
      logger.error({ err }, 'Fantasy underfill notification tick error')
    }
    try {
      await autoCancelDatelessUnderfilled()
    } catch (err) {
      logger.error({ err }, 'Dateless underfill auto-cancel tick error')
    }
    try {
      await autoInitializeDraftOrder()
    } catch (err) {
      logger.error({ err }, 'Auto-initialize draft order tick error')
    }
    try {
      await processScheduledDraftStarts()
    } catch (err) {
      logger.error({ err }, 'Scheduled draft start tick error')
    }
    // processDraftAutopicks deliberately NOT here — it runs on its own
    // 2-second loop above. Leaving it on both would double every autopick
    // attempt and race two callers for the same pick.
    _draftTickTimer = setTimeout(tick, DRAFT_TICK_MS)
  }
  _draftTickTimer = setTimeout(tick, 5000)
}

export function stopDraftAutopickLoop() {
  if (_draftTickTimer) {
    clearTimeout(_draftTickTimer)
    _draftTickTimer = null
  }
  if (_autopickTimer) {
    clearTimeout(_autopickTimer)
    _autopickTimer = null
  }
}

/**
 * Get draft board (all picks with player data).
 */
export async function getDraftBoard(leagueId) {
  const [settingsRes, picksRes] = await Promise.all([
    supabase.from('fantasy_settings').select('*').eq('league_id', leagueId).single(),
    supabase.from('fantasy_draft_picks')
      .select('*, nfl_players(id, full_name, position, team, headshot_url), users(id, username, display_name, avatar_url, avatar_emoji)')
      .eq('league_id', leagueId)
      .order('pick_number', { ascending: true }),
  ])

  if (settingsRes.error) throw settingsRes.error

  const settings = settingsRes.data
  const picks = picksRes.data || []

  // Overlay admin position overrides, same as getRoster and
  // searchAvailablePlayers already do. Without this the draft log and the
  // board grid showed the RAW Sleeper position while the player list showed
  // the override — Travis Hunter read "WR/DB" when you drafted him and
  // plain "DB" in the log a second later. Same player, same screen, two
  // answers.
  //
  // These rows are fetched fresh per request (not cached), so mutating them
  // is safe — unlike the shared player pool, which has to be copied first.
  if (picks.length) {
    const overrideMap = await cached('nflPositionOverrides', OVERRIDES_TTL_MS, () => loadNflPositionOverrides())
    for (const p of picks) {
      if (p.nfl_players) applyNflPositionOverride(p.nfl_players, overrideMap)
    }
  }

  // Report the last completed pick's picked_at AS the effective clock
  // baseline, so the on-screen timer matches what the server will actually
  // do.
  //
  // Every client computes the pick clock as
  //   remaining = timer - (now - lastPick.picked_at)
  // but processDraftAutopicks deadlines from
  //   max(last pick, draft_started_at, draft_resumed_at, draft_date).
  // After a pause the whole pause counted as elapsed, so the next drafter's
  // clock read 0:00 while the server was giving them a full timer from
  // draft_resumed_at -- reported live on 2026-09-04 as "when I resumed, the
  // next guy only had 10 seconds to pick". He had the full clock.
  //
  // Fixed in the client too, but the native iOS/Android builds bundle their
  // own copy of the client and can't be updated before the drafts happening
  // this week. Doing it here reaches every client immediately. picked_at is
  // read in exactly two places app-wide (the draft room timer and the live
  // banner timer) and is never displayed as a timestamp, so overriding it in
  // this response changes nothing else. The stored row is untouched.
  if (settings?.draft_status === 'in_progress') {
    const ts = (v) => (v ? new Date(v).getTime() : 0)
    // Clamped to now: a draft_date still in the future (commissioner opened
    // the room early) would otherwise report a baseline ahead of the clock
    // and old clients, which don't cap at the timer, would show more time
    // than the pick is worth.
    const baseline = Math.min(
      Date.now(),
      Math.max(ts(settings.draft_started_at), ts(settings.draft_resumed_at), ts(settings.draft_date)),
    )
    let lastIdx = -1
    for (let i = picks.length - 1; i >= 0; i--) {
      if (picks[i].player_id) { lastIdx = i; break }
    }
    if (lastIdx >= 0 && baseline > ts(picks[lastIdx].picked_at)) {
      picks[lastIdx] = { ...picks[lastIdx], picked_at: new Date(baseline).toISOString() }
    }
  }

  return { settings, picks }
}

/**
 * Get user's fantasy roster.
 */
// Only ever called for traditional fantasy — its sole consumer is RosterList,
// which now renders only in non-salary-cap standings. Salary cap rosters live
// in dfs_rosters and are presented on the Live tab.
export async function getRoster(leagueId, userId) {
  const { data, error } = await supabase
    .from('fantasy_rosters')
    .select('*, nfl_players(id, full_name, position, team, headshot_url, injury_status, bye_week)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)

  if (error) throw error
  const rows = data || []
  if (!rows.length) return rows

  // Overlay admin position overrides (e.g. Micah Parsons → "LB/DL")
  // so hybrid IDPs get dual-slot eligibility in the client. Silently
  // no-op for players without an override.
  const overrideMap = await loadNflPositionOverrides()
  for (const r of rows) applyNflPositionOverride(r, overrideMap)

  // Enrich with live current-week fantasy points so the My Team view can
  // show running totals during games. We compute using the league's own
  // scoring rules (or preset) so the points match what the user will see
  // on the live matchup page.
  try {
    const { getCurrentNflWeek } = await import('./tdPassService.js')
    const { season, week } = await getCurrentNflWeek()
    const { data: settings } = await supabase
      .from('fantasy_settings')
      .select('scoring_format, scoring_rules')
      .eq('league_id', leagueId)
      .single()
    const rules = settings?.scoring_rules || buildScoringRulesFromPreset(settings?.scoring_format)
    const playerIds = rows.map((r) => r.player_id).filter(Boolean)
    if (playerIds.length) {
      const { data: stats } = await supabase
        .from('nfl_player_stats')
        .select(`player_id, ${SCORING_STAT_COLUMNS}`)
        .eq('week', week)
        .eq('season', season)
        .in('player_id', playerIds)
      const ptsByPlayer = {}
      const statsByPlayer = {}
      for (const st of stats || []) {
        ptsByPlayer[st.player_id] = Math.round(applyScoringRules(st, rules) * 100) / 100
        // fgm is a derived field that the client stat-line formatter expects
        statsByPlayer[st.player_id] = {
          ...st,
          fgm: (st.fgm_0_39 || 0) + (st.fgm_40_49 || 0) + (st.fgm_50_plus || 0),
          // Same derivation as fgm: the ranges are stored separately because
          // they score differently, but the stat line wants one number. Without
          // this the MISS column renders nothing while the points already
          // reflect the penalty.
          fgmiss: (st.fgmiss_0_39 || 0) + (st.fgmiss_40_49 || 0) + (st.fgmiss_50_plus || 0),
          ret_yds: (Number(st.kr_yd) || 0) + (Number(st.pr_yd) || 0),
        }
      }
      for (const r of rows) {
        r.live_points = ptsByPlayer[r.player_id] ?? 0
        r.week_stats = statsByPlayer[r.player_id] || null
        r.live_week = week
      }

      // Weekly Sleeper projection for this (season, week) — drives the
      // Set Lineup sit/start view. Zero for bye-week players. IDP
      // defenders get points computed via applyScoringRules over raw
      // idp_* stat projections so they don't show as 0 in IDP leagues.
      const projCol = settings?.scoring_format === 'ppr' ? 'pts_ppr'
        : settings?.scoring_format === 'standard' ? 'pts_std'
        : 'pts_half_ppr'
      const { data: projRows } = await supabase
        .from('nfl_player_projections')
        .select(`player_id, ${projCol}, idp_sack, idp_int, idp_tkl_solo, idp_tkl_ast, idp_tkl_loss, idp_pass_def, idp_qb_hit, idp_ff, idp_fum_rec, idp_int_ret_yd, pr, pr_yd, pr_td`)
        .eq('season', season)
        .eq('week', week)
        .in('player_id', playerIds)
      const projRowByPlayer = {}
      for (const p of projRows || []) projRowByPlayer[p.player_id] = p
      for (const r of rows) {
        const onBye = r.nfl_players?.bye_week === week
        // A player who cannot take the field has no projection, same as a bye.
        // Sleeper keeps publishing one for players on IR — Jayden Higgins was
        // out for the season and still projected 10.1.
        const cannotPlay = isUnavailable(r.nfl_players?.injury_status)
        const computed = computeIdpAwareProjection(projRowByPlayer[r.player_id], r.nfl_players?.position, projCol, rules)
        r.weekly_projection = (onBye || cannotPlay) ? 0 : (computed != null ? Math.round(computed * 10) / 10 : null)
      }
    }
  } catch (err) {
    logger.warn({ err, leagueId, userId }, 'Failed to enrich roster with live points')
  }

  // NOTE: the cumulative season-stats enrichment that used to sit here is
  // gone. It fetched EVERY week of nfl_player_stats for every rostered
  // player and aggregated it on each roster load, to populate season_stats
  // and season_points -- and nothing read either one. My Team's stat column
  // shows the week being viewed, not a season total, and the player detail
  // modal sums its own totals across played weeks. Removing it drops a
  // full-season query from every My Team load.

  // Current-week opponent for each player. Drives the "vs MIA" / "@ MIA"
  // marker on the My Team row so users can see who their starters face
  // before kickoff. Null opponent (when the map IS populated) = bye week
  // for that team. We deliberately leave the field undefined when the map
  // is empty (offseason / no schedule loaded) so the client can tell
  // "data not available" apart from "actually on bye" and not flag
  // every player as BYE during the offseason.
  try {
    const { getCurrentNflWeek } = await import('./tdPassService.js')
    const { season: curSeason, week: curWeek } = await getCurrentNflWeek()
    const oppMap = await getCurrentWeekMatchupMap(curSeason, curWeek)
    if (oppMap.size > 0) {
      for (const r of rows) {
        const team = r.nfl_players?.team
        const matchup = team ? oppMap.get(team) : null
        r.current_week_opponent = matchup?.opponent || null
        r.current_week_is_home = matchup?.is_home ?? null
        r.current_week_starts_at = matchup?.starts_at || null
        r.current_week_game_status = matchup?.game_status || null
      }
    }
  } catch (err) {
    logger.warn({ err, leagueId, userId }, 'Failed to enrich roster with current-week opponent')
  }

  // Per-player kickoff lock, so Edit Roster can render locked players as
  // untappable instead of letting a manager move someone whose game has
  // already been played. setFantasyLineup REFUSES those moves server-side
  // (see skipped_locked), but until now the roster payload carried no lock
  // signal at all — so the UI happily staged a move that could never save.
  //
  // Same signal and same field name the single-stat contests already use
  // (routes/ints.js, routes/leagues.js), so the client treatment matches.
  //
  // Purely additive: this adds a field to rows that already exist rather
  // than adding rows to a list, so shipped app bundles that don't know the
  // field simply ignore it. (The `?locked=1` opt-in was needed in the other
  // direction — there, new ROWS would have rendered as selectable.)
  try {
    const lockedTeams = await getLockedTeamsForLeague(leagueId)
    for (const r of rows) {
      r.is_locked = lockedTeams.has(r.nfl_players?.team)
    }
  } catch (err) {
    // Leave the field undefined rather than defaulting to false — a false
    // here would tell the client "safe to move" about a player we failed to
    // check, which is the exact failure this is meant to prevent.
    logger.warn({ err, leagueId, userId }, 'Failed to enrich roster with lock state')
  }

  return rows
}

/**
 * Build a Map<team_abbr, { opponent, is_home }> for one NFL week from the
 * Sleeper-sourced nfl_schedule. Teams on bye that week are absent from
 * the map (the caller can render BYE for them). Used by both getRoster
 * and searchAvailablePlayers so the My Team row, the Available Players
 * row, and the matchup view all surface the same opponent info pre-
 * kickoff — without needing the live-scoreboard call.
 */
// Exported so the weekly-nav endpoint builds its opponents map from the SAME
// source. It used to assemble its own from nfl_schedule, which carries no
// kickoff time — so viewing another week would have shown that week's opponent
// beside the CURRENT week's kickoff.
export async function getCurrentWeekMatchupMap(season, week) {
  if (!season || !week) return new Map()
  const { data: rows } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date')
    .eq('season', season)
    .eq('week', week)
  const map = new Map()
  for (const row of rows || []) {
    if (row.home_team) map.set(row.home_team, { opponent: row.away_team, is_home: true })
    if (row.away_team) map.set(row.away_team, { opponent: row.home_team, is_home: false })
  }
  if (map.size === 0) return map

  // Kickoff times, so a roster row can say "Sun 1PM @ IND" rather than just
  // "@ IND". nfl_schedule carries only game_date (an ET CALENDAR date, no
  // time), so the instant has to come from games.starts_at.
  //
  // The date window is widened a day on each side deliberately: game_date is
  // ET while starts_at is UTC, so a Sunday-night kickoff (8:20 PM ET) lands on
  // the FOLLOWING UTC date. Querying the bare date range drops every SNF and
  // MNF game — the same trap that once broke the kickoff-lock query.
  try {
    const dates = (rows || []).map((r) => r.game_date).filter(Boolean).sort()
    if (!dates.length) return map
    const shift = (d, days) => {
      const t = new Date(`${d}T00:00:00Z`)
      t.setUTCDate(t.getUTCDate() + days)
      return t.toISOString().slice(0, 10)
    }
    const { data: nflSport } = await supabase
      .from('sports').select('id').eq('key', 'americanfootball_nfl').single()
    if (!nflSport?.id) return map

    const { data: games } = await supabase
      .from('games')
      .select('home_team, away_team, starts_at, status')
      .eq('sport_id', nflSport.id)
      .gte('starts_at', `${shift(dates[0], -1)}T00:00:00Z`)
      .lte('starts_at', `${shift(dates[dates.length - 1], 1)}T23:59:59Z`)

    for (const g of games || []) {
      // games stores full team names; the map is keyed by Sleeper abbreviation.
      for (const abbr of [NFL_FULL_TO_ABBR[g.home_team], NFL_FULL_TO_ABBR[g.away_team]]) {
        const entry = abbr ? map.get(abbr) : null
        if (entry) {
          entry.starts_at = g.starts_at
          entry.game_status = g.status
        }
      }
    }
  } catch (err) {
    // A missing kickoff costs the time on the row, nothing more — the
    // opponent is already resolved and must not be lost to this.
    logger.warn({ err: err.message, season, week }, 'Failed to attach kickoff times to matchup map')
  }
  return map
}

/**
 * Search available players (not on any roster in this league).
 */
// Stat columns we expose for sorting in the available-players browse
const STAT_COLUMNS = [
  'pts', 'pass_yd', 'pass_td', 'pass_int', 'rush_att', 'rush_yd', 'rush_td',
  'rec_tgt', 'rec', 'rec_yd', 'rec_td', 'fum_lost', 'fgm', 'xpm',
  // IDP stat columns for sort support in IDP leagues
  'idp_tkl_solo', 'idp_tkl_ast', 'idp_tkl_loss', 'idp_sack', 'idp_int',
  'idp_pass_def', 'idp_ff', 'idp_fum_rec',
  // Snap share. A DERIVED percentage rather than a counting stat, which is
  // fine to sort on and would be meaningless to total — percentages do not
  // add. Nothing sums these columns today; if a totals row is ever added,
  // this one has to be excluded from it.
  'snap_pct',
]

// Roll granular NFL position codes up into fantasy-slot families so
// UI filters, stat displays, and roster-slot matching can work on a
// single canonical value. DE / DT / NT collapse to DL; ILB / OLB /
// MLB collapse to LB; CB collapses to DB; FS / SS collapse to S.
// Non-defender positions pass through unchanged.
//
// Dual-eligibility: an admin override of "LB/DL" (or "DE/LB", etc.)
// splits on "/", maps each part, and joins the unique family results
// back with "/". Enables hybrid edge / off-ball players (Micah Parsons
// types) to slot at either family. Order preserved for stable display.
function normalizeSinglePosition(pos) {
  if (pos === 'DE' || pos === 'DT' || pos === 'NT') return 'DL'
  if (pos === 'ILB' || pos === 'OLB' || pos === 'MLB') return 'LB'
  if (pos === 'CB') return 'DB'
  if (pos === 'FS' || pos === 'SS') return 'S'
  return pos
}
function normalizePosition(pos) {
  if (!pos || !pos.includes('/')) return normalizeSinglePosition(pos)
  const parts = pos.split('/').map((p) => normalizeSinglePosition(p.trim())).filter(Boolean)
  const seen = new Set()
  const dedup = []
  for (const p of parts) { if (!seen.has(p)) { seen.add(p); dedup.push(p) } }
  return dedup.join('/')
}

const IDP_FAMILIES = new Set(['DL', 'LB', 'DB', 'S'])

// Split-aware position eligibility for a slot. Handles dual-position
// admin overrides like "LB/DL" (either family is eligible). Mirrors the
// client's isPositionEligibleForSlot in FantasyMyTeam.jsx so client and
// server agree on which slots a hybrid player can fill.
function isPositionEligibleForSlot(playerPosition, slotAllowed) {
  if (!playerPosition || !slotAllowed) return false
  const parts = playerPosition.split('/').map((p) => p.trim()).filter(Boolean)
  return parts.some((p) => slotAllowed.includes(p))
}

// Fetch admin position overrides keyed by lowercased full_name so a
// caller can overlay them onto nfl_players rows. The overrides table
// is name-keyed (not id-keyed) because it's shared with DFS services
// that historically matched by name.
async function loadNflPositionOverrides() {
  const { data } = await supabase
    .from('player_position_overrides')
    .select('player_name, position, sport_key, team')
    .eq('sport_key', 'americanfootball_nfl')
  // Two maps: team-scoped wins, name-only is the fallback. Without this,
  // an override on "Byron Young" hit both the Rams LB and the Eagles DL —
  // and an override on the Browns' Justin Jefferson would have rewritten
  // the Vikings receiver.
  const map = { byNameTeam: {}, byName: {}, names: [] }
  const seen = new Set()
  for (const o of data || []) {
    if (!o.player_name || !o.position) continue
    const name = o.player_name.toLowerCase()
    if (o.team) map.byNameTeam[`${name}|${o.team.toLowerCase()}`] = o.position
    else map.byName[name] = o.position
    // Original casing, for looking these players up in nfl_players. An
    // override may reclassify someone INTO the pool whose raw position
    // would have excluded them from the position-filtered queries — see
    // the override-players fetch in searchAvailablePlayers.
    if (!seen.has(o.player_name)) { seen.add(o.player_name); map.names.push(o.player_name) }
  }
  return map
}

// Look up a player's position override. Team-scoped wins; the name-only form
// is the fallback so pre-existing rows (which carry no team) keep working.
// Returns null when there's no override.
//
// Extracted so callers can't reach into the map's internals and get the
// shape wrong — which is exactly how lineup validation ended up ignoring
// every override in the table.
function resolvePositionOverride(fullName, team, overrideMap) {
  if (!fullName || !overrideMap) return null
  const key = fullName.toLowerCase()
  return (team ? overrideMap.byNameTeam?.[`${key}|${team.toLowerCase()}`] : null)
    ?? overrideMap.byName?.[key]
    ?? null
}

// Overlay one player's override onto their position field. Safe to
// call with a row that lacks full_name (no-op).
function applyNflPositionOverride(row, overrideMap) {
  if (!row || !overrideMap) return row
  const name = row.full_name || row.nfl_players?.full_name
  if (!name) return row
  const team = row.team || row.nfl_players?.team
  const override = resolvePositionOverride(name, team, overrideMap)
  if (!override) return row
  if (row.position !== undefined) row.position = override
  if (row.nfl_players?.position !== undefined) row.nfl_players.position = override
  return row
}

// TTLs for the static reads inside searchAvailablePlayers. All of this data
// is identical across users and refreshes on a sync cadence measured in
// hours, so the only thing a longer TTL costs is how quickly a Sleeper sync
// becomes visible. Kept to minutes so nothing looks stuck during a draft.
const PLAYER_POOL_TTL_MS = 10 * 60 * 1000
const SEASON_STATS_TTL_MS = 10 * 60 * 1000
const WEEKLY_PROJ_TTL_MS = 5 * 60 * 1000
const OVERRIDES_TTL_MS = 5 * 60 * 1000
const NFL_WEEK_TTL_MS = 5 * 60 * 1000
// Ceiling on name-search results. Keeps a one-character query from
// out-weighing a full board browse.
const SEARCH_RESULT_CAP = 150

/**
 * getCurrentNflWeek() behind the memo cache. The answer is global and
 * changes once a week; searchAvailablePlayers alone called it twice per
 * request, each time re-importing the module and re-querying.
 */
async function cachedCurrentNflWeek() {
  return cached('nflCurrentWeek', NFL_WEEK_TTL_MS, async () => {
    const { getCurrentNflWeek } = await import('./tdPassService.js')
    return getCurrentNflWeek()
  })
}

export async function searchAvailablePlayers(leagueId, query, position = null, sort = null) {
  // Read league settings first — we need draft_status to decide whether to
  // exclude drafted-but-not-yet-rostered players (only meaningful during a
  // live draft). scoring_rules included so the PTS column in the available-
  // players browser reflects THIS league's actual scoring (custom rules or
  // preset), not Sleeper's stock pts_ppr/half/std total.
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('scoring_format, scoring_rules, roster_slots, draft_status, season, format, season_type, single_week')
    .eq('league_id', leagueId)
    .single()

  // Get all rostered player IDs
  const { data: rostered } = await supabase
    .from('fantasy_rosters')
    .select('player_id')
    .eq('league_id', leagueId)

  const rosteredIds = (rostered || []).map((r) => r.player_id)

  // Also exclude drafted players — but ONLY while the draft is in progress.
  // fantasy_draft_picks rows persist forever with the picked player_id, so
  // once the draft is complete this filter would hide any drafted player
  // who's since been dropped (via free-agent swap, trade drop, or waivers),
  // making them invisible in "available players". Post-draft, rosteredIds
  // is the authoritative source.
  let draftedIds = []
  if (settings?.draft_status && settings.draft_status !== 'completed') {
    const { data: drafted } = await supabase
      .from('fantasy_draft_picks')
      .select('player_id')
      .eq('league_id', leagueId)
      .not('player_id', 'is', null)
    draftedIds = (drafted || []).map((d) => d.player_id)
  }
  const excludeIds = [...new Set([...rosteredIds, ...draftedIds])]
  const scoringFormat = settings?.scoring_format || 'half_ppr'
  const rosterSlots = settings?.roster_slots || {}
  const isSuperflex = (rosterSlots.superflex || 0) > 0 || (rosterSlots.qb || 0) >= 2

  // Salary cap "This Week" leagues: the player pool collapses to only
  // teams whose game IS this week AND hasn't kicked off yet. Bye-week
  // teams disappear (they're not in the week's schedule at all),
  // already-kicked-off teams disappear (their lock has tripped).
  // Built once here and applied as a post-rank filter so ADP / overall
  // ranks still reflect the full draftable pool, not the truncated slice.
  let salaryCapWeekFilter = null
  if (settings?.format === 'salary_cap' && settings?.season_type === 'single_week' && settings?.single_week && settings?.season) {
    const wk = settings.single_week
    const seasonYear = settings.season
    const { data: schedRows } = await supabase
      .from('nfl_schedule')
      .select('home_team, away_team, game_date')
      .eq('season', seasonYear)
      .eq('week', wk)
    const teamsThisWeek = new Set()
    const dates = new Set()
    for (const s of schedRows || []) {
      if (s.home_team) teamsThisWeek.add(s.home_team)
      if (s.away_team) teamsThisWeek.add(s.away_team)
      if (s.game_date) dates.add(s.game_date)
    }
    // Lift kickoff timestamps from games table to determine which
    // teams have already started.
    const kickedOff = new Set()
    const sortedDates = [...dates].sort()
    if (sortedDates.length) {
      const { data: nflSport } = await supabase
        .from('sports')
        .select('id')
        .eq('key', 'americanfootball_nfl')
        .single()
      if (nflSport?.id) {
        const minDate = sortedDates[0]
        const maxDate = sortedDates[sortedDates.length - 1]
        // ET calendar date vs UTC instant -- see getLockedTeamsForLeague.
        // Without the pad, a Monday night player stays addable during his
        // own game.
        const maxPlusOneA = new Date(`${maxDate}T00:00:00Z`)
        maxPlusOneA.setUTCDate(maxPlusOneA.getUTCDate() + 1)
        const upperBoundA = `${maxPlusOneA.toISOString().slice(0, 10)}T23:59:59Z`
        const nowIso = new Date().toISOString()
        const { data: kicked } = await supabase
          .from('games')
          .select('home_team, away_team, starts_at')
          .eq('sport_id', nflSport.id)
          .gte('starts_at', `${minDate}T00:00:00Z`)
          .lt('starts_at', upperBoundA)
          .lte('starts_at', nowIso)
        for (const g of kicked || []) {
          // games table uses full team names; map to Sleeper abbrev
          const home = NFL_FULL_TO_ABBR[g.home_team]
          const away = NFL_FULL_TO_ABBR[g.away_team]
          if (home) kickedOff.add(home)
          if (away) kickedOff.add(away)
        }
      }
    }
    // Eligible teams = playing this week AND not yet kicked off
    salaryCapWeekFilter = new Set(
      [...teamsThisWeek].filter((t) => !kickedOff.has(t))
    )
  }

  // Pull the full draftable pool — we need to compute overall + positional
  // ranks across the entire available list, NOT just the post-filter slice.
  // (Drops status='Active' filter so DEFs are included.)
  // Parallel queries so all 32 defenses are guaranteed in the pool — a
  // unified query with limit 500 + ADP sort would sink DEFs (which all
  // default to _adp=9999) below the slice cutoff and leave them out.
  // IDP slots add a 4th branch so defensive individuals show up in the
  // draft pool for leagues that have LB/DL/DB/S configured.
  const hasIdp = (rosterSlots.lb || 0) + (rosterSlots.dl || 0)
    + (rosterSlots.db || 0) + (rosterSlots.s || 0) > 0
  const PLAYER_SELECT = 'id, full_name, position, team, headshot_url, search_rank, injury_status, projected_pts_half_ppr, bye_week, adp_ppr, adp_half_ppr'
  // No .limit() on the offensive + IDP queries — the team-filter already
  // prunes to on-roster players (~1000 offensive, ~500 IDP). fetchAll
  // paginates past Supabase's silent 1000-row default so we never clip a
  // legitimate draftable in deep-league configs (20-team superflex, etc.).
  // Cached: the draftable pool is the same for every user in every league
  // and turns over on Sleeper's sync cadence, not per request. Before this
  // was cached, 14 users in one draft room each ran these four queries on
  // every poll and drained the Supabase connection pool (2026-09-04).
  const poolRows = await cached(`nflPool:${hasIdp}`, PLAYER_POOL_TTL_MS, async () => {
    const idpPromise = hasIdp
      ? fetchAll(
          supabase
            .from('nfl_players')
            .select(PLAYER_SELECT)
            .in('position', ['DE', 'DT', 'NT', 'DL', 'LB', 'ILB', 'OLB', 'MLB', 'CB', 'S', 'FS', 'SS', 'DB'])
            .not('team', 'is', null)
            // Drop players with no usable rank. Sleeper leaves retired
            // defenders carrying a stale team, so 846 of 1,275 IDP rows
            // (66%) were long-retired names with search_rank 9999999 —
            // Malcolm Jenkins, Eric Weddle, and Chad Cota, who last played
            // in 2000, sitting in the draft pool as "Active".
            //
            // Offense never showed this because its slice caps at the top
            // 400 by rank, so junk sinks below the cut. The IDP slice has no
            // cap, so every ghost rendered. Leaves 429 real defenders:
            // 121 DL, 141 LB, 167 DB — ample for any IDP league.
            .lt('search_rank', 100000)
            .order('search_rank', { ascending: true, nullsFirst: false })
        )
      : Promise.resolve([])
    const [offensiveRows, kickerRes, defRes, idpRows] = await Promise.all([
      fetchAll(
        supabase
          .from('nfl_players')
          .select(PLAYER_SELECT)
          .in('position', ['QB', 'RB', 'WR', 'TE'])
          .not('team', 'is', null)
          .order('search_rank', { ascending: true, nullsFirst: false })
      ),
      supabase
        .from('nfl_players')
        .select(PLAYER_SELECT)
        .eq('position', 'K')
        .not('team', 'is', null),
      supabase
        .from('nfl_players')
        .select(PLAYER_SELECT)
        .eq('position', 'DEF')
        .not('team', 'is', null),
      idpPromise,
    ])
    if (kickerRes.error) throw kickerRes.error
    if (defRes.error) throw defRes.error
    return [
      ...offensiveRows,
      ...(kickerRes.data || []),
      ...(defRes.data || []),
      ...idpRows,
    ]
  })
  // Overlay admin position overrides before anything downstream reads
  // .position — including the IDP family split, per-position rank
  // counter, filter matching, and the returned player rows.
  const overrideMap = await cached('nflPositionOverrides', OVERRIDES_TTL_MS, () => loadNflPositionOverrides())

  // Pull in players an override reclassifies INTO the pool. The queries
  // above filter on the RAW position, so a two-way player is dropped
  // before the override can ever apply: Travis Hunter is listed DB by
  // Sleeper but is a fantasy WR, and was invisible in every league —
  // searching "hunter" in the draft room returned only Hunter Henry.
  // Overrides are a handful of rows, so this stays a cheap lookup.
  const overrideRows = overrideMap.names.length
    ? await cached(
        `nflOverridePlayers:${overrideMap.names.join(',')}`,
        PLAYER_POOL_TTL_MS,
        () => fetchAll(
          supabase
            .from('nfl_players')
            .select(PLAYER_SELECT)
            .in('full_name', overrideMap.names)
            .not('team', 'is', null)
            .order('id', { ascending: true })
        )
      )
    : []

  // Shallow-copy every row before touching it. applyNflPositionOverride
  // mutates .position in place, and these objects are shared by every
  // concurrent caller — writing through to the cache would strand an old
  // override on the cached row after an admin deletes it.
  const poolIds = new Set(poolRows.map((p) => p.id))
  const allPlayers = [
    ...poolRows,
    ...overrideRows.filter((p) => !poolIds.has(p.id)),
  ].map((p) => ({ ...p }))
  const error = null
  for (const p of allPlayers) applyNflPositionOverride(p, overrideMap)

  // YTD aggregate stats for browse + sorting.
  // Pre-draft: show last season's stats so users can evaluate players.
  // Post-draft: show current season stats (zeros until games start).
  const season = settings?.season || new Date().getUTCFullYear()
  const draftDone = settings?.draft_status === 'completed' || settings?.draft_status === 'in_progress'
  const statSeason = draftDone ? season : season - 1
  // Score season stats against THIS league's rules (custom or preset) so
  // the PTS column in the available-players browser reflects what these
  // players would have earned FOR YOU, not Sleeper's stock scoring. Pull
  // every field applyScoringRules reads — the offense-and-defense fields
  // it multiplies against rules PLUS pass_att / rush_att / rec_tgt (used
  // for 2-pt-type inference and the DEF PA bracket guard).
  const leagueScoringRules = settings?.scoring_rules || buildScoringRulesFromPreset(scoringFormat)
  // Cached, and by far the most important cache here. This is a full-season
  // scan: 13,102 rows / 6.8 MB / 14 paginated round trips for 2025, with no
  // player filter, re-run per user per poll. On 2026-09-04 fourteen drafters
  // hitting it together exhausted Supabase's connection pool and took the
  // whole app down (PGRST003 everywhere, users logged out). A completed
  // season never changes, and the in-progress season only moves when the
  // Sleeper sync lands, so a few minutes of staleness costs nothing.
  const statRows = await cached(`nflSeasonStats:${statSeason}`, SEASON_STATS_TTL_MS, () =>
    fetchAll(
      supabase
        .from('nfl_player_stats')
        .select(`player_id, week, ${SCORING_STAT_COLUMNS}, off_snp, def_snp, tm_off_snp, tm_def_snp`)
        .eq('season', statSeason)
        .order('player_id')
    )
  )
  // (The qbLastGame "0 pass attempts last game = benched" index that used to
  // be built here is gone with the heuristic it fed — see weekly_projection.)

  // statsByPlayer[id] = { pts, pass_yd, pass_td, ... }
  const statsByPlayer = {}
  for (const r of statRows || []) {
    const acc = statsByPlayer[r.player_id] || {
      pts: 0, pass_yd: 0, pass_td: 0, pass_int: 0, rush_att: 0, rush_yd: 0, rush_td: 0,
      rec_tgt: 0, rec: 0, rec_yd: 0, rec_td: 0, fum_lost: 0, fgm: 0, xpm: 0,
      def_sack: 0, def_int: 0, def_fum_rec: 0, def_td: 0, def_safety: 0, def_pts_allowed: 0,
      idp_tkl_solo: 0, idp_tkl_ast: 0, idp_tkl_loss: 0, idp_sack: 0, idp_int: 0,
      idp_pass_def: 0, idp_ff: 0, idp_fum_rec: 0, idp_qb_hit: 0,
    }
    acc.pts += applyScoringRules(r, leagueScoringRules)
    acc.pass_yd += Number(r.pass_yd) || 0
    acc.pass_td += Number(r.pass_td) || 0
    acc.pass_int += Number(r.pass_int) || 0
    acc.rush_att += Number(r.rush_att) || 0
    acc.rush_yd += Number(r.rush_yd) || 0
    acc.rush_td += Number(r.rush_td) || 0
    acc.rec_tgt += Number(r.rec_tgt) || 0
    acc.rec += Number(r.rec) || 0
    acc.rec_yd += Number(r.rec_yd) || 0
    acc.rec_td += Number(r.rec_td) || 0
    acc.fum_lost += Number(r.fum_lost) || 0
    acc.fgm += Number(r.fgm) || 0
    acc.xpm += Number(r.xpm) || 0
    acc.def_sack += Number(r.def_sack) || 0
    acc.def_int += Number(r.def_int) || 0
    acc.def_fum_rec += Number(r.def_fum_rec) || 0
    acc.def_td += Number(r.def_td) || 0
    acc.def_safety += Number(r.def_safety) || 0
    acc.def_pts_allowed += Number(r.def_pts_allowed) || 0
    acc.idp_tkl_solo += Number(r.idp_tkl_solo) || 0
    acc.idp_tkl_ast += Number(r.idp_tkl_ast) || 0
    acc.idp_tkl_loss += Number(r.idp_tkl_loss) || 0
    acc.idp_sack += Number(r.idp_sack) || 0
    acc.idp_int += Number(r.idp_int) || 0
    acc.idp_pass_def += Number(r.idp_pass_def) || 0
    acc.idp_ff += Number(r.idp_ff) || 0
    acc.idp_fum_rec += Number(r.idp_fum_rec) || 0
    acc.idp_qb_hit += Number(r.idp_qb_hit) || 0
    // Snaps accumulate ONLY from weeks that reported them, and stay
    // undefined when none did. Every counter above starts at 0 because a
    // missing counting stat means none happened; a missing snap count means
    // Sleeper did not report it, and summing it as 0 would turn "unknown"
    // into "never on the field" — the opposite answer, on the one column
    // people would consult precisely to find out.
    for (const k of ['off_snp', 'def_snp', 'tm_off_snp', 'tm_def_snp']) {
      if (r[k] != null) acc[k] = (acc[k] || 0) + Number(r[k])
    }
    statsByPlayer[r.player_id] = acc
  }

  // Share of his team's snaps, season to date. Offence and defence are kept
  // apart rather than pooled: a safety who plays every defensive snap and no
  // offensive ones is a 100% player, and dividing his defensive snaps by the
  // combined total would report him at half that.
  for (const acc of Object.values(statsByPlayer)) {
    const off = acc.tm_off_snp > 0 && acc.off_snp != null ? acc.off_snp / acc.tm_off_snp : null
    const def = acc.tm_def_snp > 0 && acc.def_snp != null ? acc.def_snp / acc.tm_def_snp : null
    // Whichever side he actually plays. A two-way contributor is vanishingly
    // rare, so the larger share is the honest headline.
    const share = off == null ? def : def == null ? off : Math.max(off, def)
    acc.snap_pct = share == null ? null : Math.round(share * 100)
  }

  function ytd(id) { return statsByPlayer[id] || {} }

  // Weekly Sleeper projection for the CURRENT (season, week) — surfaces
  // "what's this player going to do for me this week?" alongside ADP +
  // season totals. Empty map when we're out-of-season or Sleeper hasn't
  // published the week yet; client should render null as a dash.
  // Store the raw projection row keyed by player_id so the projection
  // compute (per-player below) can switch between pre-baked pts_* for
  // offense and applyScoringRules for IDP defenders.
  const weeklyProjRowMap = {}
  let weeklyProjCol = 'pts_half_ppr'
  const weeklyRules = settings?.scoring_rules || buildScoringRulesFromPreset(scoringFormat)
  try {
    const { season: curSeason, week: curWeek } = await cachedCurrentNflWeek()
    if (curWeek && curSeason) {
      weeklyProjCol = scoringFormat === 'ppr' ? 'pts_ppr'
        : scoringFormat === 'standard' ? 'pts_std'
        : 'pts_half_ppr'
      // fetchAll: one week of projections is ~1,050 rows, already past
      // Supabase's silent 1000-row cap — the tail of players was losing
      // its projection in the browser. Ordered by player_id so the
      // paginated scan is stable.
      // Cached per (season, week, column) — one week of projections is the
      // same for everyone, and the column only varies by scoring format.
      const projRows = await cached(
        `nflWeeklyProj:${curSeason}:${curWeek}:${weeklyProjCol}`,
        WEEKLY_PROJ_TTL_MS,
        () => fetchAll(
          supabase
            .from('nfl_player_projections')
            .select(`player_id, ${weeklyProjCol}, idp_sack, idp_int, idp_tkl_solo, idp_tkl_ast, idp_tkl_loss, idp_pass_def, idp_qb_hit, idp_ff, idp_fum_rec, idp_int_ret_yd, pr, pr_yd, pr_td`)
            .eq('season', curSeason)
            .eq('week', curWeek)
            .order('player_id', { ascending: true })
        )
      )
      for (const p of projRows || []) weeklyProjRowMap[p.player_id] = p
    }
  } catch (err) {
    logger.warn({ err, leagueId }, 'Failed to load weekly projections for available players')
  }

  // Players currently on waivers in this league
  const waiverLockedSet = await getWaiverLockedPlayerIds(leagueId)


  // Current-week opponent map, same as getRoster. Empty if pre-season or
  // out of season.
  let oppMap = new Map()
  try {
    const { season: curSeason, week: curWeek } = await cachedCurrentNflWeek()
    // Cached: the week's matchup map is league-independent.
    oppMap = await cached(`nflOppMap:${curSeason}:${curWeek}`, WEEKLY_PROJ_TTL_MS, () =>
      getCurrentWeekMatchupMap(curSeason, curWeek))
  } catch (err) {
    logger.warn({ err }, 'Failed to load current-week opponent map for available players')
  }

  // Effective ADP — pick the column matching league scoring + boost QBs
  // 30 spots in SuperFlex / 2QB leagues so they match real-draft expectations.
  function effectiveAdp(p) {
    let raw
    if (scoringFormat === 'ppr') raw = p.adp_ppr ?? p.adp_half_ppr ?? p.search_rank
    else if (scoringFormat === 'standard') raw = p.search_rank ?? p.adp_half_ppr ?? p.adp_ppr
    else raw = p.adp_half_ppr ?? p.adp_ppr ?? p.search_rank
    raw = raw ?? 9999
    if (p.position === 'QB' && isSuperflex) raw -= 30
    return raw
  }

  // Rank the FULL pool by ADP (preseason) so each player's overall_rank stays
  // fixed even as players above them get drafted.
  const excludeSet = new Set(excludeIds)
  let poolPlayers = allPlayers || []
  // Salary cap "This Week": collapse pool to teams playing this week
  // AND not yet kicked off. Bye-week teams and Thursday-locked teams
  // disappear so the user can't price a player who can't actually play.
  if (salaryCapWeekFilter) {
    poolPlayers = poolPlayers.filter((p) => p.team && salaryCapWeekFilter.has(p.team))
  }
  const rankedAll = poolPlayers
    .map((p) => ({ ...p, _adp: effectiveAdp(p), _stats: ytd(p.id) }))
    .sort((a, b) => a._adp - b._adp)
    .map((p, i) => ({ ...p, overall_rank: i + 1 }))

  // Sort key: explicit ?sort=column wins; otherwise default to ADP pre-draft,
  // season points post-draft once current season stats exist.
  const hasCurrentSeasonStats = draftDone && (statRows || []).length > 0
  const sortKey = (sort === 'rank' || !sort) ? null : (sort && STAT_COLUMNS.includes(sort) ? sort : (hasCurrentSeasonStats ? 'pts' : null))

  // Slice offense, K, and DEF separately so K and DEF are guaranteed in the
  // pool (their _adp typically defaults to 9999 and would sink past the
  // offense cutoff). Top 400 QB/RB/WR/TE by sort key + every available K + DEF —
  // 400 covers 20-team leagues with deep benches or superflex depth.
  const sortFn = (a, b) => {
    if (sortKey) {
      const av = a._stats[sortKey] || 0
      const bv = b._stats[sortKey] || 0
      if (bv !== av) return bv - av
    }
    return a._adp - b._adp
  }
  const availableAll = rankedAll.filter((p) => !excludeSet.has(p.id))
  const IDP_RAW = new Set(['DE', 'DT', 'NT', 'DL', 'LB', 'ILB', 'OLB', 'MLB', 'CB', 'DB', 'S', 'FS', 'SS'])
  // Split-aware helpers so admin overrides like "LB/DL" work everywhere.
  // A player with any IDP part counts as IDP; the family check hits if
  // ANY part normalizes to the family being asked about.
  const positionParts = (pos) => (pos || '').split('/').map((p) => p.trim()).filter(Boolean)
  const isIdpPlayer = (pos) => positionParts(pos).some((p) => IDP_RAW.has(p))
  const isOffensePlayer = (pos) => positionParts(pos).some((p) => !['K', 'DEF'].includes(p) && !IDP_RAW.has(p))
  const inFamily = (pos, family) => positionParts(pos).some((p) => normalizeSinglePosition(p) === family)

  // IDP leagues drop team DEF entirely; team-DEF leagues drop IDPs.
  // Two-way players belong to offense. Requiring !isIdpPlayer here dropped
  // them out of BOTH slices: a "WR/DB" has an IDP part so offense rejected
  // him, and the IDP slice is empty in a team-DEF league. Travis Hunter
  // (Sleeper lists him DB; he's a fantasy WR) was therefore invisible in
  // every non-IDP league — searching "hunter" returned only Hunter Henry.
  // Offense wins the tie so he's listed exactly once, and the split-aware
  // slot-eligibility check still lets an IDP league start him at DB.
  const offenseSlice = availableAll
    .filter((p) => isOffensePlayer(p.position))
    .sort(sortFn)
    .slice(0, 400)
  const kickerSlice = availableAll.filter((p) => p.position === 'K').sort(sortFn)
  const defSlice = hasIdp ? [] : availableAll.filter((p) => p.position === 'DEF').sort(sortFn)
  // ...and are excluded here so they aren't returned twice in an IDP league.
  const idpSlice = hasIdp
    ? availableAll.filter((p) => isIdpPlayer(p.position) && !isOffensePlayer(p.position)).sort(sortFn)
    : []
  // Sorted as one list, not concatenated. The slices decide MEMBERSHIP —
  // which players belong in this league's pool — but appending them in
  // sequence made the browse order "all offense, then kickers, then all
  // IDP". In an IDP league that pushed every defender past ~400 offensive
  // players, so the ranked list showed a gap exactly where each IDP player
  // should have been: Myles Garrett is overall rank 107 and appeared
  // nowhere near row 107, though searching his name still found him.
  // Re-sorting restores true rank order across the combined pool.
  const ranked = [...offenseSlice, ...kickerSlice, ...defSlice, ...idpSlice].sort(sortFn)

  // Does this league SCORE individual defense, regardless of whether it has
  // IDP roster slots? These are independent settings, and "Salary and Peanut
  // Butter" is the case that proves it: no LB/DL slots, a team DEF slot, and
  // a full set of non-zero idp_* scoring rules. A dual-position player like
  // Travis Hunter (WR/DB) is drafted into a WR or FLEX spot there, and his
  // tackles score — 13 of his 62.8 points in 2025 — so hiding the idp_*
  // fields left a stat line that could not explain his own point total.
  const scoresIdp = IDP_STAT_KEYS.some((k) => Number(leagueScoringRules?.[k]) > 0)

  // Per-position rank from the same sort. Dual-eligible players count
  // once per family they belong to (so a LB/DL player appears in both
  // LB and DL rank counts).
  const posRanks = {}
  const posCounters = {}
  for (const p of ranked) {
    const families = [...new Set(positionParts(p.position).map(normalizeSinglePosition))]
    // For single-family players, keep the same behavior as before.
    // For dual, take the FIRST family for the rank display value
    // (client shows one number; overall inclusion in each family
    // list is handled by inFamily above).
    const primary = families[0] || 'UNK'
    posCounters[primary] = (posCounters[primary] || 0) + 1
    posRanks[p.id] = posCounters[primary]
  }

  // Apply user filters AFTER ranks are assigned. For IDP families and
  // 'DEF' match any-part; for offense positions (QB/RB/WR/TE/K) also
  // any-part so an override like 'RB/WR' would appear in both filters.
  // A name search runs against the FULL undrafted pool, not the browsable
  // slice. `ranked` caps offense at the top 400, which in a 14-team,
  // 18-round league leaves ~396 undrafted players — Ty Johnson, Elijah
  // Moore, Darius Slayton and other genuinely rosterable names — that no
  // amount of typing could reach, because the search filtered a list they
  // had already been cut from. The cap is right for browsing; it should
  // never bound what you can look up by name. Ranks were assigned above
  // off `ranked`, so a deep hit carries a null pos_rank rather than a
  // wrong one.
  let filtered = query ? availableAll.sort(sortFn) : ranked
  if (position) {
    if (position === 'S') {
      // The S tab has to include DB. Sleeper classifies virtually every
      // defensive back as 'DB', leaving six S/FS/SS rows league-wide — all
      // retired, and now filtered out as junk, so a strict S filter returns
      // an empty tab while the roster has an S slot to fill.
      //
      // The S starter slot accepts DB for the same reason; this keeps browse
      // and eligibility agreeing. The consequence is that S and DB show the
      // same players, which is honest: the source data cannot tell a corner
      // from a safety, so neither can we.
      filtered = filtered.filter((p) => inFamily(p.position, 'S') || inFamily(p.position, 'DB'))
    } else if (IDP_FAMILIES.has(position)) {
      filtered = filtered.filter((p) => inFamily(p.position, position))
    } else {
      filtered = filtered.filter((p) => positionParts(p.position).includes(position))
    }
  }
  if (query) {
    const q = query.toLowerCase()
    filtered = filtered.filter((p) => p.full_name?.toLowerCase().includes(q))
    // Bound the worst case. Searching the full pool is what makes deep
    // players reachable, but the client fires a request per keystroke with
    // no minimum length, so the first character of any name matches
    // hundreds: "a" returned 653 players / 709 KB, heavier than browsing
    // the whole board. Results are already in sort order, so the best
    // matches survive the cut and nobody scrolls past 150 to find a name
    // they are actively typing.
    if (filtered.length > SEARCH_RESULT_CAP) filtered = filtered.slice(0, SEARCH_RESULT_CAP)
  }

  return filtered.map((p) => {
    const s = p._stats || {}
    // Strip the internal sort scratch. `_stats` was being spread into the
    // response alongside the formatted `stats` object below — the same
    // numbers twice, 149 KB of the 522 KB body, ~29% of every payload
    // fourteen drafters pull on every refresh. `_adp` is likewise internal
    // (overall_rank / adp_rank already expose the ranking). Nothing in the
    // client reads either.
    const { _stats, _adp, ...rest } = p
    return {
      ...rest,
      // Roll up granular NFL codes (DE/DT/NT → DL, ILB/OLB/MLB → LB,
      // CB → DB, FS/SS → S) so the UI shows the fantasy-slot family
      // name that matches roster slots, filter tabs, and stat lines.
      position: normalizePosition(p.position),
      adp_rank: p.overall_rank || null,
      pos_rank: posRanks[p.id] || null,
      season_points: Math.round((s.pts || 0) * 10) / 10,
      weekly_projection: (() => {
        // Zero for anyone who cannot play, matching the bye-week rule on the
        // roster path. Sleeper still publishes a projection for players on IR,
        // so sorting the available list by PROJ put a season-ending injury at
        // the very top — Jayden Higgins (IR) above every healthy player.
        if (isUnavailable(p.injury_status)) return 0
        // REMOVED: a usage heuristic that zeroed any QB whose most recent
        // stat row had 0 pass attempts.
        //
        // Its premise was that "Sleeper keeps publishing a full starter's
        // projection for a benched QB — Winston carried 11.7 for week 9
        // having not attempted a pass since week 6." That was wrong, and the
        // number it blamed Sleeper for was OURS. Sleeper had withdrawn the
        // points; our sync skipped rows with no points, so the figure we were
        // showing was a stale row set on October 22. Checked against the live
        // feed 2026-11-10 for weeks 8, 9 and 10: Sleeper ships NO point
        // projection for Winston in any of them.
        //
        // With syncWeeklyProjections now writing the withdrawal through as a
        // 0, the authoritative signal does this job — and the heuristic was
        // actively wrong in the other direction. A QB promoted to starter has
        // 0 attempts in his last game BY DEFINITION, so it zeroed exactly the
        // player it should not: Kyle McCord was named Miami's starter for
        // week 10 and Sleeper projects him 12.64, while we showed 0 because
        // he threw no passes in week 9. Nick spotted that side of it.
        //
        // Do not reintroduce a usage or depth-chart rule here. Promotion and
        // benching are the same shape from the box score; only the feed knows
        // which one happened.
        const computed = computeIdpAwareProjection(weeklyProjRowMap[p.id], p.position, weeklyProjCol, weeklyRules)
        return computed != null ? Math.round(computed * 10) / 10 : null
      })(),
      stats: {
        pts: Math.round((s.pts || 0) * 10) / 10,
        pass_yd: Math.round(s.pass_yd || 0),
        pass_td: s.pass_td || 0,
        pass_int: s.pass_int || 0,
        rush_att: s.rush_att || 0,
        rush_yd: Math.round(s.rush_yd || 0),
        rush_td: s.rush_td || 0,
        rec_tgt: s.rec_tgt || 0,
        rec: s.rec || 0,
        rec_yd: Math.round(s.rec_yd || 0),
        rec_td: s.rec_td || 0,
        fum_lost: s.fum_lost || 0,
        fgm: s.fgm || 0,
        xpm: s.xpm || 0,
        // Families are chosen independently. The old rule — one or the
        // other, keyed off IDP roster slots — assumed a league is either
        // IDP or team-DEF. A league can be both (IDP scoring rules with a
        // team DEF slot and no IDP slots), and then a dual-position player
        // scored points the visible stat line could not account for.
        //
        // The payload-size concern behind the old rule still holds, so IDP
        // fields ride along only for players with at least one non-zero IDP
        // stat — never the all-zero padding the old comment was avoiding.
        // In an IDP-scoring league that includes 133 of 470 nominally
        // offensive players, because a WR who makes a tackle after an
        // interception scores for it here and the stat line has to say so.
        // Measured cost on this league's full pool: 15.6 KB, about 5%.
        ...(hasIdp || (scoresIdp && IDP_STAT_KEYS.some((k) => Number(s[k]) > 0)) ? {
          idp_tkl_solo: Math.round((s.idp_tkl_solo || 0) * 10) / 10,
          idp_tkl_ast: Math.round((s.idp_tkl_ast || 0) * 10) / 10,
          idp_tkl_loss: Math.round((s.idp_tkl_loss || 0) * 10) / 10,
          idp_sack: Math.round((s.idp_sack || 0) * 10) / 10,
          idp_int: s.idp_int || 0,
          idp_pass_def: s.idp_pass_def || 0,
          idp_ff: s.idp_ff || 0,
          idp_fum_rec: s.idp_fum_rec || 0,
        } : {
          def_sack: Math.round((s.def_sack || 0) * 10) / 10,
          def_int: s.def_int || 0,
          def_fum_rec: s.def_fum_rec || 0,
          def_td: s.def_td || 0,
          def_safety: s.def_safety || 0,
          def_pts_allowed: s.def_pts_allowed || 0,
        }),
      },
      on_waivers: waiverLockedSet.has(p.id),
      // Opponent / home-away for the current NFL week. Undefined when
      // the opponent map is empty (offseason) so the client doesn't
      // mark every player as BYE. Inside the map, missing team = bye.
      ...(oppMap.size > 0 ? {
        current_week_opponent: p.team ? (oppMap.get(p.team)?.opponent || null) : null,
        current_week_is_home: p.team ? (oppMap.get(p.team)?.is_home ?? null) : null,
        current_week_starts_at: p.team ? (oppMap.get(p.team)?.starts_at || null) : null,
        current_week_game_status: p.team ? (oppMap.get(p.team)?.game_status || null) : null,
      } : {}),
    }
  })
}

/**
 * Set a user's lineup for the current week.
 *
 * Accepts a flat array of { player_id, slot } and updates fantasy_rosters
 * accordingly. Validates that:
 *  - Every player belongs to the user's roster
 *  - Each starter slot is allowed for the player's position
 *  - Locked players (game already started or finished) keep their existing slot
 *  - All required starter slots are filled
 *
 * Bench / IR are catch-alls — anything not explicitly assigned to a starter
 * slot or IR ends up in bench.
 */
// Build per-league lineup-validation maps from the league's roster_slots
// config. Replaces the old hardcoded STARTER_SLOTS_TRAD / SLOT_POSITIONS
// constants so a wr=2 league can never accidentally accept a wr3
// assignment, and the slot list always matches what the FE renders.

export async function setFantasyLineup(leagueId, userId, slotAssignments) {
  // slotAssignments: array of { player_id, slot }
  if (!Array.isArray(slotAssignments) || !slotAssignments.length) {
    const err = new Error('slotAssignments required')
    err.status = 400
    throw err
  }

  // 1. Get the user's current roster joined to nfl_players for position
  const { data: roster } = await supabase
    .from('fantasy_rosters')
    .select('id, player_id, slot, nfl_players(id, position, team, injury_status, full_name)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)

  if (!roster?.length) {
    const err = new Error('You do not have a roster in this league')
    err.status = 404
    throw err
  }

  const lineupSettings = await getFantasySettings(leagueId)
  const { starterKeys: STARTER_SLOTS_TRAD, slotPositions: SLOT_POSITIONS } = buildLineupValidationMaps(lineupSettings?.roster_slots)

  // Overlay admin position overrides so dual-eligible players ("LB/DL")
  // pass slot validation. Without this a Micah Parsons override would
  // pass client-side split-aware checks but get rejected here.
  const overrides = await loadNflPositionOverrides()

  const rosterByPlayerId = {}
  for (const r of roster) rosterByPlayerId[r.player_id] = r

  // 2. Validate each assignment
  const ineligibleIr = []
  for (const a of slotAssignments) {
    const r = rosterByPlayerId[a.player_id]
    if (!r) {
      const err = new Error(`Player ${a.player_id} is not on your roster`)
      err.status = 400
      throw err
    }
    const allowed = SLOT_POSITIONS[a.slot]
    if (!allowed) {
      const err = new Error(`Invalid slot: ${a.slot}`)
      err.status = 400
      throw err
    }
    // loadNflPositionOverrides returns { byNameTeam, byName, names } — indexing
    // the container itself by name is always undefined, which is what this did
    // until 2026-09-18. Every dual-position player silently failed slot
    // validation with his RAW position in the error ("Player LB cannot fill
    // slot dl1"), even though the pool advertised him as LB/DL.
    const effectivePosition = resolvePositionOverride(
      r.nfl_players?.full_name,
      r.nfl_players?.team,
      overrides,
    ) || r.nfl_players?.position
    if (!isPositionEligibleForSlot(effectivePosition, allowed)) {
      const err = new Error(`Player ${effectivePosition} cannot fill slot ${a.slot}`)
      err.status = 400
      throw err
    }
    if (a.slot === 'ir') {
      if (!isIrEligible(r.nfl_players?.injury_status)) {
        ineligibleIr.push(r.nfl_players?.full_name || 'Player')
      }
    }
  }

  // Reported together rather than one at a time. Throwing on the first meant
  // a manager with two healed players on IR moved one, hit the identical
  // error about the other, and had no way to learn that BOTH had to move in
  // the same save — the validator re-checks the whole slot map, not just the
  // rows being changed.
  if (ineligibleIr.length) {
    const one = ineligibleIr.length === 1
    const err = new Error(
      `${ineligibleIr.join(' and ')} ${one ? "isn't" : "aren't"} Out, IR or PUP and can't be on IR`,
    )
    err.status = 400
    throw err
  }

  // 3. Per-player lock check. Source the locked-team set from the shared
  // helper (kickoff-time signal lifted from games.starts_at via Odds API,
  // scoped to current week, falling back to game_date<today ET) so this
  // path uses the same lock signal as addDropPlayer / trade execution
  // / waiver claims. The previous implementation queried nfl_schedule.status
  // directly, which lagged behind actual kickoff whenever Sleeper's
  // schedule sync ran late.
  const lockedTeams = await getLockedTeamsForLeague(leagueId)

  // 4. Build the final slot map (default everything to bench, then apply assignments)
  const newSlotByPlayer = {}
  for (const r of roster) {
    // If player is on a locked team, preserve current slot
    if (lockedTeams.has(r.nfl_players?.team)) {
      newSlotByPlayer[r.player_id] = r.slot
    } else {
      newSlotByPlayer[r.player_id] = 'bench'
    }
  }
  // Assignments for players on locked teams are refused — you can't move
  // someone in or out of your lineup once his game has kicked off. The one
  // exception is a move BETWEEN two non-scoring slots (bench <-> IR): that
  // can't change what the lineup scored this week, so freezing it only stops
  // people from stashing an injured bench player where he belongs.
  //
  // Refusals are collected rather than dropped on the floor. They used to be a
  // bare `continue`, so saving a bench change and an IR change together
  // reported "Lineup saved" and silently applied only the first — the second
  // change just evaporated with no error anywhere.
  const skippedLocked = []
  for (const a of slotAssignments) {
    const r = rosterByPlayerId[a.player_id]
    if (lockedTeams.has(r.nfl_players?.team)) {
      const movingBetweenNonScoringSlots = !isStarterSlot(r.slot) && !isStarterSlot(a.slot)
      if (!movingBetweenNonScoringSlots) {
        if (r.slot !== a.slot) {
          skippedLocked.push({
            player_id: a.player_id,
            full_name: r.nfl_players?.full_name || 'A player',
            from: r.slot,
            to: a.slot,
          })
        }
        continue
      }
    }
    newSlotByPlayer[a.player_id] = a.slot
  }

  // 5. Validate every starter slot is filled exactly once (skip if user is mid-flow)
  const starterCounts = {}
  for (const slot of STARTER_SLOTS_TRAD) starterCounts[slot] = 0
  for (const playerId of Object.keys(newSlotByPlayer)) {
    const slot = newSlotByPlayer[playerId]
    if (STARTER_SLOTS_TRAD.includes(slot)) starterCounts[slot]++
  }
  for (const [slot, count] of Object.entries(starterCounts)) {
    if (count > 1) {
      const err = new Error(`Multiple players assigned to ${slot}`)
      err.status = 400
      throw err
    }
  }

  // IR capacity. Starter slots were count-checked above and `ir` was not,
  // so a league with one IR slot happily took a second and third player —
  // the slot had an eligibility gate but no limit at all.
  // Validated against the RESULTING roster, not just this request, so it
  // holds however the player got there — locked players preserved above
  // are already in newSlotByPlayer and therefore counted.
  const irLimit = Number(lineupSettings?.roster_slots?.ir ?? 0)
  const irCount = Object.values(newSlotByPlayer).filter((slot) => slot === 'ir').length
  if (irCount > irLimit) {
    const err = new Error(
      irLimit === 0
        ? 'This league has no IR slots'
        : `Only ${irLimit} player${irLimit === 1 ? '' : 's'} can be on IR — you have ${irCount}`,
    )
    err.status = 400
    throw err
  }

  // ACTIVE-ROSTER capacity — everything that is not IR.
  //
  // Starter slots and IR are capped above; this was not capped at all, which
  // is why a lineup save could do what addDropPlayer, submitWaiverClaim and
  // resolveIneligibleIr all refuse: put a manager over his roster limit.
  //
  // It binds on exactly one move, taking a player OFF IR. IR is excluded from
  // the cap (that is the whole point of the slot), so a player leaving it is
  // the only lineup change that grows the active roster — every other move
  // shuffles players already counted. resolveIneligibleIr has always demanded
  // a drop for this and says so ("must come off IR, but your roster is full");
  // reaching the same state through the lineup sheet simply bypassed it.
  //
  // `activeAfter > activeBefore` means a roster ALREADY over cap can still
  // save its lineup. A hard ceiling would brick those teams completely — they
  // could not even bench someone to get back under — so only moves that make
  // it worse are refused.
  const activeCap = Object.entries(lineupSettings?.roster_slots || {})
    .filter(([k]) => k !== 'ir')
    .reduce((sum, [, v]) => sum + (Number(v) || 0), 0)
  if (activeCap > 0) {
    const activeBefore = roster.filter((r) => r.slot !== 'ir').length
    const activeAfter = Object.values(newSlotByPlayer).filter((slot) => slot !== 'ir').length
    if (activeAfter > activeCap && activeAfter > activeBefore) {
      const err = new Error(
        `Your roster is full at ${activeCap} players — drop someone before taking a player off IR.`,
      )
      err.status = 400
      throw err
    }
  }

  // 6. Persist — one update per row that changed
  let updated = 0
  for (const r of roster) {
    const newSlot = newSlotByPlayer[r.player_id]
    if (newSlot !== r.slot) {
      const { error } = await supabase
        .from('fantasy_rosters')
        .update({ slot: newSlot })
        .eq('id', r.id)
      if (error) {
        logger.error({ error, rosterId: r.id }, 'Failed to update lineup slot')
      } else {
        updated++
      }
    }
  }

  if (skippedLocked.length) {
    logger.info({ leagueId, userId, skippedLocked }, 'Lineup save refused moves for locked players')
  }
  return { updated, locked_teams: [...lockedTeams], skipped_locked: skippedLocked }
}

/**
 * Commissioner override: set another user's current-week lineup on their behalf.
 * Used when a manager is unresponsive / on vacation / made a mistake and their
 * lineup needs correcting before the week's games play. Reuses setFantasyLineup's
 * validation + persist logic — the only differences are the auth check (must be
 * commissioner) and the audit/notify plumbing around it.
 */
export async function setFantasyLineupAsCommissioner(leagueId, commissionerUserId, targetUserId, slotAssignments) {
  if (commissionerUserId === targetUserId) {
    const err = new Error('Use the normal lineup editor for your own team')
    err.status = 400
    throw err
  }

  const { data: league } = await supabase
    .from('leagues')
    .select('id, name, commissioner_id')
    .eq('id', leagueId)
    .single()
  if (!league) {
    const err = new Error('League not found')
    err.status = 404
    throw err
  }
  if (league.commissioner_id !== commissionerUserId) {
    const err = new Error('Only the commissioner can force lineups')
    err.status = 403
    throw err
  }

  // Verify target has a roster in this league — otherwise setFantasyLineup would
  // throw its "you do not have a roster" error which reads wrong when the
  // commish is the caller.
  const { data: targetRosterCheck } = await supabase
    .from('fantasy_rosters')
    .select('id')
    .eq('league_id', leagueId)
    .eq('user_id', targetUserId)
    .limit(1)
  if (!targetRosterCheck?.length) {
    const err = new Error("That manager doesn't have a roster in this league")
    err.status = 404
    throw err
  }

  // Snapshot before state (player_id → slot) for the audit log.
  const { data: beforeRoster } = await supabase
    .from('fantasy_rosters')
    .select('player_id, slot, nfl_players(full_name)')
    .eq('league_id', leagueId)
    .eq('user_id', targetUserId)
  const beforeState = {}
  const nameByPlayer = {}
  for (const r of beforeRoster || []) {
    beforeState[r.player_id] = r.slot
    if (r.nfl_players?.full_name) nameByPlayer[r.player_id] = r.nfl_players.full_name
  }

  // Reuse the ordinary setter with targetUserId as the "userId" arg — its
  // internals validate + persist against whatever user id is passed, so this
  // is a clean composition rather than duplicating validation.
  const result = await setFantasyLineup(leagueId, targetUserId, slotAssignments)

  // Compute a plain-English change list for the audit log + notification.
  // Only slots that actually changed contribute.
  const afterState = {}
  for (const a of slotAssignments) afterState[a.player_id] = a.slot
  const changes = []
  for (const [pid, newSlot] of Object.entries(afterState)) {
    const oldSlot = beforeState[pid]
    if (oldSlot && oldSlot !== newSlot) {
      changes.push({ player_id: pid, name: nameByPlayer[pid] || 'A player', from: oldSlot, to: newSlot })
    }
  }

  // Audit log — durable record of every commish-forced lineup.
  try {
    await supabase.from('commissioner_audit_log').insert({
      league_id: leagueId,
      commissioner_id: commissionerUserId,
      target_user_id: targetUserId,
      action: 'force_lineup',
      details: { changes, changed_count: changes.length, week: 'current' },
      before_state: beforeState,
      after_state: afterState,
    })
  } catch (err) {
    logger.error({ err, leagueId, targetUserId }, 'commissioner_audit_log insert failed for force_lineup')
  }

  // Notify the affected manager. Best-effort — the lineup change is already
  // persisted, so a notification failure shouldn't roll back the action.
  try {
    const { createNotification } = await import('./notificationService.js')
    const summary = changes.length === 0
      ? "the commissioner reviewed your lineup but didn't change anything"
      : changes.length === 1
        ? `the commissioner moved ${changes[0].name} to ${changes[0].to.toUpperCase()}`
        : `the commissioner adjusted ${changes.length} slots on your lineup`
    await createNotification(
      targetUserId,
      'commissioner_lineup_forced',
      `${league.name}: ${summary}`,
      { leagueId, changed_count: changes.length, action: 'force_lineup' },
    )
  } catch (err) {
    logger.error({ err, leagueId, targetUserId }, 'Failed to notify user of forced lineup')
  }

  return { ...result, changed_count: changes.length }
}

/**
 * Save a pre-set lineup for a future week.
 * The weekly lineup is stored separately from fantasy_rosters and will be
 * applied (promoted) when the week becomes current or used directly at scoring time.
 */
export async function setFantasyWeeklyLineup(leagueId, userId, week, season, slotAssignments) {
  if (!Array.isArray(slotAssignments) || !slotAssignments.length) {
    const err = new Error('slotAssignments required')
    err.status = 400
    throw err
  }

  // Validate week is in the future
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('current_week')
    .eq('league_id', leagueId)
    .single()
  const currentWeek = settings?.current_week || 1
  if (week <= currentWeek) {
    const err = new Error('Weekly lineups can only be set for future weeks')
    err.status = 400
    throw err
  }

  // Get the user's current roster for ownership + position validation.
  // full_name + injury_status pulled so we can apply position overrides
  // and gate the IR slot on actual injury status (parallels setFantasyLineup).
  const { data: roster } = await supabase
    .from('fantasy_rosters')
    .select('id, player_id, slot, nfl_players(id, position, team, full_name, injury_status)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)

  if (!roster?.length) {
    const err = new Error('You do not have a roster in this league')
    err.status = 404
    throw err
  }

  const weeklySettings = await getFantasySettings(leagueId)
  const { starterKeys: STARTER_SLOTS_TRAD, slotPositions: SLOT_POSITIONS } = buildLineupValidationMaps(weeklySettings?.roster_slots)

  const overrides = await loadNflPositionOverrides()

  const rosterByPlayerId = {}
  for (const r of roster) rosterByPlayerId[r.player_id] = r
  const ineligibleIr = []

  // Validate each assignment
  for (const a of slotAssignments) {
    const r = rosterByPlayerId[a.player_id]
    if (!r) {
      const err = new Error(`Player ${a.player_id} is not on your roster`)
      err.status = 400
      throw err
    }
    const allowed = SLOT_POSITIONS[a.slot]
    if (!allowed) {
      const err = new Error(`Invalid slot: ${a.slot}`)
      err.status = 400
      throw err
    }
    // loadNflPositionOverrides returns { byNameTeam, byName, names } — indexing
    // the container itself by name is always undefined, which is what this did
    // until 2026-09-18. Every dual-position player silently failed slot
    // validation with his RAW position in the error ("Player LB cannot fill
    // slot dl1"), even though the pool advertised him as LB/DL.
    const effectivePosition = resolvePositionOverride(
      r.nfl_players?.full_name,
      r.nfl_players?.team,
      overrides,
    ) || r.nfl_players?.position
    if (!isPositionEligibleForSlot(effectivePosition, allowed)) {
      const err = new Error(`Player ${effectivePosition} cannot fill slot ${a.slot}`)
      err.status = 400
      throw err
    }
    if (a.slot === 'ir') {
      if (!isIrEligible(r.nfl_players?.injury_status)) {
        ineligibleIr.push(r.nfl_players?.full_name || 'Player')
      }
    }
  }

  // Reported together rather than one at a time. Throwing on the first meant
  // a manager with two healed players on IR moved one, hit the identical
  // error about the other, and had no way to learn that BOTH had to move in
  // the same save — the validator re-checks the whole slot map, not just the
  // rows being changed.
  if (ineligibleIr.length) {
    const one = ineligibleIr.length === 1
    const err = new Error(
      `${ineligibleIr.join(' and ')} ${one ? "isn't" : "aren't"} Out, IR or PUP and can't be on IR`,
    )
    err.status = 400
    throw err
  }

  // Validate no duplicate starter slots
  const starterCounts = {}
  for (const slot of STARTER_SLOTS_TRAD) starterCounts[slot] = 0
  for (const a of slotAssignments) {
    if (STARTER_SLOTS_TRAD.includes(a.slot)) starterCounts[a.slot]++
  }
  for (const [slot, count] of Object.entries(starterCounts)) {
    if (count > 1) {
      const err = new Error(`Multiple players assigned to ${slot}`)
      err.status = 400
      throw err
    }
  }

  // IR capacity. Starter slots were count-checked above and `ir` was not,
  // so a league with one IR slot happily took a second and third player —
  // the slot had an eligibility gate but no limit at all.
  const irLimit = Number(weeklySettings?.roster_slots?.ir ?? 0)
  const irCount = slotAssignments.filter((a) => a.slot === 'ir').length
  if (irCount > irLimit) {
    const err = new Error(
      irLimit === 0
        ? 'This league has no IR slots'
        : `Only ${irLimit} player${irLimit === 1 ? '' : 's'} can be on IR — you have ${irCount}`,
    )
    err.status = 400
    throw err
  }

  // Delete existing weekly lineup for this week, then insert new set
  await supabase
    .from('fantasy_weekly_lineups')
    .delete()
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('week', week)
    .eq('season', season)

  const rows = slotAssignments.map((a) => ({
    league_id: leagueId,
    user_id: userId,
    week,
    season,
    player_id: a.player_id,
    slot: a.slot,
  }))
  const { error } = await supabase.from('fantasy_weekly_lineups').insert(rows)
  if (error) {
    logger.error({ error }, 'Failed to save weekly lineup')
    const err = new Error('Failed to save weekly lineup')
    err.status = 500
    throw err
  }

  return { saved: rows.length }
}

/**
 * Fetch a pre-set weekly lineup for a future week.
 * Cross-checks against current roster to flag players no longer owned.
 */
export async function getFantasyWeeklyLineup(leagueId, userId, week, season) {
  const { data: rows } = await supabase
    .from('fantasy_weekly_lineups')
    .select('player_id, slot, nfl_players(id, full_name, position, team, headshot_url, injury_status)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('week', week)
    .eq('season', season)

  if (!rows?.length) return { roster: null, week, season }

  // Cross-check against current roster
  const { data: currentRoster } = await supabase
    .from('fantasy_rosters')
    .select('player_id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
  const ownedIds = new Set((currentRoster || []).map((r) => r.player_id))

  const roster = rows.map((r) => ({
    player_id: r.player_id,
    slot: r.slot,
    nfl_players: r.nfl_players,
    still_on_roster: ownedIds.has(r.player_id),
  }))

  return { roster, week, season }
}

/**
 * Promote a pre-set weekly lineup into fantasy_rosters when the week becomes current.
 * Called lazily on roster fetch. One-time per user per week.
 */
export async function promoteWeeklyLineup(leagueId, userId, currentWeek, season) {
  const { data: weeklyRows } = await supabase
    .from('fantasy_weekly_lineups')
    .select('player_id, slot')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('week', currentWeek)
    .eq('season', season)

  if (!weeklyRows?.length) return false

  // Get current roster to validate players are still owned
  const { data: roster } = await supabase
    .from('fantasy_rosters')
    .select('id, player_id, slot')
    .eq('league_id', leagueId)
    .eq('user_id', userId)

  if (!roster?.length) return false

  const rosterById = {}
  for (const r of roster) rosterById[r.player_id] = r

  // Apply weekly lineup slots to fantasy_rosters (only for players still on roster)
  let applied = 0
  for (const w of weeklyRows) {
    const r = rosterById[w.player_id]
    if (!r) continue // player no longer on roster
    if (r.slot === w.slot) continue // already correct
    await supabase
      .from('fantasy_rosters')
      .update({ slot: w.slot })
      .eq('id', r.id)
    applied++
  }

  // Clean up the weekly lineup rows
  await supabase
    .from('fantasy_weekly_lineups')
    .delete()
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('week', currentWeek)
    .eq('season', season)

  logger.info({ leagueId, userId, currentWeek, applied }, 'Promoted weekly lineup to roster')
  return true
}

/**
 * Add a free-agent player to a user's roster, optionally swapping out a player.
 *
 * Validates:
 *  - The added player isn't already on someone's roster in this league
 *  - The dropped player IS on the user's roster
 *  - The dropped player's team isn't currently locked (game in progress / done)
 *
 * The added player goes to the bench by default — user can move to a starter
 * slot via setFantasyLineup afterward.
 */
/**
 * Throws if any of the user's roster players currently sitting in the IR
 * slot is no longer injured (status not Out / IR / Injured Reserve).
 * Blocks transactions that would SPEND the extra roster spot an ineligible
 * IR player represents — adds, claims, trades. Drops are deliberately
 * allowed: they shrink the roster, so they can only move toward compliance,
 * and a manager with a full bench needs one to free the spot that lets him
 * activate the player. A lineup change resolves it outright.
 */
async function assertNoIneligibleIR(leagueId, userId) {
  const { data: irRows } = await supabase
    .from('fantasy_rosters')
    .select('player_id, nfl_players(full_name, injury_status)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('slot', 'ir')

  // Uses the SAME predicate as placement (isIrEligible). These were two
  // different lists: placement allowed PUP, this guard did not — so putting a
  // PUP player on IR was permitted and then immediately blocked every
  // transaction, with nothing explaining why.
  //
  // Names EVERY offender. Reporting one at a time sent managers round a loop:
  // move that player, hit the identical error about the next, with no way to
  // learn that they all had to move in a single save.
  const ineligible = (irRows || [])
    .filter((row) => !isIrEligible(row.nfl_players?.injury_status))
    .map((row) => row.nfl_players?.full_name || 'A player')

  if (ineligible.length) {
    const one = ineligible.length === 1
    const err = new Error(
      // Says what is blocked, AND points at the control that fixes it.
      //
      // "any roster moves" was wrong once drops were allowed, but the bigger
      // failure was that it never mentioned the Clear IR banner. A manager
      // hit this, went looking for a workaround, and messaged Nick — with
      // the one-click resolution sitting two inches up the same page. An
      // error that names the blocked action but not the remedy is a dead
      // end.
      `${ineligible.join(' and ')} ${one ? 'is' : 'are'} on IR but no longer eligible. `
      + `Tap "Clear IR" at the top of My Team to move ${one ? 'them' : 'all of them'} to your bench `
      + `— it will offer a drop if your bench is full. `
      + `Until then you can drop players, but not add, claim or trade.`,
    )
    err.status = 400
    err.ineligible_ir = true
    err.ineligible_ir_players = ineligible
    throw err
  }
}

/**
 * Clear ineligible players off IR, dropping one roster player if that would
 * put the manager over the active-roster cap.
 *
 * Exists because the obvious two-step is a deadlock: moving a healed player
 * off IR needs roster room, freeing roster room needs a drop, and drops are
 * blocked while an ineligible player sits on IR. Doing both in one call means
 * the roster is never in an illegal state and the manager never has to work
 * out the ordering.
 *
 * `dropPlayerId` may be one of the healed players themselves — a manager who
 * doesn't rate the returning player should be able to cut him rather than
 * somebody better.
 *
 * Deliberately does NOT call assertNoIneligibleIR: this is the operation that
 * resolves that state.
 */
export async function resolveIneligibleIr(leagueId, userId, dropPlayerId = null, activatePlayerId = null) {
  const settings = await getFantasySettings(leagueId)
  if (!settings) {
    const err = new Error('League settings not found')
    err.status = 404
    throw err
  }

  const { data: roster } = await supabase
    .from('fantasy_rosters')
    .select('id, player_id, slot, acquired_at, nfl_players(full_name, injury_status)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)

  // Two callers, one body.
  //
  // The Clear IR banner passes nothing and means "every healed player",
  // because an ineligible player blocks the manager's whole transaction
  // menu until he moves. The lineup sheet names ONE player and means him
  // specifically — and he may be perfectly IR-eligible, a manager simply
  // wanting a still-Out player on his bench. That case had no route to a
  // drop prompt at all: the banner never appears for an eligible player, so
  // the sheet just withheld the move and said nothing.
  const onIr = (roster || []).filter((r) => r.slot === 'ir')
  let targets
  if (activatePlayerId) {
    const row = onIr.find((r) => r.player_id === activatePlayerId)
    if (!row) {
      const err = new Error('That player is not on your IR')
      err.status = 400
      throw err
    }
    targets = [row]
  } else {
    targets = onIr.filter((r) => !isIrEligible(r.nfl_players?.injury_status))
  }
  if (!targets.length) return { moved: [], dropped: null }

  // Active-roster cap excludes IR, which is the whole point of the slot — so
  // every player coming off IR adds one to the active count.
  const rosterSlots = settings.roster_slots || {}
  const cap = Object.entries(rosterSlots)
    .filter(([k]) => k !== 'ir')
    .reduce((sum, [, v]) => sum + (Number(v) || 0), 0)
  const activeNow = (roster || []).filter((r) => r.slot !== 'ir').length
  const activeAfter = activeNow + targets.length

  if (activeAfter > cap && !dropPlayerId) {
    const names = targets.map((r) => r.nfl_players?.full_name || 'A player')
    const err = new Error(
      `${names.join(' and ')} must come off IR, but your roster is full. Choose a player to drop.`,
    )
    err.status = 400
    err.needs_drop = true
    err.ineligible_ir_players = names
    throw err
  }

  let droppedName = null
  if (dropPlayerId) {
    const dropRow = (roster || []).find((r) => r.player_id === dropPlayerId)
    if (!dropRow) {
      const err = new Error('That player is not on your roster')
      err.status = 400
      throw err
    }
    // A player whose game has kicked off can't be dropped — same rule the
    // ordinary drop path enforces.
    const lockedTeams = await getLockedTeamsForLeague(leagueId)
    const { data: dropPlayer } = await supabase
      .from('nfl_players')
      .select('full_name, team')
      .eq('id', dropPlayerId)
      .maybeSingle()
    if (lockedTeams.has(dropPlayer?.team)) {
      const err = new Error(`${dropPlayer?.full_name || 'That player'}'s game has already started — pick someone else`)
      err.status = 400
      throw err
    }

    const { error: dropErr, count: droppedCount } = await supabase
      .from('fantasy_rosters')
      .delete({ count: 'exact' })
      .eq('id', dropRow.id)
    if (dropErr) throw dropErr
    if ((droppedCount ?? 0) !== 1) {
      const err = new Error('Failed to drop the selected player — refresh and try again')
      err.status = 500
      throw err
    }
    await addToWaiverPool(leagueId, [dropPlayerId], 'dropped', { [dropPlayerId]: dropRow.acquired_at })
    droppedName = dropPlayer?.full_name || null
  }

  // Everything still on IR and ineligible moves to the bench. The dropped
  // player is already gone, so he's skipped.
  const toMove = targets.filter((r) => r.player_id !== dropPlayerId)
  for (const row of toMove) {
    await supabase.from('fantasy_rosters').update({ slot: 'bench' }).eq('id', row.id)
  }

  if (dropPlayerId) {
    await supabase.from('fantasy_transactions').insert([
      { league_id: leagueId, user_id: userId, type: 'drop', player_id: dropPlayerId },
    ])
  }

  logger.info(
    { leagueId, userId, moved: toMove.length, dropped: dropPlayerId || null },
    'Resolved ineligible IR players',
  )
  return {
    moved: toMove.map((r) => r.nfl_players?.full_name || 'A player'),
    dropped: droppedName,
  }
}

export async function addDropPlayer(leagueId, userId, addPlayerId, dropPlayerId) {
  if (!addPlayerId) {
    const err = new Error('add_player_id required')
    err.status = 400
    throw err
  }

  // Roster moves are gated on the draft actually being done. Before the
  // draft, everyone starts with an empty roster and pre-populating from
  // free agency would corrupt draft pool visibility + team fairness.
  // Salary-cap leagues have no draft so this guard doesn't apply to them.
  const gateSettings = await getFantasySettings(leagueId)
  if (gateSettings?.format !== 'salary_cap' && gateSettings?.draft_status !== 'completed') {
    const err = new Error("Can't add or drop players before the draft is completed")
    err.status = 400
    throw err
  }

  // Playoff elimination lock: a team can no longer add/drop once their
  // season is over — either they missed the playoffs entirely, or they
  // lost a playoff matchup with no consolation slot remaining. Only
  // applies to traditional fantasy (salary cap doesn't have this concept).
  if (gateSettings?.format !== 'salary_cap') {
    const { data: membership } = await supabase
      .from('league_members')
      .select('fantasy_eliminated_at')
      .eq('league_id', leagueId)
      .eq('user_id', userId)
      .maybeSingle()
    if (membership?.fantasy_eliminated_at) {
      const err = new Error('Your season is over — your roster is locked for the rest of the league.')
      err.status = 400
      throw err
    }
  }

  await assertNoIneligibleIR(leagueId, userId)

  // Verify the added player exists and is a valid NFL player
  const { data: addPlayer } = await supabase
    .from('nfl_players')
    .select('id, full_name, position, team, status')
    .eq('id', addPlayerId)
    .single()
  if (!addPlayer) {
    const err = new Error('Player not found')
    err.status = 404
    throw err
  }

  // Verify the player isn't already rostered in this league
  const { data: existing } = await supabase
    .from('fantasy_rosters')
    .select('id, user_id')
    .eq('league_id', leagueId)
    .eq('player_id', addPlayerId)
    .maybeSingle()
  if (existing) {
    const err = new Error('Player is already rostered in this league')
    err.status = 409
    throw err
  }

  // If dropping, verify ownership and lock state
  let dropRow = null
  if (dropPlayerId) {
    const { data: dropRoster } = await supabase
      .from('fantasy_rosters')
      .select('id, user_id, slot, acquired_at, nfl_players(team)')
      .eq('league_id', leagueId)
      .eq('player_id', dropPlayerId)
      .single()
    if (!dropRoster || dropRoster.user_id !== userId) {
      const err = new Error('You can only drop a player from your own roster')
      err.status = 403
      throw err
    }
    dropRow = dropRoster

    // A player whose game has started can still be dropped FROM THE BENCH.
    // Bench and IR don't score, so removing him can't change what the lineup
    // already earned — the same reasoning that lets a locked player move
    // between those two slots in setFantasyLineup.
    //
    // A STARTER is a hard no until the week is finalized. That is exactly the
    // path that cost a manager his matchup: dropping a started player after
    // his game retroactively removes points the lineup had already scored.
    //
    // And there is no way around it by benching him first — setFantasyLineup
    // refuses a locked starter's move to the bench for the same reason, so
    // the message must not suggest it.
    //
    // Yahoo permits the bench case, and managers arrive expecting it.
    const lockedTeams = await getLockedTeamsForLeague(leagueId)
    if (lockedTeams.has(dropRow.nfl_players?.team) && isStarterSlot(dropRow.slot)) {
      const err = new Error("Can't drop a starter whose game has already been played — his points are already in this week's score. You can drop him once the week finalizes.")
      err.status = 400
      throw err
    }
  }

  // Free-agent guard: the added player must NOT be on waivers. If they are,
  // the user must go through the waiver claim flow instead.
  const lockedSet = await getWaiverLockedPlayerIds(leagueId)
  if (lockedSet.has(addPlayerId)) {
    const err = new Error('This player is on waivers — submit a waiver claim instead')
    err.status = 400
    throw err
  }

  // Drop first (if applicable), then add to bench
  if (dropRow) {
    const { error: dropErr, count: droppedCount } = await supabase
      .from('fantasy_rosters')
      .delete({ count: 'exact' })
      .eq('id', dropRow.id)
    if (dropErr) {
      logger.error({ err: dropErr, leagueId, userId, dropPlayerId }, 'add-drop: delete failed')
      throw dropErr
    }
    if ((droppedCount ?? 0) !== 1) {
      logger.error({ leagueId, userId, dropPlayerId, droppedCount }, 'add-drop: expected to delete 1 row but did not')
      const err = new Error('Failed to drop the selected player — refresh and try again')
      err.status = 500
      throw err
    }
    // Dropped player goes onto waivers (or straight to FA per the pre-season /
    // just-added rules baked into addToWaiverPool).
    await addToWaiverPool(leagueId, [dropPlayerId], 'dropped', { [dropPlayerId]: dropRow.acquired_at })
  }
  const { error: insertErr } = await supabase
    .from('fantasy_rosters')
    .insert({
      league_id: leagueId,
      user_id: userId,
      player_id: addPlayerId,
      slot: 'bench',
      acquired_via: 'free_agent',
    })
  if (insertErr) {
    // Postgres unique violation = the (league_id, player_id) UNIQUE
    // constraint blocked us, meaning a second manager beat this user to
    // the add by milliseconds. Surface a friendly message instead of the
    // raw "duplicate key value violates unique constraint" text.
    if (insertErr.code === '23505') {
      const err = new Error(`${addPlayer.full_name} was just claimed by another manager`)
      err.status = 409
      throw err
    }
    logger.error({ insertErr, addPlayerId }, 'Failed to add player to roster')
    throw insertErr
  }

  // Log transactions
  const txns = [{ league_id: leagueId, user_id: userId, type: 'add', player_id: addPlayerId }]
  if (dropPlayerId) txns.push({ league_id: leagueId, user_id: userId, type: 'drop', player_id: dropPlayerId })
  await supabase.from('fantasy_transactions').insert(txns)

  return { added: addPlayer.full_name, dropped: dropPlayerId || null }
}

/**
 * Commissioner override: execute an add/drop on another manager's roster.
 * Composes on top of addDropPlayer — targetUserId flows through as the
 * roster owner. Adds audit logging + notification.
 */
export async function addDropPlayerAsCommissioner(leagueId, commissionerUserId, targetUserId, addPlayerId, dropPlayerId) {
  if (commissionerUserId === targetUserId) {
    const err = new Error('Use the normal add/drop for your own roster')
    err.status = 400
    throw err
  }

  const { data: league } = await supabase
    .from('leagues')
    .select('id, name, commissioner_id')
    .eq('id', leagueId)
    .single()
  if (!league) {
    const err = new Error('League not found')
    err.status = 404
    throw err
  }
  if (league.commissioner_id !== commissionerUserId) {
    const err = new Error('Only the commissioner can add/drop for another manager')
    err.status = 403
    throw err
  }

  // Names snapshot for the audit log + notification body — cheaper to grab
  // both here than to look them up again downstream.
  const [{ data: addPlayer }, { data: dropPlayer }] = await Promise.all([
    supabase.from('nfl_players').select('id, full_name, position, team').eq('id', addPlayerId).maybeSingle(),
    dropPlayerId
      ? supabase.from('nfl_players').select('id, full_name, position, team').eq('id', dropPlayerId).maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  let result
  try {
    result = await addDropPlayer(leagueId, targetUserId, addPlayerId, dropPlayerId)
  } catch (err) {
    // Reword the you-are-eliminated error so it doesn't read as if the
    // commissioner themselves is out. Everything else passes through.
    if (typeof err.message === 'string' && err.message.startsWith('Your season is over')) {
      const rewritten = new Error("That manager's season is over — their roster is locked for the rest of the league.")
      rewritten.status = 400
      throw rewritten
    }
    throw err
  }

  const addName = addPlayer?.full_name || 'a player'
  const dropName = dropPlayer?.full_name || null

  // Audit log
  try {
    await supabase.from('commissioner_audit_log').insert({
      league_id: leagueId,
      commissioner_id: commissionerUserId,
      target_user_id: targetUserId,
      action: 'add_drop',
      details: {
        added_player_id: addPlayerId,
        added_player_name: addName,
        dropped_player_id: dropPlayerId || null,
        dropped_player_name: dropName,
      },
    })
  } catch (err) {
    logger.error({ err, leagueId, targetUserId }, 'commissioner_audit_log insert failed for add_drop')
  }

  // Notify affected manager
  try {
    const { createNotification } = await import('./notificationService.js')
    const summary = dropName
      ? `the commissioner added ${addName} to your roster and dropped ${dropName}`
      : `the commissioner added ${addName} to your roster`
    await createNotification(
      targetUserId,
      'commissioner_add_drop',
      `${league.name}: ${summary}`,
      { leagueId, action: 'add_drop', addPlayerId, dropPlayerId },
    )
  } catch (err) {
    logger.error({ err, leagueId, targetUserId }, 'Failed to notify user of forced add/drop')
  }

  return result
}

/**
 * Drop a player from a user's roster without adding anyone in return.
 * Verifies ownership and game-start lock, deletes the roster row, and pushes
 * the player onto waivers until the next clearing.
 */
export async function dropRosterPlayer(leagueId, userId, playerId) {
  if (!playerId) {
    const err = new Error('player_id required')
    err.status = 400
    throw err
  }

  // Deliberately NOT gated on assertNoIneligibleIR.
  //
  // An ineligible IR player is effectively an extra roster spot, and the
  // guard exists to stop that spot being SPENT — on an add, a claim or a
  // trade. A drop is the opposite: it strictly reduces the roster, so it can
  // only move a manager toward compliance, never away from it.
  //
  // Blocking it made the state hard to escape. A manager with a full bench
  // has to drop someone to free the spot that lets him activate the IR
  // player, and the guard refused exactly that move — and refused dropping
  // the ineligible player himself, which is the most direct resolution there
  // is. Reported by a manager stuck at 6/6 bench with Tua on IR, unable to
  // drop Carson Wentz.
  //
  // Every path that could CONSUME the extra spot still checks:
  // addDropPlayer, submitWaiverClaim, proposeTrade, acceptTrade.
  const { data: row } = await supabase
    .from('fantasy_rosters')
    .select('id, user_id, slot, acquired_at, nfl_players(full_name, team)')
    .eq('league_id', leagueId)
    .eq('player_id', playerId)
    .maybeSingle()
  if (!row || row.user_id !== userId) {
    const err = new Error('You can only drop a player from your own roster')
    err.status = 403
    throw err
  }
  // A player whose game has started can still be dropped FROM THE BENCH.
  // Bench and IR don't score, so removing him can't change what the lineup
  // already earned — the same reasoning that lets a locked player move
  // between those two slots in setFantasyLineup.
  //
  // A STARTER is a hard no until the week is finalized. That is exactly the
  // path that cost a manager his matchup: dropping a started player after
  // his game retroactively removes points the lineup had already scored.
  //
  // And there is no way around it by benching him first — setFantasyLineup
  // refuses a locked starter's move to the bench for the same reason, so
  // the message must not suggest it.
  //
  // Yahoo permits the bench case, and managers arrive expecting it.
  const lockedTeams = await getLockedTeamsForLeague(leagueId)
  if (lockedTeams.has(row.nfl_players?.team) && isStarterSlot(row.slot)) {
    const err = new Error("Can't drop a starter whose game has already been played — his points are already in this week's score. You can drop him once the week finalizes.")
    err.status = 400
    throw err
  }
  const { error: delErr, count: deletedCount } = await supabase
    .from('fantasy_rosters')
    .delete({ count: 'exact' })
    .eq('id', row.id)
  if (delErr) {
    logger.error({ err: delErr, leagueId, userId, playerId }, 'drop: delete failed')
    throw delErr
  }
  if ((deletedCount ?? 0) !== 1) {
    logger.error({ leagueId, userId, playerId, deletedCount }, 'drop: expected to delete 1 row but did not')
    const err = new Error('Failed to drop the selected player — refresh and try again')
    err.status = 500
    throw err
  }
  await addToWaiverPool(leagueId, [playerId], 'dropped', { [playerId]: row.acquired_at })
  await supabase.from('fantasy_transactions').insert({ league_id: leagueId, user_id: userId, type: 'drop', player_id: playerId })
  return { dropped: row.nfl_players?.full_name || playerId }
}

function getDefaultSlot(position) {
  switch (position) {
    case 'QB': return 'qb'
    case 'RB': return 'bench' // Will be assigned properly during lineup setting
    case 'WR': return 'bench'
    case 'TE': return 'bench'
    case 'K': return 'k'
    case 'DEF': return 'def'
    default: return 'bench'
  }
}

/**
 * Generate weekly H2H matchups for the regular season.
 */
export async function generateMatchups(leagueId) {
  const settings = await getFantasySettings(leagueId)

  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)

  const userIds = (members || []).map((m) => m.user_id)
  const n = userIds.length

  if (n < 2) {
    const err = new Error('Need at least 2 teams for matchups')
    err.status = 400
    throw err
  }

  // Round-robin schedule generation
  const regularSeasonWeeks = (settings.playoff_start_week || 15) - 1
  const matchups = []

  // If odd number of teams, add a bye placeholder
  const teams = [...userIds]
  if (teams.length % 2 !== 0) teams.push(null) // bye

  const half = teams.length / 2

  for (let week = 1; week <= regularSeasonWeeks; week++) {
    const roundIdx = (week - 1) % (teams.length - 1)

    // Rotate teams (keep first team fixed)
    const rotated = [teams[0]]
    for (let i = 1; i < teams.length; i++) {
      const idx = ((i - 1 + roundIdx) % (teams.length - 1)) + 1
      rotated.push(teams[idx])
    }

    for (let i = 0; i < half; i++) {
      const home = rotated[i]
      const away = rotated[teams.length - 1 - i]
      if (home && away) {
        matchups.push({
          league_id: leagueId,
          week,
          home_user_id: home,
          away_user_id: away,
        })
      }
    }
  }

  const { error } = await supabase
    .from('fantasy_matchups')
    .insert(matchups)

  if (error) throw error

  logger.info({ leagueId, matchups: matchups.length, weeks: regularSeasonWeeks }, 'Matchups generated')
  return { matchups: matchups.length, weeks: regularSeasonWeeks }
}

// =====================================================================
// STAT CORRECTIONS
// =====================================================================

/**
 * Detect stat corrections by comparing pre-upsert vs post-upsert pts.
 *
 * Only called after a sync that ran outside the live game window — during
 * games, points naturally fluctuate and aren't "corrections."
 *
 * For each player whose half-PPR points changed by >= 0.1, notify every
 * roster owner (traditional starters + bench, salary cap rosters for the
 * affected week). Dedup on (player_id, week, season, old_pts → new_pts) so
 * the same correction never fires twice.
 */
const STAT_CORRECTION_THRESHOLD = 0.1

export async function detectAndNotifyStatCorrections(week, season, newRows, oldStatsByPlayer) {
  // Never notify about a season that isn't the live one.
  //
  // The traditional-fantasy ownership lookup below matches on player_id with
  // NO season filter — it finds whoever holds that player right now. So
  // re-syncing a past season would compute deltas against last year's stats
  // and then tell this year's owners their score changed. A 2025 correction
  // cannot affect a 2026 score, so that notification is always wrong.
  //
  // This blocks a 2025 backfill (needed because the original 2025 import
  // predates IDP support, leaving every defender with no stats) from firing
  // thousands of bogus push notifications at current managers.
  try {
    const { getCurrentNflWeek } = await import('./tdPassService.js')
    const { season: liveSeason } = await getCurrentNflWeek()
    if (liveSeason && season && Number(season) !== Number(liveSeason)) {
      logger.info({ season, liveSeason, week }, 'Skipping stat-correction notifications — not the live season')
      return 0
    }
  } catch (err) {
    // If we can't establish the live season, stay quiet rather than guess.
    // A missed correction notice is recoverable; a false one is not.
    logger.warn({ err, season, week }, 'Could not resolve live season — skipping correction notifications')
    return 0
  }

  // Only a FINAL game can produce a correction. While a game is in progress
  // every scoring play moves a player's total, and this compared old points
  // to new with no game-status check — so on 2026-09-09, with Patriots @
  // Seahawks live, managers got a "stat correction" push every time Jaxon
  // Smith-Njigba scored. Those were not corrections, they were points.
  //
  // Teams whose week-N game has finished are the only ones eligible. A real
  // correction lands hours or days later, always against a final game, so
  // nothing legitimate is lost by waiting for the whistle.
  // Scoped to THIS WEEK's games. The window used to be "any final game in the
  // trailing 21 days", which is a different question entirely: a team that
  // finished its week 2 game is inside a 21-day window for the whole of weeks
  // 3 and 4, so it stayed permanently eligible and the guard never actually
  // guarded anything. On 2026-10-04 the Colts and Commanders were mid-game in
  // London and owners got "stat correction" pushes for Tyler Warren and
  // Jacory Croskey-Merritt — live points, both teams qualifying on finals
  // from earlier weeks.
  const finalTeams = new Set()
  try {
    const { data: sportRow } = await supabase
      .from('sports').select('id').eq('key', 'americanfootball_nfl').single()

    // The week's bounds come from nfl_schedule, which is the only place that
    // knows which dates belong to which week.
    const { data: weekSchedule } = await supabase
      .from('nfl_schedule')
      .select('game_date')
      .eq('season', Number(season))
      .eq('week', Number(week))
      .not('game_date', 'is', null)
      .order('game_date', { ascending: true })

    if (!sportRow || !weekSchedule?.length) {
      logger.warn({ week, season }, 'No schedule for week — skipping correction notifications')
      return { detected: 0, notified: 0 }
    }

    // game_date is the ET calendar date while starts_at is UTC, so a Monday
    // night kickoff (00:15Z) lands on the NEXT UTC day. Closing the window at
    // the last game_date would drop that game and leave both its teams
    // permanently ineligible — the mirror of the bug above. Same +2 days the
    // DFS kickoff lock uses.
    const rangeStart = weekSchedule[0].game_date
    const rangeEnd = weekSchedule[weekSchedule.length - 1].game_date
    const rangeEndUtc = new Date(new Date(`${rangeEnd}T00:00:00Z`).getTime() + 2 * 86400000).toISOString()

    const { data: weekGames } = await supabase
      .from('games')
      .select('home_team, away_team, status')
      .eq('sport_id', sportRow.id)
      .eq('status', 'final')
      .gte('starts_at', `${rangeStart}T00:00:00Z`)
      .lt('starts_at', rangeEndUtc)

    for (const g of weekGames || []) {
      const h = NFL_FULL_TO_ABBR[g.home_team]
      const a = NFL_FULL_TO_ABBR[g.away_team]
      if (h) finalTeams.add(h)
      if (a) finalTeams.add(a)
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not resolve final games — skipping correction notifications')
    return { detected: 0, notified: 0 }
  }
  if (!finalTeams.size) return { detected: 0, notified: 0 }

  const changedIds = newRows.map((r) => r.player_id).filter(Boolean)
  const teamByPlayer = {}
  if (changedIds.length) {
    const players = await fetchAll(
      supabase.from('nfl_players').select('id, team').in('id', changedIds).order('id')
    )
    for (const pl of players || []) teamByPlayer[pl.id] = pl.team
  }

  const corrections = []
  for (const r of newRows) {
    const old = oldStatsByPlayer[r.player_id]
    if (!old) continue
    // Don't fire for first-time inserts (old row had no points yet)
    if (old.pts_half_ppr == null) continue
    // Mid-game scoring is not a correction.
    if (!finalTeams.has(teamByPlayer[r.player_id])) continue
    const oldPts = Number(old.pts_half_ppr) || 0
    const newPts = Number(r.pts_half_ppr) || 0
    if (Math.abs(newPts - oldPts) >= STAT_CORRECTION_THRESHOLD) {
      corrections.push({
        player_id: r.player_id,
        old_pts: Math.round(oldPts * 10) / 10,
        new_pts: Math.round(newPts * 10) / 10,
        delta: Math.round((newPts - oldPts) * 10) / 10,
      })
    }
  }

  if (!corrections.length) return { detected: 0, notified: 0 }

  // Find every fantasy league roster row containing any corrected player
  const playerIds = corrections.map((c) => c.player_id)
  const correctionByPlayer = {}
  for (const c of corrections) correctionByPlayer[c.player_id] = c

  // Player names for the notification copy
  const { data: playerInfo } = await supabase
    .from('nfl_players')
    .select('id, full_name')
    .in('id', playerIds)
  const nameById = {}
  for (const p of playerInfo || []) nameById[p.id] = p.full_name

  // Traditional fantasy rosters (any slot — bench too).
  // fetchAll: cross-league lookup for many corrected players easily
  // exceeds 1000 → owners in leagues past the cap never get told the
  // correction hit their score.
  const tradRows = await fetchAll(
    supabase
      .from('fantasy_rosters')
      .select('user_id, league_id, player_id, leagues(name, format)')
      .in('player_id', playerIds)
      .order('league_id')
  )

  // Salary cap rosters for this week
  const { data: dfsSlots } = await supabase
    .from('dfs_roster_slots')
    .select('player_id, dfs_rosters!inner(user_id, league_id, nfl_week, season, leagues(name))')
    .in('player_id', playerIds)
    .eq('dfs_rosters.nfl_week', week)
    .eq('dfs_rosters.season', season)

  const ownerships = []
  for (const r of tradRows) {
    if (r.leagues?.format !== 'fantasy') continue
    ownerships.push({
      user_id: r.user_id,
      league_id: r.league_id,
      league_name: r.leagues?.name || 'your league',
      player_id: r.player_id,
    })
  }
  for (const s of dfsSlots || []) {
    ownerships.push({
      user_id: s.dfs_rosters.user_id,
      league_id: s.dfs_rosters.league_id,
      league_name: s.dfs_rosters.leagues?.name || 'your league',
      player_id: s.player_id,
    })
  }

  if (!ownerships.length) return { detected: corrections.length, notified: 0 }

  // Dedup against existing stat-correction notifications already sent for the
  // same player/week/season/new_pts (so the same correction never fires twice).
  // fetchAll: stat-correction volume over 14 days easily exceeds 1000
  // once the season is deep — truncated dedup lets duplicates ship.
  const existingNotifs = await fetchAll(
    supabase
      .from('notifications')
      .select('user_id, metadata, id')
      .eq('type', 'fantasy_stat_correction')
      .gte('created_at', new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString())
      .order('id')
  )

  const sentSet = new Set()
  for (const n of existingNotifs) {
    const md = n.metadata || {}
    if (md.player_id && md.week === week && md.season === season && md.new_pts != null) {
      sentSet.add(`${n.user_id}|${md.player_id}|${md.week}|${md.season}|${md.new_pts}`)
    }
  }

  let notified = 0
  for (const own of ownerships) {
    const c = correctionByPlayer[own.player_id]
    const dedupKey = `${own.user_id}|${own.player_id}|${week}|${season}|${c.new_pts}`
    if (sentSet.has(dedupKey)) continue
    sentSet.add(dedupKey)
    const playerName = nameById[own.player_id] || 'A player'
    const direction = c.delta > 0 ? 'gained' : 'lost'
    const absDelta = Math.abs(c.delta).toFixed(1)
    try {
      const { createNotification } = await import('./notificationService.js')
      await createNotification(own.user_id, 'fantasy_stat_correction',
        `${playerName} stat correction in ${own.league_name}: ${direction} ${absDelta} pts (now ${c.new_pts}).`,
        {
          leagueId: own.league_id,
          player_id: own.player_id,
          week,
          season,
          old_pts: c.old_pts,
          new_pts: c.new_pts,
          delta: c.delta,
        })
      notified++
    } catch (err) {
      logger.error({ err, ownership: own }, 'Failed to send stat correction notification')
    }
  }

  logger.info({ detected: corrections.length, notified, week, season }, 'Stat corrections processed')
  return { detected: corrections.length, notified }
}

// =====================================================================
// PLAYER DETAIL
// =====================================================================

// In-memory cache for ESPN player news (espn_id → { fetchedAt, items })
const PLAYER_NEWS_CACHE = new Map()
const PLAYER_NEWS_TTL_MS = 30 * 60 * 1000 // 30 minutes

async function fetchEspnPlayerNews(espnId) {
  if (!espnId) return []
  const cached = PLAYER_NEWS_CACHE.get(espnId)
  if (cached && Date.now() - cached.fetchedAt < PLAYER_NEWS_TTL_MS) {
    return cached.items
  }
  try {
    const res = await fetch(`https://site.api.espn.com/apis/common/v3/sports/football/nfl/athletes/${espnId}/news`)
    if (!res.ok) {
      logger.warn({ espnId, status: res.status }, 'ESPN player news fetch failed')
      return []
    }
    const data = await res.json()
    const items = (data.articles || []).slice(0, 15).map((a) => ({
      headline: a.headline || a.shortHeadline || null,
      description: a.description || null,
      type: a.type || null,
      published: a.published || null,
      images: (a.images || [])
        .filter((img) => img.url)
        .slice(0, 1)
        .map((img) => ({ url: img.url, alt: img.alt || null })),
    })).filter((a) => a.headline)
    PLAYER_NEWS_CACHE.set(espnId, { fetchedAt: Date.now(), items })
    return items
  } catch (err) {
    logger.error({ err, espnId }, 'Failed to fetch ESPN player news')
    return []
  }
}

/**
 * Get a player's full detail for a fantasy league context:
 *   - profile (name, position, team, headshot, injury_status)
 *   - per-week stats this season (for the previous-games table)
 *   - current/most-recent week's stats expanded for the live stat line
 *
 * Per-week pts uses the league's scoring format. The 'current' week is
 * determined by Sleeper's NFL state when called.
 */
export async function getPlayerDetail(leagueId, playerId) {
  const settings = await getFantasySettings(leagueId)
  const leagueRules = settings?.scoring_rules || buildScoringRulesFromPreset(settings?.scoring_format)
  const season = settings?.season || new Date().getUTCFullYear()

  const { data: player } = await supabase
    .from('nfl_players')
    .select('id, full_name, position, team, headshot_url, injury_status, injury_body_part, age, years_exp, college, height, weight, number, espn_id, projected_pts_half_ppr, bye_week')
    .eq('id', playerId)
    .single()

  if (!player) {
    const err = new Error('Player not found')
    err.status = 404
    throw err
  }

  // Same override overlay as getDraftPlayerDetail — see the note there.
  applyNflPositionOverride(player, await cached('nflPositionOverrides', OVERRIDES_TTL_MS, () => loadNflPositionOverrides()))

  const { data: weeks } = await supabase
    .from('nfl_player_stats')
    .select(`week, season, ${SCORING_STAT_COLUMNS}, off_snp, def_snp, tm_off_snp, tm_def_snp`)
    .eq('player_id', playerId)
    .eq('season', season)
    .order('week', { ascending: true })

  // Full season's nfl_schedule for this player's team — drives the opponent
  // column on the modal's weekly table AND lets us emit upcoming weeks
  // (schedule rows with no matching stats row yet) so users see who their
  // player will face later in the year, not just what already happened.
  // Empty when the player has no team (free agent / retired) or when the
  // season's schedule hasn't been synced yet.
  const scheduleByWeek = {}
  if (player.team) {
    const { data: schedRows } = await supabase
      .from('nfl_schedule')
      .select('week, home_team, away_team')
      .eq('season', season)
      .or(`home_team.eq.${player.team},away_team.eq.${player.team}`)
    for (const s of schedRows || []) {
      const isHome = s.home_team === player.team
      scheduleByWeek[s.week] = {
        opponent: isHome ? s.away_team : s.home_team,
        is_home: isHome,
      }
    }
  }

  // Apply this league's scoring rules to each week, so the per-week pts the
  // user sees in the modal exactly match what their team would have scored.
  const playedWeeks = (weeks || []).map((w) => {
    const sched = scheduleByWeek[w.week] || {}
    return {
      week: w.week,
      played: true,
      opponent: sched.opponent || null,
      is_home: sched.is_home ?? null,
      pts: applyScoringRules(w, leagueRules),
      // Share of his team's snaps THAT WEEK — per-week here, unlike the pool
      // list's season figure, because the question this table answers is
      // "what happened in week 6", and a season average would flatten exactly
      // the change in role someone opens a game log to find.
      //
      // null when unreported, never 0: weeks before snap capture began have
      // none, and 0% would claim he never took the field. Offence and defence
      // stay separate — a safety on every defensive snap is 100%, not half
      // that against a combined total.
      snap_pct: (() => {
        const off = w.tm_off_snp > 0 && w.off_snp != null ? w.off_snp / w.tm_off_snp : null
        const def = w.tm_def_snp > 0 && w.def_snp != null ? w.def_snp / w.tm_def_snp : null
        const share = off == null ? def : def == null ? off : Math.max(off, def)
        return share == null ? null : Math.round(share * 100)
      })(),
      pass_att: w.pass_att || 0,
      pass_cmp: w.pass_cmp || 0,
      pass_yd: Number(w.pass_yd) || 0,
      pass_td: w.pass_td || 0,
      pass_int: w.pass_int || 0,
      rush_att: w.rush_att || 0,
      rush_yd: Number(w.rush_yd) || 0,
      rush_td: w.rush_td || 0,
      rec_tgt: w.rec_tgt || 0,
      rec: w.rec || 0,
      rec_yd: Number(w.rec_yd) || 0,
      rec_td: w.rec_td || 0,
      fum_lost: w.fum_lost || 0,
      fgm: (w.fgm_0_39 || 0) + (w.fgm_40_49 || 0) + (w.fgm_50_plus || 0),
      fgm_50_plus: w.fgm_50_plus || 0,
      // Misses, combined for the weekly table and kept per-range for the
      // narrative, which names the range because the penalty differs by it.
      fgmiss: (w.fgmiss_0_39 || 0) + (w.fgmiss_40_49 || 0) + (w.fgmiss_50_plus || 0),
      fgmiss_0_39: w.fgmiss_0_39 || 0,
      fgmiss_40_49: w.fgmiss_40_49 || 0,
      fgmiss_50_plus: w.fgmiss_50_plus || 0,
      // Return yardage, now that it scores.
      kr_yd: Number(w.kr_yd) || 0,
      pr_yd: Number(w.pr_yd) || 0,
      idp_int_ret_yd: Number(w.idp_int_ret_yd) || 0,
      xpm: w.xpm || 0,
      def_td: w.def_td || 0,
      def_int: w.def_int || 0,
      def_sack: Number(w.def_sack) || 0,
      def_fum_rec: w.def_fum_rec || 0,
      def_safety: w.def_safety || 0,
      def_pts_allowed: w.def_pts_allowed,
      // IDP. The modal has had per-position IDP columns and an
      // idpNarrativeParts() builder all along — they rendered blank because
      // the week rows only ever carried def_* (team defense), never the
      // individual fields. Same shape as every other bug tonight: the UI was
      // ready, the payload silently wasn't.
      idp_tkl_solo: w.idp_tkl_solo || 0,
      idp_tkl_ast: w.idp_tkl_ast || 0,
      idp_tkl_loss: w.idp_tkl_loss || 0,
      idp_sack: Number(w.idp_sack) || 0,
      idp_int: w.idp_int || 0,
      idp_pass_def: w.idp_pass_def || 0,
      idp_qb_hit: w.idp_qb_hit || 0,
      idp_ff: w.idp_ff || 0,
      idp_fum_rec: w.idp_fum_rec || 0,
    }
  })

  // Upcoming weeks: any schedule row beyond the latest played week, with
  // no stat fields populated. Drives the "future games" rows in the
  // modal's weekly table.
  const playedWeekSet = new Set(playedWeeks.map((w) => w.week))

  // A week is UPCOMING because it hasn't happened, not because this player
  // has no stat row for it. Those are different things, and conflating them
  // put a forward-looking projection on games already in the books.
  //
  // Kendre Miller is the Saints' RB3. He was active in week 2 and simply
  // never touched the ball, so Sleeper wrote no row — and his modal showed
  // an italic "4.4" for a game played three days earlier, reading as though
  // the week were still ahead of him. Anyone deep on a depth chart hits this.
  // Named leagueWeek, not currentWeek — there is already a `currentWeek` in
  // this scope further down meaning "the player's most recent stat row",
  // which is a different thing entirely.
  const leagueWeek = settings?.current_week ?? null
  const isPastWeek = (wk) => leagueWeek != null && wk < leagueWeek

  const upcomingWeeks = []
  for (const wkStr of Object.keys(scheduleByWeek)) {
    const wk = Number(wkStr)
    if (playedWeekSet.has(wk)) continue
    const sched = scheduleByWeek[wk]
    upcomingWeeks.push({
      week: wk,
      played: false,
      // Past with no stat line: the game happened and he produced nothing.
      // The modal uses this to withhold the projection, so the row reads as
      // a blank past week rather than a forecast.
      is_past: isPastWeek(wk),
      opponent: sched.opponent || null,
      is_home: sched.is_home ?? null,
      pts: null,
    })
  }

  // Forward-looking projections for upcoming weeks. The modal renders
  // these in italic gray under the pts column. For IDP defenders we
  // compute via applyScoringRules over raw idp_* stat projections so
  // the numbers aren't ~0 in IDP leagues. Custom kicker / bonus rules
  // for offense are NOT projection-aware yet.
  if (upcomingWeeks.length) {
    const projCol = settings?.scoring_format === 'ppr' ? 'pts_ppr'
      : settings?.scoring_format === 'standard' ? 'pts_std'
      : 'pts_half_ppr'
    const { data: projRows } = await supabase
      .from('nfl_player_projections')
      .select(`week, ${projCol}, idp_sack, idp_int, idp_tkl_solo, idp_tkl_ast, idp_tkl_loss, idp_pass_def, idp_qb_hit, idp_ff, idp_fum_rec, idp_int_ret_yd, pr, pr_yd, pr_td`)
      .eq('player_id', playerId)
      .eq('season', season)
      .in('week', upcomingWeeks.map((w) => w.week))
    const projByWeek = {}
    for (const r of projRows || []) projByWeek[r.week] = r

    // Zero out the weeks a designation already tells us he cannot play.
    //
    // Alec Pierce is on IR. His CURRENT-week projection correctly read 0,
    // but the weekly table still forecast 12.8, 9.3, 7.2 for weeks he is
    // ineligible for — a number the roster row and the table disagreed on.
    //
    // Counted in GAMES, from the next one on his calendar:
    //   IR   4 — the NFL minimum before a player on injured reserve may be
    //            activated, so it is the floor regardless of the injury.
    //   Out  1 — a weekly game-status designation; it rules out that game
    //            and says nothing about the one after it.
    //
    // Questionable and Doubtful are deliberately absent. Those are
    // probabilities, not rulings, and plenty of Questionable players start.
    //
    // KNOWN IMPRECISION: we store no IR placement date, so the four games
    // are counted from NOW rather than from when he landed there. A player
    // three weeks into an IR stint therefore shows a zero or two he might
    // actually play. That errs toward under-promising, which is the right
    // direction — the alternative was forecasting double digits for someone
    // who is not on the roster. Inferring the start from trailing 0-point
    // weeks was considered and rejected: a healthy deep-bench player with
    // three quiet games would have his window silently shortened.
    const MISSED_GAMES_BY_INJURY_STATUS = { IR: 4, Out: 1 }
    const missedGames = MISSED_GAMES_BY_INJURY_STATUS[player.injury_status] || 0
    const unavailableWeeks = new Set(
      missedGames
        ? upcomingWeeks
            .filter((w) => !w.is_past)
            .sort((a, b) => a.week - b.week)
            .slice(0, missedGames)
            .map((w) => w.week)
        : [],
    )

    for (const w of upcomingWeeks) {
      // Never project a week that has already been played.
      if (w.is_past) continue
      if (unavailableWeeks.has(w.week)) {
        w.projected_pts = 0
        continue
      }
      const computed = computeIdpAwareProjection(projByWeek[w.week], player.position, projCol, leagueRules)
      if (computed != null) w.projected_pts = Math.round(computed * 10) / 10
    }
  }

  // Bye week — emit a dedicated row so the full season's calendar shows
  // continuously in the modal table. nfl_players.bye_week is the week
  // number for the team's bye. We only emit it if it's not already a
  // played or upcoming week (defensive).
  const allKnownWeeks = new Set([...playedWeekSet, ...upcomingWeeks.map((w) => w.week)])
  if (player.bye_week && !allKnownWeeks.has(player.bye_week)) {
    upcomingWeeks.push({
      week: player.bye_week,
      played: false,
      opponent: null,    // null + on_bye = BYE label client-side
      is_home: null,
      on_bye: true,
      pts: null,
    })
  }

  // Merged, week-sorted timeline of played + upcoming + bye. Client
  // distinguishes by the `played` flag — no separate "Previous" /
  // "Upcoming" headers since empty stat cells are self-explanatory.
  const weeklyStats = [...playedWeeks, ...upcomingWeeks].sort((a, b) => a.week - b.week)

  const totalPts = playedWeeks.reduce((sum, w) => sum + w.pts, 0)
  const gamesPlayed = playedWeeks.length
  const avgPts = gamesPlayed > 0 ? totalPts / gamesPlayed : 0

  // Determine "current" week — most recent stat row, else fall back to season-high week
  const currentWeek = playedWeeks.length ? playedWeeks[playedWeeks.length - 1] : null

  // Look up the richer ESPN injury detail (body part + short comment) from
  // the team_intel table populated by the syncInjuries cron.
  let injuryDetail = null
  if (player.team) {
    // ESPN team_intel uses team_name as the full team display name. Sleeper
    // gives us the abbreviation, so we have to look up by the player's full
    // name across the team's injuries array.
    const { data: intelRows } = await supabase
      .from('team_intel')
      .select('team_name, injuries')
      .eq('sport_key', 'americanfootball_nfl')
    for (const row of intelRows || []) {
      const match = (row.injuries || []).find((i) => i.name === player.full_name)
      if (match) {
        injuryDetail = {
          status: match.status || player.injury_status,
          detail: match.detail || null,
          body_part: player.injury_body_part || null,
        }
        break
      }
    }
  }
  // Fall back to the Sleeper-provided fields if ESPN didn't have a match
  if (!injuryDetail && (player.injury_status || player.injury_body_part)) {
    injuryDetail = {
      status: player.injury_status,
      detail: null,
      body_part: player.injury_body_part || null,
    }
  }

  // Position rank — rank this player among all players at the same position
  // based on total fantasy points using this league's scoring rules
  let positionRank = null
  if (player.position && gamesPlayed > 0) {
    try {
      const { data: posPlayers } = await supabase
        .from('nfl_players')
        .select('id')
        .eq('position', player.position)
        .not('team', 'is', null)
      const posPlayerIds = (posPlayers || []).map((p) => p.id)
      if (posPlayerIds.length) {
        // fetchAll: position pool × 18 weeks quickly exceeds 1000
        // (e.g. QBs ≈ 100 × 18 = 1800). Truncation silently distorts
        // the position-rank shown in the player-detail modal.
        const posStats = await fetchAll(
          supabase
            .from('nfl_player_stats')
            .select(`player_id, ${SCORING_STAT_COLUMNS}`)
            .eq('season', season)
            .in('player_id', posPlayerIds)
            .order('player_id')
        )
        const totals = {}
        for (const st of posStats) {
          totals[st.player_id] = (totals[st.player_id] || 0) + applyScoringRules(st, leagueRules)
        }
        const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1])
        const idx = sorted.findIndex(([pid]) => pid === playerId)
        if (idx >= 0) positionRank = idx + 1
      }
    } catch (err) {
      // non-critical, skip
    }
  }

  // ESPN player news (commentary, recaps, analysis, fantasy notes)
  const news = await fetchEspnPlayerNews(player.espn_id)

  return {
    player: {
      id: player.id,
      full_name: player.full_name,
      position: player.position,
      team: player.team,
      headshot_url: player.headshot_url,
      injury_status: player.injury_status,
      injury_body_part: player.injury_body_part,
      age: player.age,
      years_exp: player.years_exp,
      college: player.college,
      height: player.height,
      weight: player.weight,
      number: player.number,
      projected_pts_half_ppr: player.projected_pts_half_ppr,
    },
    season_summary: {
      season,
      games_played: gamesPlayed,
      total_pts: Math.round(totalPts * 10) / 10,
      avg_pts: Math.round(avgPts * 10) / 10,
      position_rank: positionRank,
    },
    current_week: currentWeek,
    weekly_stats: weeklyStats,
    injury_detail: injuryDetail,
    news,
  }
}

// =====================================================================
// WAIVERS
// =====================================================================

/**
 * Compute the next waiver clearing time: the upcoming Wednesday at 3:00 AM ET.
 * (Matches the scheduler.js cron, which runs in America/New_York.) Returns a Date.
 *
 * Must be DST-aware: 3:00 AM ET = 07:00 UTC during EST, 08:00 UTC during EDT.
 * Most of the NFL season runs in EDT, so a fixed 08:00 UTC was an hour late
 * during EDT — players stayed waiver-locked for an hour after the cron had
 * already cleared their claims.
 */
export function nextWaiverClearTime(from = new Date()) {
  // Build a "next Wednesday 03:00 in NY" by walking days in NY local time and
  // converting back to UTC via the timezone offset Intl reports for that day.
  const tzOffsetMinutesAt = (utcDate) => {
    // Returns the offset (minutes) to ADD to UTC to get NY local time.
    // e.g. EDT = -240, EST = -300.
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    }).formatToParts(utcDate)
    const get = (t) => Number(parts.find((p) => p.type === t).value)
    const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') === 24 ? 0 : get('hour'), get('minute'), get('second'))
    return (local - utcDate.getTime()) / 60000
  }

  // Find the next Wednesday (in NY time) at 03:00.
  for (let i = 0; i < 8; i++) {
    const probe = new Date(from.getTime() + i * 24 * 60 * 60 * 1000)
    const nyParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(probe)
    const weekday = nyParts.find((p) => p.type === 'weekday').value
    if (weekday !== 'Wed') continue
    const y = Number(nyParts.find((p) => p.type === 'year').value)
    const m = Number(nyParts.find((p) => p.type === 'month').value)
    const d = Number(nyParts.find((p) => p.type === 'day').value)
    // Construct that NY-local Wed 03:00 as UTC, then correct by NY offset.
    const guessUtc = new Date(Date.UTC(y, m - 1, d, 3, 0, 0))
    const offsetMin = tzOffsetMinutesAt(guessUtc)
    const target = new Date(guessUtc.getTime() - offsetMin * 60000)
    if (target.getTime() > from.getTime()) return target
  }
  // Fallback (shouldn't happen): one week out at 08:00 UTC
  const fallback = new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000)
  fallback.setUTCHours(8, 0, 0, 0)
  return fallback
}

// True when `date` falls in the "weekly waiver" window — Sunday morning ET
// through Wednesday 3 AM ET. Drops landing in this window get held until the
// next Wednesday 3 AM ET clearing rather than the 24h rolling window, so the
// post-game scramble for Sunday/Monday-game players resolves on the standard
// fantasy weekly event.
function isInWeeklyWaiverWindow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    hour12: false,
  }).formatToParts(date)
  const weekday = parts.find((p) => p.type === 'weekday').value
  const hourStr = parts.find((p) => p.type === 'hour').value
  const hour = hourStr === '24' ? 0 : Number(hourStr)
  if (weekday === 'Sun' || weekday === 'Mon' || weekday === 'Tue') return true
  if (weekday === 'Wed' && hour < 3) return true
  return false
}

// Decide when a freshly-dropped player should clear waivers. Sunday-through-
// Tuesday drops snap to Wednesday 3 AM ET (the weekly clearing event). Drops
// outside that window use a 24h rolling clearance so Thursday/Wednesday-game
// players can clear before kickoff.
function calculateDropClearsAt(dropTime = new Date()) {
  if (isInWeeklyWaiverWindow(dropTime)) {
    return nextWaiverClearTime(dropTime)
  }
  return new Date(dropTime.getTime() + 24 * 60 * 60 * 1000)
}

// Full-team-name → Sleeper team abbreviation. The games table (Odds API)
// uses full names while nfl_schedule + nfl_players (Sleeper) use these
// abbreviations — this map bridges them so kickoff-time lockdown can lift
// precise starts_at from games and report the team in the format the rest
// of fantasy already speaks.
export const NFL_FULL_TO_ABBR = {
  'Arizona Cardinals': 'ARI', 'Atlanta Falcons': 'ATL', 'Baltimore Ravens': 'BAL',
  'Buffalo Bills': 'BUF', 'Carolina Panthers': 'CAR', 'Chicago Bears': 'CHI',
  'Cincinnati Bengals': 'CIN', 'Cleveland Browns': 'CLE', 'Dallas Cowboys': 'DAL',
  'Denver Broncos': 'DEN', 'Detroit Lions': 'DET', 'Green Bay Packers': 'GB',
  'Houston Texans': 'HOU', 'Indianapolis Colts': 'IND', 'Jacksonville Jaguars': 'JAX',
  'Kansas City Chiefs': 'KC', 'Las Vegas Raiders': 'LV', 'Los Angeles Chargers': 'LAC',
  'Los Angeles Rams': 'LAR', 'Miami Dolphins': 'MIA', 'Minnesota Vikings': 'MIN',
  'New England Patriots': 'NE', 'New Orleans Saints': 'NO', 'New York Giants': 'NYG',
  'New York Jets': 'NYJ', 'Philadelphia Eagles': 'PHI', 'Pittsburgh Steelers': 'PIT',
  'San Francisco 49ers': 'SF', 'Seattle Seahawks': 'SEA', 'Tampa Bay Buccaneers': 'TB',
  'Tennessee Titans': 'TEN', 'Washington Commanders': 'WAS',
}

/**
 * Set of NFL team abbreviations whose current-week game has already kicked off.
 * Replaces the older "lock by game_date <= today" pattern which (a) locked the
 * entire game day starting at midnight ET — ~20 hours pre-kickoff for Thursday
 * night, ~13 hours pre-kickoff for late Sunday games — and (b) would have
 * unioned every past week's games by mid-season, locking all 32 teams forever.
 *
 * New behavior: scoped to the league's current_week, lifts kickoff timestamps
 * from the `games` table (populated by The Odds API with precise starts_at),
 * locks only teams whose actual kickoff has passed. Falls back to the old
 * game_date-based lock if no games row is found (data sync gap) so we never
 * UNDER-lock — better to err on the side of locking too eagerly than letting
 * a user move a player whose game has actually started.
 */
export async function getLockedTeamsForLeague(leagueId) {
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('season, current_week')
    .eq('league_id', leagueId)
    .single()
  const season = settings?.season || new Date().getUTCFullYear()
  const week = settings?.current_week || 1

  // Current-week schedule rows (date + teams) from Sleeper-sourced nfl_schedule
  const { data: weekRows } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date')
    .eq('season', season)
    .eq('week', week)

  if (!weekRows?.length) return new Set()

  // Look up the precise kickoff timestamps from the `games` table for this
  // week's date range. Odds API gives us hour-level accuracy that Sleeper
  // doesn't expose at the schedule endpoint.
  const dates = [...new Set(weekRows.map((r) => r.game_date).filter(Boolean))].sort()
  if (!dates.length) return new Set()
  const minDate = dates[0]
  const maxDate = dates[dates.length - 1]
  // game_date is an ET CALENDAR date; starts_at is a UTC instant. A kickoff
  // after 8 PM ET lands on the NEXT UTC day, so `${maxDate}T23:59:59Z` cut
  // off the week's last game -- Monday night carries game_date 2026-09-14
  // but starts 2026-09-15T00:15Z.
  //
  // The `game_date < today ET` fallback below caught these a day later, so
  // the hole was open only DURING the Monday night game -- exactly when it
  // mattered: a manager could bench a QB mid-game and drop his points.
  // Same fix in tdPassService.getLockedTeamSet and searchAvailablePlayers.
  const maxPlusOne = new Date(`${maxDate}T00:00:00Z`)
  maxPlusOne.setUTCDate(maxPlusOne.getUTCDate() + 1)
  const upperBound = `${maxPlusOne.toISOString().slice(0, 10)}T23:59:59Z`
  const { data: nflSport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()

  const locked = new Set()
  const nowIso = new Date().toISOString()
  if (nflSport?.id) {
    const { data: kickedOff } = await supabase
      .from('games')
      .select('home_team, away_team, starts_at')
      .eq('sport_id', nflSport.id)
      .gte('starts_at', `${minDate}T00:00:00Z`)
      .lt('starts_at', upperBound)
      .lte('starts_at', nowIso)
    for (const g of kickedOff || []) {
      const homeAbbr = NFL_FULL_TO_ABBR[g.home_team]
      const awayAbbr = NFL_FULL_TO_ABBR[g.away_team]
      if (homeAbbr) locked.add(homeAbbr)
      if (awayAbbr) locked.add(awayAbbr)
    }
  }

  // Fallback: any week-row whose game_date is strictly BEFORE today ET is
  // unambiguously past kickoff (we'd never have a current-day game show as
  // past in this branch). This covers data gaps where the games table is
  // missing rows that nfl_schedule has. Doesn't apply to today's date, which
  // depends on the kickoff-time check above.
  const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  for (const g of weekRows) {
    if (g.game_date && g.game_date < todayET) {
      if (g.home_team) locked.add(g.home_team)
      if (g.away_team) locked.add(g.away_team)
    }
  }

  return locked
}

/**
 * Returns the set of player_ids currently waiver-locked for the league.
 * A player is waiver-locked if either (a) they sit in fantasy_waiver_pool at
 * all, or (b) their NFL team's current-week game has already started.
 *
 * Note (a) is presence, NOT clears_at > now. It used to be the latter, which
 * meant a mid-week drop stopped being locked the instant its 24h elapsed and
 * became a first-come-first-served add — whoever happened to be looking won,
 * and any pending claims on that player sat until Wednesday and then failed
 * with "Player no longer available". Claims are supposed to be a priority
 * contest, so the player now stays locked until the waiver processor has
 * actually resolved the claims against them and deleted the row (runs every
 * 15 minutes, so at most a short wait past clears_at).
 */
// How far past clears_at a pool row keeps locking its player. Normally the
// processor sweeps the row within 15 minutes of clearing, so this never comes
// into play. It matters only if that job stops running: presence-based locking
// is not self-healing the way the old clears_at > now test was, and without a
// valve a dead cron would leave every dropped player permanently unaddable.
// Six hours is long enough that it can't be hit while the job is healthy, and
// short enough that a real outage degrades to the old free-agent behaviour
// instead of freezing the waiver wire.
const WAIVER_LOCK_GRACE_MS = 6 * 60 * 60 * 1000


// A played player sits on waivers for two days -- EXCEPT that the Sunday and
// Monday games all clear together at the Wednesday 3 AM batch instead.
//
// Nick's rule, and it matches how the week actually works: Thursday night's
// players have to be addable again before the Sunday slate, or a whole game's
// worth of players is frozen out of the week everyone actually plays. The
// weekend's players have no such pressure -- the next thing that happens to
// them is the batch.
const WAIVER_HOLD_MS = 48 * 60 * 60 * 1000

/** Short weekday name in ET, e.g. 'Thu'. */
function etWeekday(date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(date)
}

/**
 * When a team's players come OFF waivers, given their kickoff.
 *
 *   Thu / Fri / Sat kickoff -> kickoff + 48 h (so Thursday night clears Saturday)
 *   Sun / Mon kickoff       -> the next Wednesday 3 AM ET batch
 */
function waiverClearAtForKickoff(kickoffMs) {
  const d = new Date(kickoffMs)
  const day = etWeekday(d)
  if (day === 'Thu' || day === 'Fri' || day === 'Sat') return kickoffMs + WAIVER_HOLD_MS
  return nextWaiverClearTime(d).getTime()
}

/**
 * Teams whose players are on waivers right now because their game has been
 * played and its hold has not expired.
 *
 * Deliberately separate from getLockedTeamsForLeague, which is the LINEUP
 * lock. Two reasons they cannot be the same set:
 *
 *   1. Scope. The lineup lock is scoped to current_week, correctly -- on
 *      Tuesday a manager has to be able to set a week-3 lineup using players
 *      who played in week 2. But the waiver hold on those same players runs
 *      until Wednesday 3 AM, a day and a half AFTER current_week advances.
 *      Scoping the waiver lock to current_week meant that the moment the
 *      rollover ran, every player from the completed week flipped to an
 *      instantly-addable free agent. Three adds went through that hole in the
 *      John Madden Invitational on the night of 2026-09-21.
 *   2. Duration. A Thursday-night player stays LINEUP-locked for the rest of
 *      his week -- his game is over, his points are banked. But he comes OFF
 *      waivers on Saturday, in time for the Sunday slate.
 *
 * Looks at the current week and the one before it, because on Tuesday the
 * relevant games belong to the week that just rolled off.
 */
async function getWaiverHeldTeams(leagueId) {
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('season, current_week')
    .eq('league_id', leagueId)
    .single()
  const season = settings?.season || new Date().getUTCFullYear()
  const week = settings?.current_week || 1

  const weeks = [week, week - 1].filter((w) => w >= 1)
  const { data: weekRows } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date, week')
    .eq('season', season)
    .in('week', weeks)
  if (!weekRows?.length) return new Set()

  const dates = [...new Set(weekRows.map((r) => r.game_date).filter(Boolean))].sort()
  if (!dates.length) return new Set()
  // +2 days on the upper bound: game_date is an ET calendar date but starts_at
  // is a UTC instant, so a Monday 8:15 PM ET kickoff carries a TUESDAY
  // timestamp. Same correction as getLockedTeamsForLeague.
  const upper = new Date(`${dates[dates.length - 1]}T00:00:00Z`)
  upper.setUTCDate(upper.getUTCDate() + 2)

  const { data: nflSport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()
  if (!nflSport?.id) return new Set()

  const nowMs = Date.now()
  const { data: games } = await supabase
    .from('games')
    .select('home_team, away_team, starts_at')
    .eq('sport_id', nflSport.id)
    .gte('starts_at', `${dates[0]}T00:00:00Z`)
    .lt('starts_at', `${upper.toISOString().slice(0, 10)}T00:00:00Z`)
    .lte('starts_at', new Date(nowMs).toISOString())

  // Only matchups actually on one of these two weeks' schedules. The widened
  // date window can otherwise reach a neighbouring week's game.
  const scheduled = new Set(weekRows.map((r) => `${r.away_team}|${r.home_team}`))

  const held = new Set()
  for (const g of games || []) {
    const home = NFL_FULL_TO_ABBR[g.home_team]
    const away = NFL_FULL_TO_ABBR[g.away_team]
    if (!home || !away || !scheduled.has(`${away}|${home}`)) continue
    const kickoffMs = new Date(g.starts_at).getTime()
    if (nowMs >= waiverClearAtForKickoff(kickoffMs)) continue
    held.add(home)
    held.add(away)
  }
  return held
}

export async function getWaiverLockedPlayerIds(leagueId) {
  const { data: pool } = await supabase
    .from('fantasy_waiver_pool')
    .select('player_id, clears_at')
    .eq('league_id', leagueId)
  const staleBefore = Date.now() - WAIVER_LOCK_GRACE_MS
  const locked = new Set(
    (pool || [])
      .filter((r) => new Date(r.clears_at).getTime() > staleBefore)
      .map((r) => r.player_id)
  )

  // Played-and-still-held teams. This replaces the old
  // getKickedOffPlayerIds() union, which was wrong in both directions: it
  // released the weekend's players the moment current_week advanced, and it
  // held Thursday night's players for the whole week instead of two days.
  const heldTeams = await getWaiverHeldTeams(leagueId)
  if (heldTeams.size > 0) {
    // fetchAll: a full slate is ~2,600 players, far past PostgREST's silent
    // 1000-row cap, and truncating here would leave most of the league
    // addable. Ordered by id for stable pagination.
    const teamPlayers = await fetchAll(
      supabase
        .from('nfl_players')
        .select('id')
        .in('team', Array.from(heldTeams))
        .order('id', { ascending: true })
    )
    for (const p of teamPlayers || []) locked.add(p.id)
  }

  return locked
}

/**
 * Place one or more players into the league's waiver pool. Called from drop
 * and trade flows. Idempotent — upserts so re-dropping refreshes clears_at.
 */
export async function addToWaiverPool(leagueId, playerIds, reason = 'dropped', acquiredAtByPlayer = {}) {
  if (!playerIds?.length) return

  // Pre-season drops go straight to free agents — no waivers run during the
  // off-/pre-season, so a stranded player would sit waiting on a clearing
  // that never comes.
  if (reason === 'dropped') {
    try {
      const { getCurrentNflWeek } = await import('./tdPassService.js')
      const { isPreSeason } = await getCurrentNflWeek()
      if (isPreSeason) return
    } catch (err) {
      logger.warn({ err: err.message, leagueId }, 'Pre-season check failed in addToWaiverPool, defaulting to in-season behavior')
    }
  }

  const now = new Date()
  const dropClearsAtIso = reason === 'dropped'
    ? calculateDropClearsAt(now).toISOString()
    : nextWaiverClearTime().toISOString()

  for (const pid of playerIds) {
    // Just-added rule (in-season only — pre-season already returned above):
    // a player who's been on this roster less than 48h skips waivers entirely
    // when dropped. Lets managers quickly correct accidental adds and
    // prevents the trolling pattern of claim-then-drop-to-block.
    if (reason === 'dropped' && acquiredAtByPlayer[pid]) {
      const tenureHours = (now.getTime() - new Date(acquiredAtByPlayer[pid]).getTime()) / (1000 * 60 * 60)
      if (tenureHours < 48) continue
    }

    const { error } = await supabase
      .from('fantasy_waiver_pool')
      .upsert({
        league_id: leagueId,
        player_id: pid,
        clears_at: dropClearsAtIso,
        reason,
      }, { onConflict: 'league_id,player_id' })
    if (error) logger.error({ error, leagueId, playerId: pid }, 'Failed to push player to waiver pool')
  }
}

/**
 * Initialize per-user waiver state for a league. Called once after the draft
 * completes — sets each member's starting priority (reverse draft order if
 * available, else random) and FAAB budget.
 */
/**
 * Reset waiver priority to REVERSE ORDER OF STANDINGS — worst record gets
 * first claim. Runs at each weekly rollover.
 *
 * Priority was seeded once from reverse DRAFT order and then only moved when
 * someone won a claim, so it drifted away from the table completely: in the
 * John Madden Invitational the 3rd-place manager held priority 6 while two
 * managers who had won claims sat at the back. That is a legitimate waiver
 * convention (rolling priority), but it is not what this league expects.
 *
 * Priority-waiver leagues only. FAAB leagues bid for players and use priority
 * merely as a tiebreak, so their order is left alone.
 *
 * Within a week, winning a claim still drops you to the back — that stops one
 * manager sweeping every claim in a single processing run. This recompute
 * wipes that each week, which is the point.
 */
export async function recomputeWaiverPriorityFromStandings(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (!settings) return { updated: 0 }
  if (settings.format === 'salary_cap') return { updated: 0 }
  if ((settings.waiver_type || 'priority') !== 'priority') return { updated: 0 }

  const standings = await getFantasyStandings(leagueId)
  if (!standings?.length) return { updated: 0 }

  // getFantasyStandings returns best-first and already applies the league's
  // tiebreakers, so reversing it gives a deterministic worst-first order.
  const worstFirst = [...standings].reverse()

  let updated = 0
  for (let i = 0; i < worstFirst.length; i++) {
    const userId = worstFirst[i].user_id
    if (!userId) continue
    const { error } = await supabase
      .from('fantasy_waiver_state')
      .update({ priority: i + 1 })
      .eq('league_id', leagueId)
      .eq('user_id', userId)
    if (!error) updated++
  }
  logger.info({ leagueId, updated }, 'Waiver priority reset to reverse standings')
  return { updated }
}

// How long after the week's LAST kickoff before we'll call the week done.
// Not padding for its own sake: scoreFantasyMatchupsWeek writes the matchup
// totals that getFantasyStandings reads, and it runs off the stats sync a few
// minutes behind the final whistle. Recomputing priority in that gap would
// order the league by a half-scored week.
const WEEK_SETTLE_MS = 4 * 60 * 60 * 1000

/**
 * True once every game on the NFL week's schedule is final and the dust has
 * settled. Monday ~midnight ET in a normal week.
 *
 * nfl_schedule.status is NOT usable for this — nothing ever updates it, so
 * all 272 rows still read 'scheduled'. The live status lives on `games`,
 * which has no week column for the NFL, so the two are matched on the team
 * pair instead.
 */
export async function isNflWeekComplete(season, week) {
  const { data: weekRows } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date')
    .eq('season', season)
    .eq('week', week)
  if (!weekRows?.length) return false

  const dates = [...new Set(weekRows.map((r) => r.game_date).filter(Boolean))].sort()
  if (!dates.length) return false

  // game_date is an ET calendar date, starts_at a UTC instant: a Monday
  // 8:15 PM ET kickoff carries Monday's game_date but a TUESDAY timestamp.
  // Bounding on the raw max date drops the Monday night game and the week
  // would never read complete. Widening by two days can reach into the next
  // week's Thursday, but the team-pair match below ignores anything not on
  // this week's schedule.
  const upper = new Date(`${dates[dates.length - 1]}T00:00:00Z`)
  upper.setUTCDate(upper.getUTCDate() + 2)

  const { data: nflSport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()
  if (!nflSport?.id) return false

  const { data: games } = await supabase
    .from('games')
    .select('home_team, away_team, starts_at, status')
    .eq('sport_id', nflSport.id)
    .gte('starts_at', `${dates[0]}T00:00:00Z`)
    .lt('starts_at', `${upper.toISOString().slice(0, 10)}T00:00:00Z`)

  const byPair = new Map()
  for (const g of games || []) {
    const home = NFL_FULL_TO_ABBR[g.home_team]
    const away = NFL_FULL_TO_ABBR[g.away_team]
    if (home && away) byPair.set(`${away}@${home}`, g)
  }

  let lastKickoff = 0
  for (const r of weekRows) {
    const g = byPair.get(`${r.away_team}@${r.home_team}`)
    // A schedule row with no games row is a sync gap, and it reads as
    // incomplete on purpose — the cost is falling back to the Tuesday
    // rollover, versus resetting the whole league off a week we can't see.
    // Week 3 currently has two such rows (LAR@DEN, TEN@NYG), so this is not
    // a hypothetical branch.
    if (!g || g.status !== 'final') return false
    lastKickoff = Math.max(lastKickoff, new Date(g.starts_at).getTime())
  }

  return Date.now() - lastKickoff >= WEEK_SETTLE_MS
}

/**
 * Reset waiver priority the moment the week's scoring is done, rather than
 * waiting for Sleeper to advance the week on Tuesday.
 *
 * Standings here are a live reflection of record and points-for, so they move
 * all weekend while the priority column sat frozen on the previous week's
 * order. A manager sitting 4th on Monday night was still being shown the
 * priority his week-1 record earned him.
 *
 * fantasy_settings.waiver_priority_week makes this fire once. It has to:
 * the caller is hourly, and Wednesday's waiver batch drops each winner to the
 * back of the order — a second recompute would quietly undo that.
 *
 * Running before the batch rather than after is also the correct order.
 * The old Tuesday-morning rollover could land AFTER a Tuesday claim had
 * already rolled its winner back, and wipe it.
 */
export async function refreshWaiverPriorityForCompletedWeek(sleeperWeek, sleeperSeason) {
  // Sleeper doesn't advance until Tuesday, so on Monday night the week that
  // just finished is still the current one. Check it first, then the previous
  // — which covers the window after the flip if the finalize check was missed
  // (server down over the weekend, games rows late).
  let target = null
  for (const w of [sleeperWeek, sleeperWeek - 1]) {
    if (w >= 1 && (await isNflWeekComplete(sleeperSeason, w))) { target = w; break }
  }
  if (!target) return { updated: 0 }

  const leagues = await fetchAll(
    supabase
      .from('fantasy_settings')
      .select('league_id, waiver_priority_week')
      .eq('season', sleeperSeason)
      .or('draft_status.eq.completed,format.eq.salary_cap')
      .order('league_id')
  )

  let updated = 0
  for (const league of leagues) {
    // Filtered here rather than in the query: two .or() calls on one
    // PostgREST request are not reliably ANDed, and a league list this small
    // isn't worth the risk of a filter that silently matches everything.
    if ((league.waiver_priority_week ?? 0) >= target) continue
    try {
      await recomputeWaiverPriorityFromStandings(league.league_id)
    } catch (err) {
      logger.error({ err, leagueId: league.league_id }, 'Waiver priority recompute failed')
      // Deliberately NOT marked — an unmarked league retries next hour.
      continue
    }
    // Stamped even for FAAB and salary-cap leagues, where the recompute is a
    // no-op, so they stop being re-examined every hour for the rest of the week.
    await supabase
      .from('fantasy_settings')
      .update({ waiver_priority_week: target })
      .eq('league_id', league.league_id)
    updated++
  }

  if (updated > 0) {
    logger.info({ season: sleeperSeason, week: target, updated }, 'Waiver priority refreshed for completed week')
  }
  return { updated, week: target }
}

export async function initializeWaiverState(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (!settings) return

  const { data: members } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)
  if (!members?.length) return

  // Reverse draft order = standard inverse-of-draft waiver order. Worst draft
  // pick gets best waiver priority. We approximate by pulling fantasy_settings
  // .draft_order if present, else just use member order.
  const draftOrder = Array.isArray(settings.draft_order) ? settings.draft_order : null
  const orderedUsers = draftOrder
    ? [...draftOrder].reverse()
    : members.map((m) => m.user_id)

  const rows = orderedUsers.map((userId, i) => ({
    league_id: leagueId,
    user_id: userId,
    priority: i + 1,
    faab_remaining: settings.faab_starting_budget || 100,
  }))

  // Make sure every member is in the list (in case draftOrder was incomplete)
  const seen = new Set(orderedUsers)
  for (const m of members) {
    if (!seen.has(m.user_id)) {
      rows.push({
        league_id: leagueId,
        user_id: m.user_id,
        priority: rows.length + 1,
        faab_remaining: settings.faab_starting_budget || 100,
      })
    }
  }

  const { error } = await supabase
    .from('fantasy_waiver_state')
    .upsert(rows, { onConflict: 'league_id,user_id' })
  if (error) logger.error({ error, leagueId }, 'Failed to initialize waiver state')
  else logger.info({ leagueId, members: rows.length }, 'Waiver state initialized')
}

export async function getWaiverState(leagueId, userId) {
  const { data } = await supabase
    .from('fantasy_waiver_state')
    .select('*')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .maybeSingle()
  return data
}

export async function getWaiverStateForLeague(leagueId) {
  const { data } = await supabase
    .from('fantasy_waiver_state')
    .select('*, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', leagueId)
    .order('priority', { ascending: true })
  return data || []
}

/**
 * Submit a new waiver claim. Validates ownership, available player, FAAB budget,
 * and replaces any existing pending claim from the same user for the same player.
 */
export async function submitWaiverClaim(leagueId, userId, addPlayerId, dropPlayerId, bidAmount = 0) {
  if (!addPlayerId) {
    const err = new Error('add_player_id required')
    err.status = 400
    throw err
  }

  // Playoff elimination lock: eliminated managers can't submit new claims.
  const { data: claimMembership } = await supabase
    .from('league_members')
    .select('fantasy_eliminated_at')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .maybeSingle()
  if (claimMembership?.fantasy_eliminated_at) {
    const err = new Error('Your season is over — your roster is locked for the rest of the league.')
    err.status = 400
    throw err
  }

  await assertNoIneligibleIR(leagueId, userId)

  // Check the player isn't already rostered
  const { data: existing } = await supabase
    .from('fantasy_rosters')
    .select('id')
    .eq('league_id', leagueId)
    .eq('player_id', addPlayerId)
    .maybeSingle()
  if (existing) {
    const err = new Error('Player is already rostered')
    err.status = 409
    throw err
  }

  // The player must actually be on waivers — either sitting in the pool after
  // a drop, or locked because his own game has kicked off.
  const lockedSet = await getWaiverLockedPlayerIds(leagueId)
  if (!lockedSet.has(addPlayerId)) {
    const err = new Error('This player is a free agent — add them directly')
    err.status = 400
    throw err
  }

  // A kickoff-locked player is on waivers but has NO pool row — the pool is
  // written on a DROP, and nobody dropped him. The resolver reads "no pool
  // row" as "already cleared", so a claim filed on Sunday night was awarded
  // on the next 15-minute tick instead of holding until Wednesday 3 AM.
  //
  // That cost a manager his matchup: the conditional drop took a STARTER
  // whose game had already been played, and those points left the lineup
  // retroactively. The old reasoning — that an awarded player lands on the
  // bench so the timing is harmless — only considered the ADD side.
  //
  // So give him a pool row on submission, clearing at the same Wednesday as
  // every dropped player. The waiting period is then one mechanism rather
  // than two, and the resolver needs no special case.
  const { data: existingPool } = await supabase
    .from('fantasy_waiver_pool')
    .select('player_id')
    .eq('league_id', leagueId)
    .eq('player_id', addPlayerId)
    .maybeSingle()

  if (!existingPool) {
    await supabase
      .from('fantasy_waiver_pool')
      .upsert({
        league_id: leagueId,
        player_id: addPlayerId,
        on_waivers_since: new Date().toISOString(),
        clears_at: nextWaiverClearTime().toISOString(),
        reason: 'kickoff',
      }, { onConflict: 'league_id,player_id' })
  }

  // Check drop player belongs to the user (if specified)
  if (dropPlayerId) {
    const { data: dropRoster } = await supabase
      .from('fantasy_rosters')
      .select('user_id')
      .eq('league_id', leagueId)
      .eq('player_id', dropPlayerId)
      .single()
    if (!dropRoster || dropRoster.user_id !== userId) {
      const err = new Error('You can only drop your own players')
      err.status = 403
      throw err
    }
  }

  const settings = await getFantasySettings(leagueId)

  // Roster capacity guard. If the user has no drop player and their non-IR
  // roster is already at the league's capacity, the claim cannot succeed.
  if (!dropPlayerId) {
    const slots = settings?.roster_slots || {}
    let cap = 0
    for (const [k, v] of Object.entries(slots)) {
      if (k === 'ir') continue
      cap += Number(v) || 0
    }
    if (cap > 0) {
      const { data: rosterRows } = await supabase
        .from('fantasy_rosters')
        .select('id, slot')
        .eq('league_id', leagueId)
        .eq('user_id', userId)
      const active = (rosterRows || []).filter((r) => r.slot !== 'ir').length
      if (active >= cap) {
        const err = new Error('Your roster is full — pick a player to drop')
        err.status = 400
        throw err
      }
    }
  }

  // FAAB budget check
  if (settings?.waiver_type === 'faab') {
    if (bidAmount < 0) {
      const err = new Error('Bid must be non-negative')
      err.status = 400
      throw err
    }
    const state = await getWaiverState(leagueId, userId)
    if (!state) {
      const err = new Error('Waiver state not initialized — draft not complete?')
      err.status = 400
      throw err
    }
    if (bidAmount > state.faab_remaining) {
      const err = new Error(`Bid exceeds your FAAB budget ($${state.faab_remaining})`)
      err.status = 400
      throw err
    }
  }

  // Replace any existing pending claim from this user for the same player
  await supabase
    .from('fantasy_waiver_claims')
    .delete()
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('add_player_id', addPlayerId)
    .eq('status', 'pending')

  // Rank within this manager's own queue — 1 is the one he wants most. NOT
  // the league waiver position, which lives on fantasy_waiver_state; the
  // column name is shared and the two are easy to confuse.
  //
  // A new claim appends to the bottom, which is what a manager expects: the
  // claims he already thought about keep precedence until he says otherwise.
  const { data: mine } = await supabase
    .from('fantasy_waiver_claims')
    .select('priority')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('status', 'pending')
  const nextRank = Math.max(0, ...(mine || []).map((c) => c.priority || 0)) + 1

  const { data, error } = await supabase
    .from('fantasy_waiver_claims')
    .insert({
      league_id: leagueId,
      user_id: userId,
      add_player_id: addPlayerId,
      drop_player_id: dropPlayerId || null,
      bid_amount: bidAmount,
      priority: nextRank,
    })
    .select()
    .single()
  if (error) throw error
  return data
}

/**
 * Reorder a manager's own pending claims. `orderedClaimIds` is the full list,
 * most-wanted first; ranks are rewritten as 1..N.
 *
 * Writes the whole permutation rather than a single row's rank, so two claims
 * can never end up sharing one — the resolver breaks ties by submission time,
 * which would quietly ignore the manager's intent.
 *
 * Scoped to the caller's OWN pending claims, and every id must be present:
 * a partial list would leave the omitted claims holding stale ranks that
 * collide with the new ones.
 */
export async function reorderWaiverClaims(leagueId, userId, orderedClaimIds) {
  const { data: mine } = await supabase
    .from('fantasy_waiver_claims')
    .select('id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('status', 'pending')

  const ids = (mine || []).map((c) => c.id)
  const given = Array.isArray(orderedClaimIds) ? orderedClaimIds : []
  if (given.length !== ids.length || new Set(given).size !== given.length || !given.every((id) => ids.includes(id))) {
    const err = new Error('Claim order must list each of your pending claims exactly once')
    err.status = 400
    throw err
  }

  for (let i = 0; i < given.length; i++) {
    const { error } = await supabase
      .from('fantasy_waiver_claims')
      .update({ priority: i + 1 })
      .eq('id', given[i])
      .eq('user_id', userId)
      .eq('status', 'pending')
    if (error) throw error
  }
  logger.info({ leagueId, userId, count: given.length }, 'Waiver claim order updated')
  return { updated: given.length }
}

export async function cancelWaiverClaim(claimId, userId) {
  const { data: claim } = await supabase
    .from('fantasy_waiver_claims')
    .select('*')
    .eq('id', claimId)
    .single()
  if (!claim || claim.user_id !== userId) {
    const err = new Error('Claim not found')
    err.status = 404
    throw err
  }
  if (claim.status !== 'pending') {
    const err = new Error('Claim is no longer pending')
    err.status = 400
    throw err
  }
  await supabase
    .from('fantasy_waiver_claims')
    .update({ status: 'cancelled', processed_at: new Date().toISOString() })
    .eq('id', claimId)
  return { cancelled: true }
}

export async function getMyWaiverClaims(leagueId, userId) {
  const { data } = await supabase
    .from('fantasy_waiver_claims')
    .select('*, add_player:nfl_players!fantasy_waiver_claims_add_player_id_fkey(id, full_name, position, team, headshot_url), drop_player:nfl_players!fantasy_waiver_claims_drop_player_id_fkey(id, full_name, position, team, headshot_url)')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(50)

  // PENDING claims come back in the manager's own ranked order, because that
  // is the order the resolver will work through them and the list is where he
  // reorders it — showing them newest-first would be showing him a sequence
  // that isn't the one being used.
  //
  // Settled claims keep newest-first: their rank is spent, and what matters
  // there is recency. nullsLast keeps claims made before ranking existed from
  // jumping the queue.
  const rows = data || []
  const pending = rows.filter((c) => c.status === 'pending').sort((a, b) => {
    const ar = a.priority ?? Number.MAX_SAFE_INTEGER
    const br = b.priority ?? Number.MAX_SAFE_INTEGER
    if (ar !== br) return ar - br
    return new Date(a.created_at) - new Date(b.created_at)
  })
  return [...pending, ...rows.filter((c) => c.status !== 'pending')]
}

/**
 * Process all pending waiver claims for a single league.
 *
 * Algorithm:
 *   FAAB: process players one at a time. For each player, the highest bid wins.
 *         Tiebreak by waiver priority (lower = better). Winner pays the bid.
 *   Priority/Rolling: process players one at a time. For each player, the
 *         claimant with the lowest waiver priority number wins. Winner moves
 *         to the back of the queue.
 *
 * Each successful claim adds the player to the user's bench (and drops the
 * specified drop player if set). Failed claims get fail_reason set.
 */
/**
 * Delete pool rows whose waiver period has elapsed — those players become free
 * agents. Split out and run via `finally` because locking is now presence-based:
 * every early return in the claim resolver (no settings, no pending claims, no
 * eligible claims) used to skip the sweep, which was harmless when the lock
 * expired on its own clock. It is not harmless now — a league where nobody
 * happened to file a claim would leave its dropped players locked permanently.
 */
async function sweepClearedWaiverPool(leagueId) {
  const { error } = await supabase
    .from('fantasy_waiver_pool')
    .delete()
    .eq('league_id', leagueId)
    .lte('clears_at', new Date().toISOString())
  if (error) logger.error({ error, leagueId }, 'Waiver pool sweep failed')
}

export async function processLeagueWaivers(leagueId) {
  try {
    return await resolveLeagueWaiverClaims(leagueId)
  } finally {
    await sweepClearedWaiverPool(leagueId)
  }
}

async function resolveLeagueWaiverClaims(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (!settings) return { processed: 0 }
  const isFaab = settings.waiver_type === 'faab'
  // 'priority' and anything else non-FAAB both take the rolling path now, so
  // there is no longer a separate isPriority branch to key off.

  const { data: claims } = await supabase
    .from('fantasy_waiver_claims')
    .select('*')
    .eq('league_id', leagueId)
    .eq('status', 'pending')
  if (!claims?.length) return { processed: 0 }

  // Fail out any pending claims from members who got eliminated between
  // claim submission and processing (e.g. claim on Sunday, lose playoff
  // Sunday afternoon, waivers process Tuesday). Reason recorded so the
  // client can render a clear failure message.
  const { data: eliminatedMembers } = await supabase
    .from('league_members')
    .select('user_id')
    .eq('league_id', leagueId)
    .not('fantasy_eliminated_at', 'is', null)
  const eliminatedSet = new Set((eliminatedMembers || []).map(m => m.user_id))
  const stillActiveClaims = []
  for (const c of claims) {
    if (eliminatedSet.has(c.user_id)) {
      await supabase
        .from('fantasy_waiver_claims')
        .update({ status: 'failed', fail_reason: 'Your season is over', processed_at: new Date().toISOString() })
        .eq('id', c.id)
    } else {
      stillActiveClaims.push(c)
    }
  }
  if (!stillActiveClaims.length) return { processed: 0 }

  // Group by add_player_id
  const claimsByPlayer = {}
  for (const c of stillActiveClaims) {
    if (!claimsByPlayer[c.add_player_id]) claimsByPlayer[c.add_player_id] = []
    claimsByPlayer[c.add_player_id].push(c)
  }

  // Priority waivers are a ROLLING list: the order is seeded once (reverse
  // draft order, at draft completion) and thereafter the only thing that
  // moves it is winning a claim — winner goes to the back, everyone below
  // them moves up one. See the award step further down.
  //
  // This used to recompute every member's priority from current standings at
  // the start of each run, and the winner did not move. That is coherent when
  // waivers run exactly once a week, but claims now resolve every 15 minutes
  // as players clear, and under a per-run standings reset the last-place team
  // would win every contested claim, all season, without ever giving up its
  // position. Rolling is also what Yahoo does in waiver-priority leagues.
  //
  // Nothing to do at batch start now — the order is already correct.

  // Only resolve claims for players who have actually cleared waivers. This
  // job now runs every 15 minutes rather than once on Wednesday, so it has to
  // leave alone anything still sitting out its waiver period — a pool row with
  // clears_at in the future. A claim on a player with no pool row at all is
  // resolvable: that's someone who already cleared and had their row swept.
  //
  // The Sunday-to-Wednesday batch still behaves exactly as before: those drops
  // all carry clears_at = Wednesday 3 AM, so they become eligible together on
  // the run at (or just after) 3 AM.
  //
  // Deliberately NOT gated on whether the player's NFL game has kicked off.
  // That guard seems right and is actively harmful: a kicked-off player can't
  // be added directly (the free-agent path rejects him), so a claim is the
  // ONLY way to get him, and skipping those claims here would strand them
  // until the league rolls to the next week — up to six days. It also buys
  // nothing, since an awarded player is inserted to 'bench', so acquiring
  // someone whose game already finished has no scoring effect either way.
  const { data: poolRows } = await supabase
    .from('fantasy_waiver_pool')
    .select('player_id, clears_at')
    .eq('league_id', leagueId)
  const nowMs = Date.now()
  const notYetCleared = new Set(
    (poolRows || []).filter((r) => new Date(r.clears_at).getTime() > nowMs).map((r) => r.player_id)
  )
  for (const pid of Object.keys(claimsByPlayer)) {
    if (notYetCleared.has(pid)) delete claimsByPlayer[pid]
  }
  if (!Object.keys(claimsByPlayer).length) return { processed: 0 }

  // Get current waiver state for tiebreak / priority sort
  const stateRows = await getWaiverStateForLeague(leagueId)
  const stateByUser = {}
  for (const s of stateRows) stateByUser[s.user_id] = s

  // Roster cap (non-IR slots) — checked per-winner before INSERT so a claim
  // submitted when the user had space but processed after they filled the
  // roster (via FA add, trade accept, etc.) fails cleanly instead of putting
  // them over cap.
  const slots = settings?.roster_slots || {}
  let rosterCap = 0
  for (const [k, v] of Object.entries(slots)) {
    if (k === 'ir') continue
    rosterCap += Number(v) || 0
  }

  let processed = 0

  // Applying a claim that has already WON: drop the outgoing player if one
  // was named, then add the incoming one, rolling the drop back if the add
  // fails. Extracted because FAAB and priority differ only in HOW a winner is
  // chosen, never in what happens once one is.
  //
  // Returns true on success. On failure it has already marked the claim
  // failed with a reason, so the caller just moves on.
  async function applyWinningClaim(winner) {
    // Apply the winning claim: drop player if specified, then add new player.
    // dropRosterRemoved / dropWaiverPoolAdded track how far the drop side of
    // the swap got. If the drop committed but the add subsequently failed,
    // we roll back the drop in the catch block so the user isn't left one
    // player short of a completed transaction. addOk gates the rollback so
    // a post-add failure (e.g. transactions log insert) can't accidentally
    // undo a successful award.
    let addOk = false
    let dropRosterRemoved = false
    let dropWaiverPoolAdded = false
    let dropAcquiredAtForRollback = null
    let dropSlotForRollback = null
    let dropAcquiredViaForRollback = null
    try {
      // Roster cap guard: if no drop is specified, verify the user actually
      // has room. Their roster may have filled between claim submission and
      // processing (e.g., they accepted a trade or added a free agent).
      if (!winner.drop_player_id && rosterCap > 0) {
        const { data: rosterRows } = await supabase
          .from('fantasy_rosters')
          .select('id, slot')
          .eq('league_id', leagueId)
          .eq('user_id', winner.user_id)
        const active = (rosterRows || []).filter((r) => r.slot !== 'ir').length
        if (active >= rosterCap) {
          const err = new Error('Roster full at processing — no drop specified')
          err.status = 400
          throw err
        }
      }
      let dropAcquiredAt = null
      if (winner.drop_player_id) {
        // Read the row's prior state BEFORE deleting so we can (a) evaluate
        // the pre-/just-added tenure rule in addToWaiverPool, and (b) restore
        // the exact prior state if the add fails and we need to roll back.
        const { data: dropRow } = await supabase
          .from('fantasy_rosters')
          .select('acquired_at, slot, acquired_via')
          .eq('league_id', leagueId)
          .eq('player_id', winner.drop_player_id)
          .eq('user_id', winner.user_id)
          .maybeSingle()
        dropAcquiredAt = dropRow?.acquired_at || null
        dropAcquiredAtForRollback = dropRow?.acquired_at || null
        dropSlotForRollback = dropRow?.slot || 'bench'
        dropAcquiredViaForRollback = dropRow?.acquired_via || 'waiver'

        // Same hardening pattern as the trade-drop fix (ee46615d):
        // verify the delete actually removed the row before continuing.
        // Without count tracking, a silent no-op (drop player not on
        // roster at processing time — already dropped, traded, etc.)
        // would let the add proceed without a drop and put the user
        // over cap.
        const { error: dropErr, count: deletedCount } = await supabase
          .from('fantasy_rosters')
          .delete({ count: 'exact' })
          .eq('league_id', leagueId)
          .eq('player_id', winner.drop_player_id)
          .eq('user_id', winner.user_id)
        if (dropErr) throw dropErr
        if ((deletedCount ?? 0) !== 1) {
          const err = new Error('Drop player no longer on roster')
          err.status = 400
          throw err
        }
        dropRosterRemoved = true
        // Dropped player goes on waivers (or straight to FA per pre-season
        // / just-added rules baked into addToWaiverPool).
        await addToWaiverPool(leagueId, [winner.drop_player_id], 'dropped', { [winner.drop_player_id]: dropAcquiredAt })
        dropWaiverPoolAdded = true
      }
      const { error: insertErr } = await supabase
        .from('fantasy_rosters')
        .insert({
          league_id: leagueId,
          user_id: winner.user_id,
          player_id: winner.add_player_id,
          slot: 'bench',
          acquired_via: 'waiver',
        })
      if (insertErr) throw insertErr
      addOk = true
      // Log waiver transactions
      const wTxns = [{ league_id: leagueId, user_id: winner.user_id, type: 'waiver_add', player_id: winner.add_player_id, bid_amount: winner.bid_amount || 0 }]
      if (winner.drop_player_id) wTxns.push({ league_id: leagueId, user_id: winner.user_id, type: 'waiver_drop', player_id: winner.drop_player_id })
      await supabase.from('fantasy_transactions').insert(wTxns)
    } catch (err) {
      logger.error({ err, claimId: winner.id }, 'Failed to apply waiver claim')

      // Rollback: if the drop side of the swap committed but the add
      // never went through, restore the user's original roster + clear
      // the waiver-pool entry we just created. Guarded on
      //   dropRosterRemoved && !addOk
      // so:
      //   - roster-full guard, drop delete error, drop noop-count check
      //     all throw BEFORE dropRosterRemoved flips → no rollback
      //   - addToWaiverPool failure between the two flags → roster is
      //     restored (waiver-pool delete is a no-op, safe)
      //   - add-insert failure → both waiver-pool + roster are undone
      //   - transactions-log failure after addOk=true → rollback SKIPPED
      //     (the award is real, we don't want to undo it just because
      //     the audit log write hiccuped)
      // A concurrent race that already re-rostered the drop player on
      // another user (rare cross-group race within a single batch) will
      // hit the unique(league_id, player_id) constraint on re-insert;
      // we log loudly rather than clobber the newer owner's roster.
      if (dropRosterRemoved && !addOk && winner.drop_player_id) {
        try {
          if (dropWaiverPoolAdded) {
            await supabase
              .from('fantasy_waiver_pool')
              .delete()
              .eq('league_id', leagueId)
              .eq('player_id', winner.drop_player_id)
          }
          const restoreRow = {
            league_id: leagueId,
            user_id: winner.user_id,
            player_id: winner.drop_player_id,
            slot: dropSlotForRollback || 'bench',
            acquired_via: dropAcquiredViaForRollback || 'waiver',
          }
          if (dropAcquiredAtForRollback) restoreRow.acquired_at = dropAcquiredAtForRollback
          const { error: restoreErr } = await supabase
            .from('fantasy_rosters')
            .insert(restoreRow)
          if (restoreErr) {
            logger.error(
              { restoreErr, leagueId, userId: winner.user_id, playerId: winner.drop_player_id, claimId: winner.id },
              'Waiver rollback re-insert failed — user may need manual roster intervention'
            )
          } else {
            logger.info(
              { leagueId, userId: winner.user_id, playerId: winner.drop_player_id, claimId: winner.id },
              'Waiver rollback complete — original roster restored after add failure'
            )
          }
        } catch (rollbackErr) {
          logger.error(
            { rollbackErr, leagueId, userId: winner.user_id, playerId: winner.drop_player_id, claimId: winner.id },
            'Waiver rollback exception — user may need manual roster intervention'
          )
        }
      }

      // Surface specific validation messages (roster cap, missing drop) to
      // the user. Generic DB errors stay opaque.
      const failReason = err.status === 400 ? err.message : 'Roster update failed'
      await supabase
        .from('fantasy_waiver_claims')
        .update({ status: 'failed', fail_reason: failReason, processed_at: new Date().toISOString() })
        .eq('id', winner.id)
      return false
    }


    return true
  }

  // Bookkeeping after a successful award: record it, move the winner's waiver
  // position, notify them.
  async function recordAward(winner) {
    // Mark winner awarded
    await supabase
      .from('fantasy_waiver_claims')
      .update({ status: 'awarded', processed_at: new Date().toISOString() })
      .eq('id', winner.id)

    // Update waiver state
    if (isFaab) {
      const newRemaining = (stateByUser[winner.user_id]?.faab_remaining || 0) - winner.bid_amount
      await supabase
        .from('fantasy_waiver_state')
        .update({ faab_remaining: newRemaining, updated_at: new Date().toISOString() })
        .eq('league_id', leagueId)
        .eq('user_id', winner.user_id)
      stateByUser[winner.user_id].faab_remaining = newRemaining
    } else {
      // Rolling priority: winner goes to the back, everyone else with worse
      // priority moves up by 1. This is now the path for waiver_type
      // 'priority' as well — the old branch that deliberately did NOT shuffle
      // relied on a per-run standings recompute that no longer happens.
      const winnerPri = stateByUser[winner.user_id]?.priority || stateRows.length
      const maxPri = stateRows.length
      // Move winner to back
      await supabase
        .from('fantasy_waiver_state')
        .update({ priority: maxPri, updated_at: new Date().toISOString() })
        .eq('league_id', leagueId)
        .eq('user_id', winner.user_id)
      stateByUser[winner.user_id].priority = maxPri
      // Bump everyone after winner up by 1
      for (const s of stateRows) {
        if (s.user_id !== winner.user_id && s.priority > winnerPri) {
          await supabase
            .from('fantasy_waiver_state')
            .update({ priority: s.priority - 1, updated_at: new Date().toISOString() })
            .eq('league_id', leagueId)
            .eq('user_id', s.user_id)
          stateByUser[s.user_id].priority = s.priority - 1
        }
      }
    }

    // Notify winner
    try {
      const { createNotification } = await import('./notificationService.js')
      const { data: addPlayer } = await supabase.from('nfl_players').select('full_name').eq('id', winner.add_player_id).single()
      await createNotification(winner.user_id, 'fantasy_waiver_awarded',
        `You won the waiver claim for ${addPlayer?.full_name || 'your player'}!`,
        { leagueId, playerId: winner.add_player_id })
    } catch (err) { logger.error({ err }, 'Failed to send awarded notification') }

  }

  // FAAB is a per-PLAYER auction — the highest bid wins regardless of whose
  // claim it is, so grouping by player is exactly right and this path is
  // unchanged apart from calling the extracted helpers.
  if (isFaab) {
    for (const [playerId, playerClaims] of Object.entries(claimsByPlayer)) {
      // Confirm the player isn't already rostered (could have been added since claim)
      const { data: roster } = await supabase
        .from('fantasy_rosters')
        .select('id')
        .eq('league_id', leagueId)
        .eq('player_id', playerId)
        .maybeSingle()
      if (roster) {
        // Player is no longer free — fail every claim
        for (const c of playerClaims) {
          await supabase
            .from('fantasy_waiver_claims')
            .update({ status: 'failed', fail_reason: 'Player no longer available', processed_at: new Date().toISOString() })
            .eq('id', c.id)
        }
        continue
      }

      // Sort to find the winner
      let winner
      if (isFaab) {
        playerClaims.sort((a, b) => {
          if (b.bid_amount !== a.bid_amount) return b.bid_amount - a.bid_amount
          const aPri = stateByUser[a.user_id]?.priority || 999
          const bPri = stateByUser[b.user_id]?.priority || 999
          return aPri - bPri
        })
        // Re-validate the top bid against current FAAB
        while (playerClaims.length) {
          const top = playerClaims[0]
          const state = stateByUser[top.user_id]
          if (!state || top.bid_amount > state.faab_remaining) {
            await supabase
              .from('fantasy_waiver_claims')
              .update({ status: 'failed', fail_reason: 'Insufficient FAAB', processed_at: new Date().toISOString() })
              .eq('id', top.id)
            playerClaims.shift()
            continue
          }
          winner = top
          break
        }
      } else {
        playerClaims.sort((a, b) => {
          const aPri = stateByUser[a.user_id]?.priority || 999
          const bPri = stateByUser[b.user_id]?.priority || 999
          return aPri - bPri
        })
        winner = playerClaims[0]
      }

      if (!winner) continue

      if (!(await applyWinningClaim(winner))) continue
      processed++
      await recordAward(winner)

      // Fail the losing claims silently — users don't need a bell ping for
      // every waiver they didn't win. They can see the outcome in the
      // waiver queue UI. Only successful awards notify.
      for (const loser of playerClaims) {
        if (loser.id === winner.id) continue
        await supabase
          .from('fantasy_waiver_claims')
          // "Outbid" only describes FAAB. In a priority league nobody bid on
          // anything — the claim lost on waiver order — and telling a manager
          // they were outbid in a league with no bidding is just confusing.
          .update({
            status: 'failed',
            fail_reason: isFaab ? 'Outbid by another claim' : 'Another team had higher waiver priority',
            processed_at: new Date().toISOString(),
          })
          .eq('id', loser.id)
      }
    }

  } else {
    // Priority waivers are CLAIM-driven, not player-driven.
    //
    // This used to iterate Object.entries(claimsByPlayer) and award each
    // player to whichever claimant held the best waiver position. That is
    // right for any single player, but it silently decided the order a
    // manager's OWN claims were attempted in: JS orders integer-like object
    // keys numerically, so claims were resolved in ascending Sleeper id.
    // A manager wanting Thornton (8188) more than Mariota (2307) got Mariota,
    // because 2307 sorts first. Nobody chose that.
    //
    // The textbook algorithm instead repeatedly asks: of everyone with claims
    // left, who has the best waiver position? Take THEIR top-ranked claim.
    // Award it and they drop to the back; fail it and they keep their turn
    // and fall through to their next choice. Both halves matter — a manager
    // outbid on his first choice must still get a shot at his second.
    const queues = new Map()
    for (const c of Object.values(claimsByPlayer).flat()) {
      if (!queues.has(c.user_id)) queues.set(c.user_id, [])
      queues.get(c.user_id).push(c)
    }
    // Each manager's own ranking. `priority` here is the claim's rank within
    // that manager's queue — NOT the league waiver position, which lives on
    // fantasy_waiver_state. Unranked claims fall to the back in submission
    // order, which is how claims made before ranking existed behave.
    for (const q of queues.values()) {
      q.sort((a, b) => {
        const ar = a.priority ?? Number.MAX_SAFE_INTEGER
        const br = b.priority ?? Number.MAX_SAFE_INTEGER
        if (ar !== br) return ar - br
        return new Date(a.created_at) - new Date(b.created_at)
      })
    }

    // Hard stop on the number of iterations. Every pass shifts one claim off
    // a queue, so it cannot exceed the claim count — the guard is only here
    // so a future edit that forgets to shift can't spin forever.
    const maxPasses = Object.values(claimsByPlayer).flat().length
    for (let pass = 0; pass < maxPasses; pass++) {
      let turnUserId = null
      let bestPriority = Infinity
      for (const [userId, q] of queues) {
        if (!q.length) continue
        const pri = stateByUser[userId]?.priority ?? 999
        if (pri < bestPriority) { bestPriority = pri; turnUserId = userId }
      }
      if (!turnUserId) break

      const winner = queues.get(turnUserId).shift()

      // Someone already has him — either awarded earlier in this very run by
      // a manager with a better position, or added outside waivers since the
      // claim went in.
      const { data: taken } = await supabase
        .from('fantasy_rosters')
        .select('id')
        .eq('league_id', leagueId)
        .eq('player_id', winner.add_player_id)
        .maybeSingle()
      if (taken) {
        await supabase
          .from('fantasy_waiver_claims')
          .update({
            status: 'failed',
            fail_reason: 'Another team had higher waiver priority',
            processed_at: new Date().toISOString(),
          })
          .eq('id', winner.id)
        continue
      }

      // A failed claim does NOT cost a waiver position — only an award does.
      // That is why this `continue` leaves stateByUser untouched: the same
      // manager is still the best-positioned one and comes straight back
      // round for his next choice.
      if (!(await applyWinningClaim(winner))) continue
      processed++
      await recordAward(winner)
    }
  }

  // The pool sweep that used to live here now runs in processLeagueWaivers'
  // finally block, so it also covers the early-return paths.
  logger.info({ leagueId, processed }, 'Waivers processed for league')
  return { processed }
}

/**
 * Sync current_week for all active fantasy leagues from Sleeper's NFL state.
 * Runs nightly at 3 AM ET. Only updates leagues whose current_week is behind.
 */
export async function rolloverFantasyWeek(sleeperWeek, sleeperSeason) {
  // Find all fantasy leagues that are in-season (draft completed, not yet finished).
  // fetchAll: past 1000 leagues, tail leagues silently stay stuck on the
  // previous current_week — no rollover, no next-week matchups score.
  //
  // The draft_status gate is about NOT rolling a traditional league that
  // hasn't drafted yet. Salary cap has no draft at all, so its draft_status
  // sits at 'pending' forever -- and filtering on 'completed' meant every
  // salary-cap league was silently excluded and pinned to current_week 1 for
  // the whole season. The Roster tab reads current_week, so the week 2 pool
  // was unreachable: it kept serving week 1, whose players are all locked.
  const leagues = await fetchAll(
    supabase
      .from('fantasy_settings')
      .select('league_id, current_week, season, format, draft_status, waiver_priority_week')
      .eq('season', sleeperSeason)
      .or('draft_status.eq.completed,format.eq.salary_cap')
      .order('league_id')
  )

  if (!leagues.length) return { updated: 0 }

  let updated = 0
  for (const league of leagues) {
    if (league.current_week < sleeperWeek) {
      await supabase
        .from('fantasy_settings')
        .update({ current_week: sleeperWeek })
        .eq('league_id', league.league_id)
      updated++
      // Reverse-standings waiver order for the new week. This is now the
      // BACKSTOP, not the primary path: refreshWaiverPriorityForCompletedWeek
      // normally does it hours earlier, when the last game goes final.
      //
      // Rolling to week N means standings through N-1, which is exactly the
      // number the finalize path stamps — so if it already ran, this skips
      // rather than recomputing on top of it. That matters because a claim
      // awarded Tuesday morning has already rolled its winner to the back,
      // and recomputing here would wipe that roll.
      const priorityWeek = sleeperWeek - 1
      if ((league.waiver_priority_week ?? 0) < priorityWeek) {
        try {
          await recomputeWaiverPriorityFromStandings(league.league_id)
          await supabase
            .from('fantasy_settings')
            .update({ waiver_priority_week: priorityWeek })
            .eq('league_id', league.league_id)
        } catch (err) {
          logger.error({ err, leagueId: league.league_id }, 'Waiver priority recompute failed')
        }
      }
    }
  }

  if (updated > 0) {
    logger.info({ sleeperWeek, sleeperSeason, updated }, 'Fantasy week rollover complete')
  }
  return { updated }
}

/**
 * Process every traditional fantasy league with pending claims.
 * Called by the weekly waiver cron.
 */
export async function processAllPendingWaivers() {
  const { data: leagues } = await supabase
    .from('fantasy_settings')
    .select('league_id, format, leagues!inner(status)')
    .eq('leagues.status', 'active')
    .neq('format', 'salary_cap')
  if (!leagues?.length) return
  for (const l of leagues) {
    try {
      await processLeagueWaivers(l.league_id)
    } catch (err) {
      logger.error({ err, leagueId: l.league_id }, 'processLeagueWaivers failed')
    }
  }
}

// =====================================================================
// TRADES
// =====================================================================

/**
 * Propose a trade. proposerItems = array of player_ids the proposer is sending,
 * receiverItems = array of player_ids the receiver is sending back.
 */
/**
 * Compute the effective roster cap for a league from fantasy_settings.roster_slots.
 * Excludes IR — IR players don't count against the roster cap the way active/bench
 * players do. Falls back to 16 if roster_slots isn't set (early-league default).
 */
function computeRosterCap(settings) {
  const slots = settings?.roster_slots
  if (!slots) return 16
  let cap = 0
  for (const [k, v] of Object.entries(slots)) {
    if (k === 'ir') continue
    cap += Number(v) || 0
  }
  return cap
}

/**
 * Validate a user's pre-committed drop list: every ID must be on their current
 * active roster (not IR) and none may be part of the trade itself. Returns
 * the actual roster count of valid drops (which may be fewer than requested
 * if the roster shifted since the drops were captured).
 */
async function validateDropList(leagueId, userId, dropPlayerIds, tradePlayerIds) {
  if (!dropPlayerIds?.length) return { validDropCount: 0 }
  const tradeSet = new Set(tradePlayerIds)
  for (const dpId of dropPlayerIds) {
    if (tradeSet.has(dpId)) {
      const err = new Error('Cannot drop a player involved in this trade')
      err.status = 400
      throw err
    }
  }
  const { data: dropRows } = await supabase
    .from('fantasy_rosters')
    .select('player_id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .in('player_id', dropPlayerIds)
  return { validDropCount: (dropRows || []).length, validDropIds: (dropRows || []).map((r) => r.player_id) }
}

export async function proposeTrade(leagueId, proposerUserId, receiverUserId, proposerPlayerIds, receiverPlayerIds, message, countersTradeId, proposerDropPlayerIds = []) {
  if (proposerUserId === receiverUserId) {
    const err = new Error("Can't trade with yourself")
    err.status = 400
    throw err
  }
  if (!proposerPlayerIds?.length && !receiverPlayerIds?.length) {
    const err = new Error('Trade must include at least one player')
    err.status = 400
    throw err
  }

  await assertNoIneligibleIR(leagueId, proposerUserId)

  // Playoff elimination lock: either party being eliminated kills the
  // trade. Check both proposer and receiver.
  const { data: memberships } = await supabase
    .from('league_members')
    .select('user_id, fantasy_eliminated_at')
    .eq('league_id', leagueId)
    .in('user_id', [proposerUserId, receiverUserId])
  const proposerMembership = memberships?.find(m => m.user_id === proposerUserId)
  const receiverMembership = memberships?.find(m => m.user_id === receiverUserId)
  if (proposerMembership?.fantasy_eliminated_at) {
    const err = new Error('Your season is over — you can no longer propose trades.')
    err.status = 400
    throw err
  }
  if (receiverMembership?.fantasy_eliminated_at) {
    const err = new Error("That manager's season is over — they can't accept trades.")
    err.status = 400
    throw err
  }

  // Check trade deadline + pull roster_slots for the cap check below.
  // The cap check via computeRosterCap reads settings.roster_slots — omitting
  // it here silently defaults to rosterCap=16, letting a real 15-slot fantasy
  // roster propose a 1-for-2 without a drop prompt.
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('trade_deadline, roster_slots')
    .eq('league_id', leagueId)
    .maybeSingle()
  if (settings?.trade_deadline) {
    // End of the PT sports day, not 23:59:59 UTC. The old form expired the
    // deadline at 6:59pm ET on its own date — mid-afternoon on the west
    // coast — so a league advertising "deadline: week 12" closed hours
    // before week 12's last game finished.
    const { endUtc } = sportsDayBoundsUtc(settings.trade_deadline)
    if (endUtc && new Date() > new Date(endUtc)) {
      const err = new Error('The trade deadline has passed')
      err.status = 400
      throw err
    }
  }

  // Verify all players belong to the right rosters
  const allPlayerIds = [...(proposerPlayerIds || []), ...(receiverPlayerIds || [])]
  const { data: rosters } = await supabase
    .from('fantasy_rosters')
    .select('user_id, player_id')
    .eq('league_id', leagueId)
    .in('player_id', allPlayerIds)

  const ownerByPlayer = {}
  for (const r of rosters || []) ownerByPlayer[r.player_id] = r.user_id

  for (const pid of proposerPlayerIds || []) {
    if (ownerByPlayer[pid] !== proposerUserId) {
      const err = new Error("You don't own all the players you're sending")
      err.status = 400
      throw err
    }
  }
  for (const pid of receiverPlayerIds || []) {
    if (ownerByPlayer[pid] !== receiverUserId) {
      const err = new Error("Receiver doesn't own one of the requested players")
      err.status = 400
      throw err
    }
  }

  // Proposer-side roster cap check. A 1-for-2, 2-for-3, or any N-for-M trade
  // where proposer receives more than they send would push the proposer's
  // roster over the cap unless they pre-commit to drop the delta.
  const proposerGets = (receiverPlayerIds || []).length
  const proposerSends = (proposerPlayerIds || []).length
  const proposerNetGain = proposerGets - proposerSends - (proposerDropPlayerIds?.length || 0)

  if (proposerNetGain > 0) {
    const { count: proposerRosterCount } = await supabase
      .from('fantasy_rosters')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', leagueId)
      .eq('user_id', proposerUserId)
      .neq('slot', 'ir')
    const rosterCap = computeRosterCap(settings)
    const afterTrade = (proposerRosterCount || 0) + proposerNetGain
    if (afterTrade > rosterCap) {
      const dropsNeeded = afterTrade - rosterCap
      const err = new Error(`You need to drop ${dropsNeeded} player${dropsNeeded > 1 ? 's' : ''} to propose this trade`)
      err.status = 400
      err.requires_drop = true
      err.drops_needed = dropsNeeded
      err.side = 'proposer'
      throw err
    }
  }

  // Validate the proposer's pre-committed drops (belong to them, not part
  // of the trade). We store the validated list so the approval path can
  // replay them cleanly without re-authorizing.
  const allTradePlayerIds = [...(proposerPlayerIds || []), ...(receiverPlayerIds || [])]
  await validateDropList(leagueId, proposerUserId, proposerDropPlayerIds, allTradePlayerIds)

  // Insert trade
  const { data: trade, error: tradeErr } = await supabase
    .from('fantasy_trades')
    .insert({
      league_id: leagueId,
      proposer_user_id: proposerUserId,
      receiver_user_id: receiverUserId,
      message: message || null,
      proposer_drop_player_ids: proposerDropPlayerIds || [],
    })
    .select()
    .single()
  if (tradeErr) throw tradeErr

  // Insert items
  const items = [
    ...(proposerPlayerIds || []).map((pid) => ({
      trade_id: trade.id,
      from_user_id: proposerUserId,
      to_user_id: receiverUserId,
      player_id: pid,
    })),
    ...(receiverPlayerIds || []).map((pid) => ({
      trade_id: trade.id,
      from_user_id: receiverUserId,
      to_user_id: proposerUserId,
      player_id: pid,
    })),
  ]
  if (items.length) {
    const { error: itemsErr } = await supabase.from('fantasy_trade_items').insert(items)
    if (itemsErr) throw itemsErr
  }

  // Notify the receiver
  try {
    const { createNotification } = await import('./notificationService.js')
    const { data: league } = await supabase.from('leagues').select('name').eq('id', leagueId).single()
    let messageText
    if (countersTradeId) {
      const { data: proposer } = await supabase.from('users').select('display_name, username').eq('id', proposerUserId).single()
      const proposerName = proposer?.display_name || proposer?.username || 'a manager'
      messageText = `${proposerName} countered your trade in ${league?.name || 'your league'}`
    } else {
      messageText = `You have a new trade proposal in ${league?.name || 'your league'}`
    }
    await createNotification(
      receiverUserId,
      'fantasy_trade_proposed',
      messageText,
      { leagueId, tradeId: trade.id, actorId: proposerUserId, countersTradeId: countersTradeId || undefined },
    )
  } catch (err) {
    logger.error({ err, tradeId: trade.id }, 'Failed to send trade notification')
  }

  return trade
}

/**
 * Accept a pending trade. Atomically swaps player ownership.
 */
export async function acceptTrade(tradeId, userId, dropPlayerIds = []) {
  const { data: trade } = await supabase
    .from('fantasy_trades')
    .select('*, fantasy_trade_items(*)')
    .eq('id', tradeId)
    .single()
  if (!trade) {
    const err = new Error('Trade not found')
    err.status = 404
    throw err
  }
  if (trade.status !== 'pending') {
    const err = new Error(`Trade is already ${trade.status}`)
    err.status = 400
    throw err
  }
  if (trade.receiver_user_id !== userId) {
    const err = new Error('Only the receiver can accept this trade')
    err.status = 403
    throw err
  }

  // Playoff elimination lock: if either party got eliminated between
  // trade proposal and acceptance, block the accept. Common edge case:
  // trade proposed Sunday morning, receiver's team loses that afternoon,
  // receiver tries to accept Monday.
  const { data: acceptMemberships } = await supabase
    .from('league_members')
    .select('user_id, fantasy_eliminated_at')
    .eq('league_id', trade.league_id)
    .in('user_id', [trade.proposer_user_id, trade.receiver_user_id])
  const proposerEliminated = acceptMemberships?.find(m => m.user_id === trade.proposer_user_id)?.fantasy_eliminated_at
  const receiverEliminated = acceptMemberships?.find(m => m.user_id === trade.receiver_user_id)?.fantasy_eliminated_at
  if (proposerEliminated || receiverEliminated) {
    const err = new Error("This trade can no longer be accepted — one of the parties' season is over.")
    err.status = 400
    throw err
  }

  await assertNoIneligibleIR(trade.league_id, userId)

  // Check trade deadline
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('trade_deadline, trade_review, roster_slots')
    .eq('league_id', trade.league_id)
    .maybeSingle()
  if (settings?.trade_deadline) {
    // End of the PT sports day, not 23:59:59 UTC. The old form expired the
    // deadline at 6:59pm ET on its own date — mid-afternoon on the west
    // coast — so a league advertising "deadline: week 12" closed hours
    // before week 12's last game finished.
    const { endUtc } = sportsDayBoundsUtc(settings.trade_deadline)
    if (endUtc && new Date() > new Date(endUtc)) {
      const err = new Error('The trade deadline has passed')
      err.status = 400
      throw err
    }
  }

  // Check if either side would exceed roster cap after the trade
  const items = trade.fantasy_trade_items || []
  const receiverGets = items.filter((i) => i.to_user_id === userId).length
  const receiverSends = items.filter((i) => i.from_user_id === userId).length
  const netGain = receiverGets - receiverSends - dropPlayerIds.length

  if (netGain > 0) {
    // Count receiver's current active roster (exclude IR)
    const { count: currentCount } = await supabase
      .from('fantasy_rosters')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', trade.league_id)
      .eq('user_id', userId)
      .neq('slot', 'ir')

    const slots = settings?.roster_slots
    let rosterCap = 16
    if (slots) {
      rosterCap = 0
      for (const [k, v] of Object.entries(slots)) {
        if (k === 'ir') continue
        rosterCap += Number(v) || 0
      }
    }

    const afterTrade = (currentCount || 0) + netGain
    if (afterTrade > rosterCap) {
      const dropsNeeded = afterTrade - rosterCap
      const err = new Error(`You need to drop ${dropsNeeded} player${dropsNeeded > 1 ? 's' : ''} to accept this trade`)
      err.status = 400
      err.requires_drop = true
      err.drops_needed = dropsNeeded
      throw err
    }
  }

  // Validate drop players belong to the user and aren't part of the trade
  if (dropPlayerIds.length > 0) {
    const tradePlayerIds = new Set(items.map((i) => i.player_id))
    for (const dpId of dropPlayerIds) {
      if (tradePlayerIds.has(dpId)) {
        const err = new Error('Cannot drop a player involved in this trade')
        err.status = 400
        throw err
      }
    }
    const { data: dropRows } = await supabase
      .from('fantasy_rosters')
      .select('player_id')
      .eq('league_id', trade.league_id)
      .eq('user_id', userId)
      .in('player_id', dropPlayerIds)
    if ((dropRows || []).length !== dropPlayerIds.length) {
      const err = new Error('One or more drop players are not on your roster')
      err.status = 400
      throw err
    }
  }

  // Commissioner review: set to pending_review instead of executing immediately.
  // Persist receiver_drop_player_ids so the approval path can execute them
  // — prior code silently discarded these, then _executeTrade's defensive
  // cap re-check would fire at approval time with "refresh and retry".
  if (settings?.trade_review === 'commissioner') {
    await supabase
      .from('fantasy_trades')
      .update({
        status: 'pending_review',
        responded_at: new Date().toISOString(),
        receiver_drop_player_ids: dropPlayerIds || [],
      })
      .eq('id', tradeId)

    // Notify the commissioner
    try {
      const { createNotification } = await import('./notificationService.js')
      const { data: league } = await supabase.from('leagues').select('name, commissioner_id').eq('id', trade.league_id).single()
      if (league?.commissioner_id) {
        await createNotification(
          league.commissioner_id,
          'fantasy_trade_proposed',
          `A trade in ${league.name} needs your approval`,
          { leagueId: trade.league_id, tradeId, needsReview: true },
        )
      }
      // Also notify proposer that trade is pending review
      await createNotification(
        trade.proposer_user_id,
        'fantasy_trade_accepted',
        `Your trade in ${league?.name || 'your league'} was accepted — awaiting commissioner approval`,
        { leagueId: trade.league_id, tradeId, actorId: userId },
      )
    } catch (err) {
      logger.error({ err }, 'Failed to send trade review notifications')
    }

    return { pending_review: true }
  }

  // No review needed — execute immediately
  // Direct execute (no commissioner review): receiver's drops came fresh
  // from the accept API call, proposer's drops were persisted at propose
  // time. Pass the fresh receiver drops as an override.
  return _executeTrade(tradeId, trade, userId, { overrideReceiverDrops: dropPlayerIds })
}

/**
 * Execute a trade: swap player ownership and log transactions.
 * Called by acceptTrade (when no review) or approveTrade (commissioner approval).
 */
async function _executeTrade(tradeId, trade, actorId, options = {}) {
  // Drops come from two places depending on the call site:
  //  - approveTrade (commissioner path): both proposer + receiver drops were
  //    persisted onto the trade row at their respective propose/accept moments.
  //  - acceptTrade (direct-execute path, no commissioner review): the receiver's
  //    drops are fresh from the accept API call. Proposer's drops were still
  //    persisted at propose time.
  //
  // options.overrideReceiverDrops lets acceptTrade inject the fresh drops
  // without doing an extra trade-row update round-trip. If omitted, we use
  // whatever's on the trade row.
  const proposerDropPlayerIds = trade.proposer_drop_player_ids || []
  const receiverDropPlayerIds = options.overrideReceiverDrops ?? (trade.receiver_drop_player_ids || [])

  // Defensive cap re-check at execution time. The client's drop-modal flow
  // is the user-facing safeguard, but if anything bypasses or misbehaves
  // (stale UI build, transient API error swallowed silently, commissioner
  // approving a trade whose receiver's roster changed during review, etc.),
  // we still refuse to put either side over the roster cap. Belt and
  // suspenders — the silent over-cap bug from 2026-06-20 should never be
  // possible to repeat even if the front-end ships a regression.
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('roster_slots')
    .eq('league_id', trade.league_id)
    .maybeSingle()
  const rosterCap = computeRosterCap(settings)
  const items = trade.fantasy_trade_items || []
  const usernameCache = {}
  async function getUsername(uid) {
    if (usernameCache[uid]) return usernameCache[uid]
    const { data } = await supabase.from('users').select('username, display_name').eq('id', uid).single()
    const name = data?.display_name || data?.username || 'that manager'
    usernameCache[uid] = name
    return name
  }

  // Per-user drops map for cap math + downstream apply loop.
  const dropsByUser = {
    [trade.proposer_user_id]: proposerDropPlayerIds,
    [trade.receiver_user_id]: receiverDropPlayerIds,
  }

  // Both sides could be affected — the receiver typically grows in an
  // N-for-M trade where M > N, but any swap could put either user over cap.
  for (const userId of [trade.proposer_user_id, trade.receiver_user_id]) {
    const gets = items.filter((i) => i.to_user_id === userId).length
    const sends = items.filter((i) => i.from_user_id === userId).length
    const userDrops = (dropsByUser[userId] || []).length
    const netGain = gets - sends - userDrops
    if (netGain <= 0) continue
    const { count: currentCount } = await supabase
      .from('fantasy_rosters')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', trade.league_id)
      .eq('user_id', userId)
      .neq('slot', 'ir')
    const afterTrade = (currentCount || 0) + netGain
    if (afterTrade > rosterCap) {
      logger.error({ tradeId, userId, currentCount, netGain, rosterCap, afterTrade }, 'Trade execution: user would exceed roster cap — aborting')
      const overBy = afterTrade - rosterCap
      const name = await getUsername(userId)
      const err = new Error(
        `${name}'s roster changed after this trade was set up — they need to drop ${overBy} more player${overBy > 1 ? 's' : ''} before you can approve. Ask them to drop from their Players tab, or veto this trade.`
      )
      err.status = 400
      err.roster_over_cap = true
      err.target_user_name = name
      err.drops_needed = overBy
      throw err
    }
  }

  // Re-validate every drop is still on the user's roster and not part of
  // the trade. Between propose/accept and approval, the user could have
  // waived the player themselves, or committed the same player to another
  // trade. If invalid, surface a clear commissioner-facing message.
  const tradePlayerIds = items.map((i) => i.player_id)
  for (const [userId, drops] of Object.entries(dropsByUser)) {
    if (!drops.length) continue
    const { validDropCount } = await validateDropList(trade.league_id, userId, drops, tradePlayerIds)
    if (validDropCount !== drops.length) {
      const name = await getUsername(userId)
      const err = new Error(
        `${name}'s pre-committed drops are no longer on their roster — ask them to re-open the trade and update, or veto.`
      )
      err.status = 400
      throw err
    }
  }

  // Apply drops on both sides. Mossyou hit a real incident on 2026-06-20:
  // trade swap succeeded but the drop silently no-op'd, leaving them with
  // an extra player past the roster cap. Fixed by scoping the delete to
  // (league_id, user_id, in player_id), awaiting the count, and inserting
  // the transaction record only on confirmed success.
  for (const [userId, drops] of Object.entries(dropsByUser)) {
    if (!drops.length) continue
    // Snapshot acquired_at so addToWaiverPool honors the just-added rule.
    const { data: dropRows } = await supabase
      .from('fantasy_rosters')
      .select('player_id, acquired_at')
      .eq('league_id', trade.league_id)
      .eq('user_id', userId)
      .in('player_id', drops)
    const acquiredAtByPlayer = {}
    for (const r of dropRows || []) acquiredAtByPlayer[r.player_id] = r.acquired_at

    const { error: dropErr, count: deletedCount } = await supabase
      .from('fantasy_rosters')
      .delete({ count: 'exact' })
      .eq('league_id', trade.league_id)
      .eq('user_id', userId)
      .in('player_id', drops)

    if (dropErr) {
      logger.error({ err: dropErr, tradeId, userId, drops }, 'Trade drop: delete failed')
      throw dropErr
    }
    if ((deletedCount ?? 0) !== drops.length) {
      logger.error({ tradeId, userId, drops, deletedCount }, 'Trade drop: deleted row count mismatch')
      const err = new Error('Failed to drop the selected player(s) — refresh and try again')
      err.status = 500
      throw err
    }

    await addToWaiverPool(trade.league_id, drops, 'dropped', acquiredAtByPlayer)

    const dropTxns = drops.map((pid) => ({
      league_id: trade.league_id,
      user_id: userId,
      type: 'drop',
      player_id: pid,
      trade_id: tradeId,
    }))
    await supabase.from('fantasy_transactions').insert(dropTxns)
  }

  // Apply the swap: update fantasy_rosters.user_id for each item
  for (const item of trade.fantasy_trade_items || []) {
    const { error } = await supabase
      .from('fantasy_rosters')
      .update({ user_id: item.to_user_id, slot: 'bench' })
      .eq('league_id', trade.league_id)
      .eq('player_id', item.player_id)
    if (error) {
      logger.error({ error, tradeId, playerId: item.player_id }, 'Failed to apply trade item')
      throw error
    }
  }

  // Promote bench-eligible players into any starter slots vacated by the
  // trade. Without this, the rosters end up with empty starter slots while
  // the new players sit on the bench — which makes the cap check trip on
  // the next add even though the lineup looks like it has room.
  try {
    await fillEmptyStarterSlots(trade.league_id, trade.proposer_user_id)
    await fillEmptyStarterSlots(trade.league_id, trade.receiver_user_id)
  } catch (err) {
    logger.error({ err, tradeId }, 'Failed to refill starter slots after trade')
  }

  // Snapshot status before we flip it so we can decide whether to send the
  // "accepted by X" notification. Direct accepts (status === 'pending')
  // fire it; commissioner approvals (status === 'pending_review') skip it
  // since approveTrade sends its own clearer "approved by commissioner"
  // notification right after this returns.
  const wasDirectAccept = trade.status === 'pending'

  await supabase
    .from('fantasy_trades')
    .update({ status: 'accepted', responded_at: new Date().toISOString() })
    .eq('id', tradeId)

  if (wasDirectAccept) {
    try {
      const { createNotification } = await import('./notificationService.js')
      const { data: league } = await supabase.from('leagues').select('name').eq('id', trade.league_id).single()
      const { data: accepter } = await supabase.from('users').select('display_name, username').eq('id', actorId).single()
      const accepterName = accepter?.display_name || accepter?.username || 'a manager'
      await createNotification(
        trade.proposer_user_id,
        'fantasy_trade_accepted',
        `Your trade proposal in ${league?.name || 'your league'} was accepted by ${accepterName}`,
        { leagueId: trade.league_id, tradeId, actorId },
      )
    } catch (err) {
      logger.error({ err }, 'Failed to send trade-accepted notification')
    }
  }

  // Log trade transactions
  const txns = (trade.fantasy_trade_items || []).map((item) => ({
    league_id: trade.league_id,
    user_id: item.from_user_id,
    type: 'trade_send',
    player_id: item.player_id,
    trade_id: tradeId,
  }))
  txns.push(...(trade.fantasy_trade_items || []).map((item) => ({
    league_id: trade.league_id,
    user_id: item.to_user_id,
    type: 'trade_receive',
    player_id: item.player_id,
    trade_id: tradeId,
  })))
  if (txns.length) await supabase.from('fantasy_transactions').insert(txns)

  return { accepted: true }
}

/**
 * Commissioner approves a pending_review trade. Executes the swap.
 */
export async function approveTrade(tradeId, commissionerId) {
  const { data: trade } = await supabase
    .from('fantasy_trades')
    .select('*, fantasy_trade_items(*)')
    .eq('id', tradeId)
    .single()
  if (!trade) { const err = new Error('Trade not found'); err.status = 404; throw err }
  if (trade.status !== 'pending_review') {
    const err = new Error(`Trade is ${trade.status}, not pending review`)
    err.status = 400
    throw err
  }

  // Verify commissioner
  const { data: league } = await supabase.from('leagues').select('commissioner_id, name').eq('id', trade.league_id).single()
  if (league?.commissioner_id !== commissionerId) {
    const err = new Error('Only the commissioner can approve trades')
    err.status = 403
    throw err
  }

  const result = await _executeTrade(tradeId, trade, commissionerId)

  // Notify both parties — both were participants, so personalize each one
  try {
    const { createNotification } = await import('./notificationService.js')
    const message = `Your trade in ${league.name} was approved by the commissioner`
    await createNotification(
      trade.proposer_user_id,
      'fantasy_trade_approved',
      message,
      { leagueId: trade.league_id, tradeId },
    )
    await createNotification(
      trade.receiver_user_id,
      'fantasy_trade_approved',
      message,
      { leagueId: trade.league_id, tradeId },
    )
  } catch (err) {
    logger.error({ err }, 'Failed to send trade-approved notifications')
  }

  return result
}

/**
 * Commissioner vetoes a trade (pending or pending_review).
 */
export async function vetoTrade(tradeId, commissionerId, reason) {
  const { data: trade } = await supabase
    .from('fantasy_trades')
    .select('*')
    .eq('id', tradeId)
    .single()
  if (!trade) { const err = new Error('Trade not found'); err.status = 404; throw err }
  if (trade.status !== 'pending' && trade.status !== 'pending_review') {
    const err = new Error(`Can only veto pending trades, this trade is ${trade.status}`)
    err.status = 400
    throw err
  }

  const { data: league } = await supabase.from('leagues').select('commissioner_id, name').eq('id', trade.league_id).single()
  if (league?.commissioner_id !== commissionerId) {
    const err = new Error('Only the commissioner can veto trades')
    err.status = 403
    throw err
  }

  const trimmedReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : null
  await supabase
    .from('fantasy_trades')
    .update({
      status: 'vetoed',
      responded_at: new Date().toISOString(),
      veto_reason: trimmedReason || null,
    })
    .eq('id', tradeId)

  // Both parties were participants — same wording for both.
  try {
    const { createNotification } = await import('./notificationService.js')
    const message = `Your trade in ${league.name} was vetoed by the commissioner`
    await createNotification(
      trade.proposer_user_id,
      'fantasy_trade_vetoed',
      message,
      { leagueId: trade.league_id, tradeId, hasReason: !!trimmedReason },
    )
    await createNotification(
      trade.receiver_user_id,
      'fantasy_trade_vetoed',
      message,
      { leagueId: trade.league_id, tradeId, hasReason: !!trimmedReason },
    )
  } catch (err) {
    logger.error({ err }, 'Failed to send trade-vetoed notifications')
  }

  return { vetoed: true, veto_reason: trimmedReason || null }
}

export async function declineTrade(tradeId, userId) {
  const { data: trade } = await supabase
    .from('fantasy_trades')
    .select('*')
    .eq('id', tradeId)
    .single()
  if (!trade) {
    const err = new Error('Trade not found')
    err.status = 404
    throw err
  }
  if (trade.status !== 'pending') {
    const err = new Error(`Trade is already ${trade.status}`)
    err.status = 400
    throw err
  }
  if (trade.receiver_user_id !== userId) {
    const err = new Error('Only the receiver can decline this trade')
    err.status = 403
    throw err
  }

  await supabase
    .from('fantasy_trades')
    .update({ status: 'declined', responded_at: new Date().toISOString() })
    .eq('id', tradeId)

  try {
    const { createNotification } = await import('./notificationService.js')
    const { data: league } = await supabase.from('leagues').select('name').eq('id', trade.league_id).single()
    const { data: decliner } = await supabase.from('users').select('display_name, username').eq('id', userId).single()
    const declinerName = decliner?.display_name || decliner?.username || 'a manager'
    await createNotification(
      trade.proposer_user_id,
      'fantasy_trade_declined',
      `Your trade proposal in ${league?.name || 'your league'} was declined by ${declinerName}`,
      { leagueId: trade.league_id, tradeId, actorId: userId },
    )
  } catch (err) {
    logger.error({ err }, 'Failed to send trade-declined notification')
  }

  return { declined: true }
}

export async function counterTrade(tradeId, userId) {
  const { data: trade } = await supabase
    .from('fantasy_trades')
    .select('*')
    .eq('id', tradeId)
    .single()
  if (!trade) {
    const err = new Error('Trade not found')
    err.status = 404
    throw err
  }
  if (trade.status !== 'pending') {
    const err = new Error(`Trade is already ${trade.status}`)
    err.status = 400
    throw err
  }
  if (trade.receiver_user_id !== userId) {
    const err = new Error('Only the receiver can counter this trade')
    err.status = 403
    throw err
  }

  await supabase
    .from('fantasy_trades')
    .update({ status: 'countered', responded_at: new Date().toISOString() })
    .eq('id', tradeId)

  // No notification fired here — the followup proposeTrade call (which
  // always immediately follows from the counter modal) sends a single
  // counter-aware notification instead.
  return { countered: true }
}

export async function cancelTrade(tradeId, userId) {
  const { data: trade } = await supabase.from('fantasy_trades').select('*').eq('id', tradeId).single()
  if (!trade) {
    const err = new Error('Trade not found')
    err.status = 404
    throw err
  }
  if (trade.proposer_user_id !== userId) {
    const err = new Error('Only the proposer can cancel this trade')
    err.status = 403
    throw err
  }
  if (trade.status !== 'pending') {
    const err = new Error(`Trade is already ${trade.status}`)
    err.status = 400
    throw err
  }
  await supabase
    .from('fantasy_trades')
    .update({ status: 'cancelled', responded_at: new Date().toISOString() })
    .eq('id', tradeId)
  return { cancelled: true }
}

export async function getTradesForLeague(leagueId) {
  const { data, error } = await supabase
    .from('fantasy_trades')
    .select(`
      *,
      proposer:users!fantasy_trades_proposer_user_id_fkey(id, username, display_name, avatar_url, avatar_emoji),
      receiver:users!fantasy_trades_receiver_user_id_fkey(id, username, display_name, avatar_url, avatar_emoji),
      fantasy_trade_items(*, nfl_players(id, full_name, position, team, headshot_url))
    `)
    .eq('league_id', leagueId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}

/**
 * Generate playoff bracket matchups for a traditional fantasy league.
 *
 * Called once when the regular season ends. Reads playoff_teams,
 * playoff_start_week, and championship_week from settings, then seeds
 * the bracket based on regular-season standings (using the same
 * tiebreakers as final standings).
 *
 * Single-elimination. With N playoff teams:
 *   - 4 teams: 2 rounds (semis + champ)   → start week + 1 wk
 *   - 6 teams: 3 rounds (top 2 byes + QF + SF + champ) → start week + 2 wks
 *   - 8 teams: 3 rounds (QF + SF + champ) → start week + 2 wks
 *
 * Inserts new fantasy_matchups for each round. Round 1 (start_week)
 * matchups have known users seeded by rank. Later rounds are placeholders
 * — the user-id columns get filled when the prior round completes.
 */
// =====================================================================
// Fantasy Playoff Bracket — Full lifecycle
// =====================================================================

// Static bracket definitions: which bracket_position feeds into which
// Format: { winners: { source_bp: [target_bp, 'home'|'away'] }, losers: { ... } }
const BRACKET_DEFS = {
  4: {
    rounds: 2,
    // Round 1: bp1 = 1v4, bp2 = 2v3
    // Round 2: bp3 = championship, bp4 = consolation (3rd place)
    firstRound: [
      { bp: 1, seedHome: 1, seedAway: 4 },
      { bp: 2, seedHome: 2, seedAway: 3 },
    ],
    future: [
      { bp: 3, round: 2, consolation: false }, // Championship
      { bp: 4, round: 2, consolation: true },  // 3rd place
    ],
    winners: { 1: [3, 'home'], 2: [3, 'away'] },
    losers:  { 1: [4, 'home'], 2: [4, 'away'] },
    championshipBp: 3,
  },
  6: {
    rounds: 3,
    // Round 1: bp1 = 3v6, bp2 = 4v5 (seeds 1,2 get byes)
    // Round 2: bp3 = 1 vs W(bp2), bp4 = 2 vs W(bp1)
    // Round 2 consolation: bp5 = L(bp1) vs L(bp2)
    // Round 3: bp6 = championship, bp7 = consolation (3rd place)
    firstRound: [
      { bp: 1, seedHome: 3, seedAway: 6 },
      { bp: 2, seedHome: 4, seedAway: 5 },
    ],
    byes: [
      { bp: 3, round: 2, seedHome: 1, consolation: false }, // seed 1 gets bye → home in round 2
      { bp: 4, round: 2, seedHome: 2, consolation: false }, // seed 2 gets bye → home in round 2
    ],
    future: [
      { bp: 5, round: 2, consolation: true },  // Consolation R1
      { bp: 6, round: 3, consolation: false },  // Championship
      { bp: 7, round: 3, consolation: true },   // 3rd place
    ],
    winners: { 1: [4, 'away'], 2: [3, 'away'], 3: [6, 'home'], 4: [6, 'away'] },
    losers:  { 1: [5, 'home'], 2: [5, 'away'], 3: [7, 'home'], 4: [7, 'away'] },
    championshipBp: 6,
  },
  8: {
    rounds: 3,
    // Round 1: bp1=1v8, bp2=4v5, bp3=3v6, bp4=2v7
    // Round 2: bp5=W1vW2, bp6=W3vW4, bp7=L1vL2(cons), bp8=L3vL4(cons)
    // Round 3: bp9=champ, bp10=3rd place(cons), bp11=5th place(cons)
    firstRound: [
      { bp: 1, seedHome: 1, seedAway: 8 },
      { bp: 2, seedHome: 4, seedAway: 5 },
      { bp: 3, seedHome: 3, seedAway: 6 },
      { bp: 4, seedHome: 2, seedAway: 7 },
    ],
    future: [
      { bp: 5, round: 2, consolation: false },
      { bp: 6, round: 2, consolation: false },
      { bp: 7, round: 2, consolation: true },
      { bp: 8, round: 2, consolation: true },
      { bp: 9, round: 3, consolation: false },  // Championship
      { bp: 10, round: 3, consolation: true },   // 3rd place
      { bp: 11, round: 3, consolation: true },   // 5th place
    ],
    winners: { 1: [5, 'home'], 2: [5, 'away'], 3: [6, 'home'], 4: [6, 'away'], 5: [9, 'home'], 6: [9, 'away'], 7: [11, 'home'], 8: [11, 'away'] },
    losers:  { 1: [7, 'home'], 2: [7, 'away'], 3: [8, 'home'], 4: [8, 'away'], 5: [10, 'home'], 6: [10, 'away'] },
    championshipBp: 9,
  },
}

/**
 * After a regular-season week settles, check whether any team has
 * mathematically clinched a playoff spot — meaning they'd make the
 * playoffs even if they lose every remaining regular-season game.
 *
 * Conservative check (no false positives): a team X is clinched iff
 * fewer than playoff_teams other teams could catch or pass X's current
 * win total by regular-season end. Ignores tiebreakers on the safe
 * side — a team tied to X on wins is treated as "could pass X".
 *
 * Sets fantasy_clinched_at on league_members (only once) and sends
 * a fantasy_playoff_clinched notification on the moment it flips.
 */
export async function checkAndMarkClinch(leagueId, weekJustCompleted) {
  const settings = await getFantasySettings(leagueId)
  if (!settings || settings.format === 'salary_cap') return
  const playoffTeams = settings.playoff_teams || 4
  const startWeek = settings.playoff_start_week || 15
  const weeksRemaining = startWeek - weekJustCompleted - 1
  if (weeksRemaining < 0) return // Playoffs already generated or in progress

  const standings = await getFantasyStandings(leagueId)
  if (!standings?.length) return

  // Pull current clinch stamps to skip already-clinched teams
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id, fantasy_clinched_at')
    .eq('league_id', leagueId)
  const clinchedMap = new Map((members || []).map(m => [m.user_id, m.fantasy_clinched_at]))

  const newlyClinched = []
  for (const s of standings) {
    if (clinchedMap.get(s.user_id)) continue
    // Count teams (excluding s) that could finish with wins >= s.wins.
    // If fewer than playoff_teams such teams exist, s is guaranteed a
    // playoff spot — everyone else can't possibly pass them.
    let couldCatchCount = 0
    for (const other of standings) {
      if (other.user_id === s.user_id) continue
      const otherMax = (other.wins || 0) + weeksRemaining
      if (otherMax >= (s.wins || 0)) couldCatchCount++
    }
    if (couldCatchCount < playoffTeams) {
      newlyClinched.push(s.user_id)
    }
  }

  if (!newlyClinched.length) return

  const stampAt = new Date().toISOString()
  await supabase
    .from('league_members')
    .update({ fantasy_clinched_at: stampAt })
    .eq('league_id', leagueId)
    .in('user_id', newlyClinched)
    .is('fantasy_clinched_at', null)

  try {
    const { createNotification } = await import('./notificationService.js')
    for (const uid of newlyClinched) {
      await createNotification(uid, 'fantasy_playoff_clinched',
        "You've clinched a playoff spot! Congrats.",
        { leagueId, week: weekJustCompleted, earlyClinch: true })
    }
  } catch (err) {
    logger.error({ err, leagueId }, 'Failed to send early-clinch notifications')
  }

  logger.info({ leagueId, week: weekJustCompleted, count: newlyClinched.length }, 'Early playoff clinch fired')
}

export async function generatePlayoffBracket(leagueId) {
  const settings = await getFantasySettings(leagueId)
  if (!settings || settings.format === 'salary_cap') return null

  const playoffTeams = settings.playoff_teams || 4
  const startWeek = settings.playoff_start_week || 15
  const def = BRACKET_DEFS[playoffTeams]
  if (!def) {
    logger.warn({ leagueId, playoffTeams }, 'Unsupported playoff bracket size')
    return null
  }

  // Avoid double-generating
  const { data: existing } = await supabase
    .from('fantasy_matchups')
    .select('id')
    .eq('league_id', leagueId)
    .gte('week', startWeek)
    .limit(1)
  if (existing?.length) {
    logger.info({ leagueId }, 'Playoff matchups already exist, skipping')
    return null
  }

  // Compute regular-season standings
  const { data: regSeasonMatchups } = await supabase
    .from('fantasy_matchups')
    .select('home_user_id, away_user_id, home_points, away_points, status')
    .eq('league_id', leagueId)
    .lt('week', startWeek)
    .eq('status', 'completed')

  if (!regSeasonMatchups?.length) {
    logger.warn({ leagueId }, 'Cannot generate playoff bracket — no completed regular-season matchups')
    return null
  }

  const userStats = {}
  const h2hWins = {}
  for (const m of regSeasonMatchups) {
    for (const uid of [m.home_user_id, m.away_user_id]) {
      if (!userStats[uid]) userStats[uid] = { user_id: uid, wins: 0, losses: 0, pf: 0, pa: 0 }
      if (!h2hWins[uid]) h2hWins[uid] = {}
    }
    userStats[m.home_user_id].pf += Number(m.home_points)
    userStats[m.away_user_id].pf += Number(m.away_points)
    userStats[m.home_user_id].pa += Number(m.away_points)
    userStats[m.away_user_id].pa += Number(m.home_points)
    if (m.home_points > m.away_points) {
      userStats[m.home_user_id].wins++; userStats[m.away_user_id].losses++
      h2hWins[m.home_user_id][m.away_user_id] = (h2hWins[m.home_user_id][m.away_user_id] || 0) + 1
    } else if (m.away_points > m.home_points) {
      userStats[m.away_user_id].wins++; userStats[m.home_user_id].losses++
      h2hWins[m.away_user_id][m.home_user_id] = (h2hWins[m.away_user_id][m.home_user_id] || 0) + 1
    }
  }

  const sorted = Object.values(userStats).sort((a, b) => {
    if (b.wins !== a.wins) return b.wins - a.wins
    const aBeatB = h2hWins[a.user_id]?.[b.user_id] || 0
    const bBeatA = h2hWins[b.user_id]?.[a.user_id] || 0
    if (aBeatB !== bBeatA) return bBeatA - aBeatB
    if (b.pf !== a.pf) return b.pf - a.pf
    return a.pa - b.pa
  })

  const seeds = sorted.slice(0, playoffTeams)
  const seedMap = {} // seed number (1-indexed) → user_id
  seeds.forEach((s, i) => { seedMap[i + 1] = s.user_id })

  const inserts = []

  // Round 1 matchups (with actual users)
  for (const m of def.firstRound) {
    inserts.push({
      league_id: leagueId, week: startWeek, round: 1, bracket_position: m.bp,
      home_user_id: seedMap[m.seedHome] || null, away_user_id: seedMap[m.seedAway] || null,
      seed_home: m.seedHome, seed_away: m.seedAway, is_consolation: false,
    })
  }

  // Bye entries (6-team: seeds 1,2 pre-placed in round 2)
  if (def.byes) {
    for (const b of def.byes) {
      inserts.push({
        league_id: leagueId, week: startWeek + b.round - 1, round: b.round, bracket_position: b.bp,
        home_user_id: seedMap[b.seedHome] || null, away_user_id: null,
        seed_home: b.seedHome, seed_away: null, is_consolation: b.consolation || false,
      })
    }
  }

  // Future rounds (TBD matchups with NULL users)
  for (const f of def.future || []) {
    inserts.push({
      league_id: leagueId, week: startWeek + f.round - 1, round: f.round, bracket_position: f.bp,
      home_user_id: null, away_user_id: null,
      seed_home: null, seed_away: null, is_consolation: f.consolation || false,
    })
  }

  const { error } = await supabase.from('fantasy_matchups').insert(inserts)
  if (error) {
    logger.error({ error, leagueId }, 'Failed to insert playoff bracket')
    return null
  }

  // Send clinched/missed notifications
  const allUserIds = Object.values(userStats).map(s => s.user_id)
  const playoffUserIds = new Set(seeds.map(s => s.user_id))

  // Stamp the clinch for everyone who made it.
  //
  // checkAndMarkClinch only fires for a team MATHEMATICALLY safe with weeks
  // still to play, so a team that clinched on the final week never got a
  // stamp — and the green asterisk in the standings reads fantasy_clinched_at.
  // The result was a finished regular season where only the early clinchers
  // were marked (JMI: 3 of 6). By the time we are here the field is settled,
  // so every seed has clinched by definition.
  //
  // .is(null) keeps an earlier, truer stamp — this is a backstop for the
  // teams checkAndMarkClinch could not reach, not a re-stamp of the season.
  try {
    await supabase
      .from('league_members')
      .update({ fantasy_clinched_at: new Date().toISOString() })
      .eq('league_id', leagueId)
      .in('user_id', [...playoffUserIds])
      .is('fantasy_clinched_at', null)
  } catch (err) {
    logger.error({ err, leagueId }, 'Failed to stamp playoff clinch on bracket generation')
  }

  try {
    const { createNotification } = await import('./notificationService.js')

    for (const uid of allUserIds) {
      if (playoffUserIds.has(uid)) {
        const seed = seeds.findIndex(s => s.user_id === uid) + 1
        await createNotification(uid, 'fantasy_playoff_clinched',
          `You clinched the #${seed} seed in the playoffs!`,
          { leagueId, seed })
      } else {
        await createNotification(uid, 'fantasy_playoff_missed',
          'Your season is over — you missed the playoffs.',
          { leagueId })
      }
    }
  } catch (err) {
    logger.error({ err }, 'Failed to send playoff clinch/miss notifications')
  }

  // Mark non-playoff members as eliminated — they can't add/drop/trade
  // for the rest of the league. Playoff qualifiers get their elimination
  // stamp later, at the end of their last playoff week if they lose out
  // (see advancePlayoffRound).
  const nonPlayoffUserIds = allUserIds.filter(uid => !playoffUserIds.has(uid))
  if (nonPlayoffUserIds.length) {
    await supabase
      .from('league_members')
      .update({ fantasy_eliminated_at: new Date().toISOString() })
      .eq('league_id', leagueId)
      .in('user_id', nonPlayoffUserIds)
      .is('fantasy_eliminated_at', null)
  }

  logger.info({ leagueId, playoffTeams, startWeek, generated: inserts.length }, 'Full playoff bracket generated')
  return { generated: inserts.length, seeds: seeds.map((s, i) => ({ user_id: s.user_id, seed: i + 1, wins: s.wins, losses: s.losses })) }
}

/**
 * After a playoff week's matchups finalize, advance winners to the next round
 * and place losers in consolation matchups. If the championship game just
 * completed, trigger league completion.
 */
export async function advancePlayoffRound(leagueId, week) {
  const settings = await getFantasySettings(leagueId)
  if (!settings || settings.format === 'salary_cap') return

  const playoffTeams = settings.playoff_teams || 4
  const def = BRACKET_DEFS[playoffTeams]
  if (!def) return

  // Get all completed playoff matchups for this week (that have users assigned)
  const { data: completedMatchups } = await supabase
    .from('fantasy_matchups')
    .select('id, bracket_position, home_user_id, away_user_id, home_points, away_points, seed_home, seed_away, is_consolation, status')
    .eq('league_id', leagueId)
    .eq('week', week)
    .eq('status', 'completed')
    .not('round', 'is', null)

  if (!completedMatchups?.length) return

  // Get all bracket matchups for this league (to update future rounds)
  const { data: allBracketMatchups } = await supabase
    .from('fantasy_matchups')
    .select('id, bracket_position, home_user_id, away_user_id, round, is_consolation')
    .eq('league_id', leagueId)
    .not('round', 'is', null)

  const byBp = {}
  for (const m of allBracketMatchups) byBp[m.bracket_position] = m

  const { createNotification } = await import('./notificationService.js')
  let championUserId = null

  for (const m of completedMatchups) {
    if (!m.home_user_id || !m.away_user_id) continue

    // Tie-break by playoff seed (lower number = higher seed = advantage).
    // No tiebreaker on points-for in playoffs because the matchup IS the
    // points-for — the standard fantasy convention of bench points needs
    // separate plumbing we don't have yet. Higher seed advancing is the
    // most common rulebook fallback and matches what most third-party
    // platforms do when the commissioner hasn't picked a tiebreaker.
    const hp = Number(m.home_points)
    const ap = Number(m.away_points)
    const homeWon = hp > ap || (hp === ap && (m.seed_home ?? 99) <= (m.seed_away ?? 99))
    const winnerId = homeWon ? m.home_user_id : m.away_user_id
    const loserId = homeWon ? m.away_user_id : m.home_user_id
    const winnerSeed = homeWon ? m.seed_home : m.seed_away
    const loserSeed = homeWon ? m.seed_away : m.seed_home

    // Check if this is the championship game
    if (m.bracket_position === def.championshipBp && !m.is_consolation) {
      championUserId = winnerId
      continue // Championship completion handled below
    }

    // Advance winner to next main-bracket round.
    //
    // ONLY when the seat actually changes. runPlayoffLifecycle re-runs on
    // every scoring pass, and this function has no other idempotency: the
    // UPDATE is harmless on a repeat (it writes the same user into the same
    // slot) but the notification is not, and every pass sent another one.
    // Managers got the same "advancing to the next round" over and over.
    //
    // The seat itself is the marker — no new column needed. A genuine
    // re-seat, say a stat correction flipping the result, writes a different
    // user and correctly notifies him.
    const winTarget = def.winners[m.bracket_position]
    if (winTarget && !m.is_consolation) {
      const [targetBp, slot] = winTarget
      const target = byBp[targetBp]
      if (target) {
        const alreadySeated = slot === 'home'
          ? target.home_user_id === winnerId
          : target.away_user_id === winnerId
        if (!alreadySeated) {
          const update = slot === 'home'
            ? { home_user_id: winnerId, seed_home: winnerSeed }
            : { away_user_id: winnerId, seed_away: winnerSeed }
          await supabase.from('fantasy_matchups').update(update).eq('id', target.id)
          // Keep the in-memory bracket current so a later matchup in THIS
          // same pass reads the seat as taken.
          if (slot === 'home') target.home_user_id = winnerId
          else target.away_user_id = winnerId

          // matchupId so the tap lands on the round they advanced INTO.
          await createNotification(winnerId, 'fantasy_playoff_advanced',
            'You won your playoff matchup — advancing to the next round!',
            { leagueId, week, matchupId: target.id }).catch(() => {})
        }
      }
    }

    // Place loser in consolation
    const loseTarget = def.losers[m.bracket_position]
    if (loseTarget && !m.is_consolation) {
      const [targetBp, slot] = loseTarget
      const target = byBp[targetBp]
      if (target) {
        const alreadySeated = slot === 'home'
          ? target.home_user_id === loserId
          : target.away_user_id === loserId
        if (!alreadySeated) {
          const update = slot === 'home'
            ? { home_user_id: loserId, seed_home: loserSeed }
            : { away_user_id: loserId, seed_away: loserSeed }
          await supabase.from('fantasy_matchups').update(update).eq('id', target.id)
          if (slot === 'home') target.home_user_id = loserId
          else target.away_user_id = loserId

          // Was outside the `if (target)` above, so it fired on every pass
          // even when nothing moved — the same flurry as the winner's.
          await createNotification(loserId, 'fantasy_playoff_eliminated',
            'Your playoff run is over. You\'ll play in the consolation bracket.',
            { leagueId, week, matchupId: target.id }).catch(() => {})
        }
      }
    }

    // Elimination stamp: loser is done if they have no downstream
    // bracket slot. Two cases hit this:
    //   1. Main-bracket loser with no consolation entry in def.losers
    //      (rare in current brackets — mostly the 8-team missing 7/8 game)
    //   2. Consolation-bracket loser (def.losers doesn't map consolation
    //      matchup positions to further slots)
    // Championship losers are handled elsewhere — they hit the `continue`
    // above and the league finalizes right after.
    const hasDownstream = !!loseTarget && !m.is_consolation
    if (!hasDownstream) {
      await supabase
        .from('league_members')
        .update({ fantasy_eliminated_at: new Date().toISOString() })
        .eq('league_id', leagueId)
        .eq('user_id', loserId)
        .is('fantasy_eliminated_at', null)
    }
  }

  // Championship completed — finalize the league
  if (championUserId) {
    await finalizeFantasyChampion(leagueId, championUserId, settings)
  }
}

/**
 * Called when the championship game completes. Awards bonus points,
 * determines final standings by playoff placement, marks league completed,
 * and sends champion notification.
 */
async function finalizeFantasyChampion(leagueId, championUserId, settings) {
  const { createNotification } = await import('./notificationService.js')

  // Get all playoff matchups (all rounds) to determine placement
  const { data: playoffMatchups } = await supabase
    .from('fantasy_matchups')
    .select('bracket_position, home_user_id, away_user_id, home_points, away_points, seed_home, seed_away, is_consolation, status, round')
    .eq('league_id', leagueId)
    .not('round', 'is', null)
    .eq('status', 'completed')

  const playoffTeams = settings.playoff_teams || 4
  const def = BRACKET_DEFS[playoffTeams]
  const champBp = def.championshipBp
  const champMatch = playoffMatchups?.find(m => m.bracket_position === champBp && !m.is_consolation)

  // Build final standings: 1st = champ, 2nd = champ loser, 3rd/4th from consolation, etc.
  // Tie-break by higher seed (lower seed number) — same convention used in
  // advancePlayoffRound's main-bracket advancement above.
  function pickHomeWon(matchup) {
    const hp = Number(matchup.home_points)
    const ap = Number(matchup.away_points)
    return hp > ap || (hp === ap && (matchup.seed_home ?? 99) <= (matchup.seed_away ?? 99))
  }
  const standings = []
  if (champMatch) {
    const homeWon = pickHomeWon(champMatch)
    standings.push({ user_id: homeWon ? champMatch.home_user_id : champMatch.away_user_id }) // 1st
    standings.push({ user_id: homeWon ? champMatch.away_user_id : champMatch.home_user_id }) // 2nd
  }

  // 3rd place from consolation final (same round as championship, is_consolation=true)
  const champRound = champMatch?.round
  // 3rd/4th and 5th/6th (in 8-team) are BOTH consolation matches in the final round.
  // The 3/4 game is bracket_position 4 (4-team), 7 (6-team), or 10 (8-team) per BRACKET_DEFS.
  // The 5/6 game (8-team only) is bracket_position 11.
  const consolFinals = (playoffMatchups || []).filter(m => m.round === champRound && m.is_consolation)
  // The lower bracket_position among the consolations is 3rd/4th (higher-stakes placement)
  const consol34 = consolFinals.slice().sort((a, b) => (a.bracket_position || 0) - (b.bracket_position || 0))[0]
  const consol56 = consolFinals.slice().sort((a, b) => (a.bracket_position || 0) - (b.bracket_position || 0))[1]
  if (consol34) {
    const homeWon = pickHomeWon(consol34)
    standings.push({ user_id: homeWon ? consol34.home_user_id : consol34.away_user_id }) // 3rd
    standings.push({ user_id: homeWon ? consol34.away_user_id : consol34.home_user_id }) // 4th
  }
  if (consol56) {
    // 6-team: this is actually the 5/6 game (bp5) which is scheduled the same
    // round as the semis, not the championship. So this branch only fires for
    // 8-team leagues where bp11 (5th place game) shares the championship round.
    const homeWon = pickHomeWon(consol56)
    standings.push({ user_id: homeWon ? consol56.home_user_id : consol56.away_user_id }) // 5th
    standings.push({ user_id: homeWon ? consol56.away_user_id : consol56.home_user_id }) // 6th
  }

  // 6-team edge case: the 5th/6th game (bp5 in BRACKET_DEFS[6]) is played in
  // round 2 (semis round), NOT the championship round. Pull it separately.
  if (playoffTeams === 6) {
    const bp5 = (playoffMatchups || []).find(m => m.bracket_position === 5)
    if (bp5 && bp5.home_user_id && bp5.away_user_id) {
      const homeWon = pickHomeWon(bp5)
      standings.push({ user_id: homeWon ? bp5.home_user_id : bp5.away_user_id }) // 5th
      standings.push({ user_id: homeWon ? bp5.away_user_id : bp5.home_user_id }) // 6th
    }
  }

  // 8-team: 7th/8th are the losers of consolation R1 (bp7 and bp8). No 7/8
  // matchup exists (by design — Nick opted out). Rank them by total points
  // scored across the season (regular + playoffs) since they didn't play
  // each other. Higher points = 7th.
  if (playoffTeams === 8) {
    const bp7 = (playoffMatchups || []).find(m => m.bracket_position === 7)
    const bp8 = (playoffMatchups || []).find(m => m.bracket_position === 8)
    // Loser of bp7 and bp8 didn't advance to bp11; they finish 7th/8th
    const bp7Loser = bp7 ? (pickHomeWon(bp7) ? bp7.away_user_id : bp7.home_user_id) : null
    const bp8Loser = bp8 ? (pickHomeWon(bp8) ? bp8.away_user_id : bp8.home_user_id) : null
    const candidates = [bp7Loser, bp8Loser].filter(Boolean)
    if (candidates.length === 2) {
      // Fetch season total points for both
      const { data: allMatchupsForPoints } = await supabase
        .from('fantasy_matchups')
        .select('home_user_id, away_user_id, home_points, away_points, status')
        .eq('league_id', leagueId)
        .eq('status', 'completed')
      const totalPoints = {}
      for (const m of allMatchupsForPoints || []) {
        totalPoints[m.home_user_id] = (totalPoints[m.home_user_id] || 0) + Number(m.home_points || 0)
        totalPoints[m.away_user_id] = (totalPoints[m.away_user_id] || 0) + Number(m.away_points || 0)
      }
      const [aId, bId] = candidates
      const aPts = totalPoints[aId] || 0
      const bPts = totalPoints[bId] || 0
      if (aPts >= bPts) {
        standings.push({ user_id: aId }) // 7th
        standings.push({ user_id: bId }) // 8th
      } else {
        standings.push({ user_id: bId })
        standings.push({ user_id: aId })
      }
    }
  }

  // Fill remaining positions (non-playoff teams, plus 5th-6th for 4-team)
  // by regular-season wins DESC, PF DESC as tiebreaker. Pulls once and
  // filters out anyone already placed.
  const placedIds = new Set(standings.map(s => s.user_id))
  const regStandings = await getFantasyStandings(leagueId)
  for (const s of regStandings) {
    if (placedIds.has(s.user_id)) continue
    standings.push({ user_id: s.user_id })
    placedIds.add(s.user_id)
  }

  // Get league for bonus point calculation. `member_count` is NOT a column
  // on `leagues` — selecting it bombs the query with PostgREST 42703 and
  // leaves `league` as null, which silently collapsed the entire bonus
  // distribution. No champion notification, no league_win bonus_points
  // row, no `status='completed'` flip. Source member count from the
  // authoritative league_members table instead.
  const { data: league } = await supabase
    .from('leagues')
    .select('id, name, format, sport')
    .eq('id', leagueId)
    .single()
  const { count: memberCountExact } = await supabase
    .from('league_members')
    .select('user_id', { count: 'exact', head: true })
    .eq('league_id', leagueId)

  if (league && standings.length) {
    // Import bonus logic
    const { getTraditionalFantasyBonus } = await import('../jobs/completeLeagues.js')

    // Scale position points by the real league size, not just the 1-4 finishers
    // we materialized here. Without this, a 12-team champion's position points
    // collapse from (12+1-2)=11 to (4+1-2)=3.
    const n = memberCountExact || standings.length
    for (let i = 0; i < standings.length; i++) {
      const rank = i + 1
      const positionPts = n + 1 - 2 * rank
      const bonus = getTraditionalFantasyBonus(rank, n)
      const totalPts = positionPts + bonus

      // Stamp final_rank on the member row regardless of whether their
      // point delta rounded to zero — the rank itself is meaningful for
      // completed-league standings display.
      await supabase
        .from('league_members')
        .update({ final_rank: rank })
        .eq('league_id', leagueId)
        .eq('user_id', standings[i].user_id)

      if (totalPts !== 0) {
        // Only the champion earns a 'league_win' row — that's what the
        // Trophy Case (`/my-wins`) surfaces. Every other finisher still
        // gets their points credited (via a 'league_finish' row), but
        // no trophy. Mirrors how DFS/pickem/bracket standings are awarded.
        //
        // awardUserPoints handles: increment_user_points (global),
        // bonus_points insert (Leagues sub-tab + Trophy Case), and
        // add_sport_points_only (NFL sport sub-tab) in one call.
        const { awardUserPoints } = await import('../jobs/completeLeagues.js')
        await awardUserPoints(
          standings[i].user_id,
          league,
          totalPts,
          `Fantasy #${rank}: ${positionPts} pos + ${bonus} bonus`,
          rank === 1 ? 'league_win' : 'league_finish',
        )
      }
    }

    // Mark league completed
    await supabase.from('leagues').update({ status: 'completed' }).eq('id', leagueId)

    // Notify champion
    await createNotification(championUserId, 'fantasy_champion',
      `You are the ${league.name} champion!`,
      { leagueId, leagueName: league.name }).catch(() => {})

    // Notify all members — non-champions get the winner's name mentioned
    // so they know who to congratulate/blame, not just their own placement.
    const { data: champUser } = await supabase
      .from('users')
      .select('display_name, username')
      .eq('id', championUserId)
      .maybeSingle()
    const champName = champUser?.display_name || champUser?.username || 'the champion'

    const { data: members } = await supabase
      .from('league_members')
      .select('user_id')
      .eq('league_id', leagueId)

    for (const m of members || []) {
      if (m.user_id === championUserId) continue
      const rank = standings.findIndex(s => s.user_id === m.user_id)
      const rankLine = rank >= 0 ? ` You finished #${rank + 1}.` : ''
      await createNotification(m.user_id, 'league_win',
        `${league.name} is complete! Congrats to ${champName}.${rankLine}`,
        { leagueId, leagueName: league.name, isWinner: false, championName: champName }).catch(() => {})
    }

    logger.info({ leagueId, championUserId }, 'Fantasy champion finalized')
  }
}

/**
 * Score every traditional H2H fantasy matchup for a given week+season.
 *
 * Persists home_points / away_points / status onto fantasy_matchups so that:
 *   - Live H2H view reads pre-computed totals (faster, fewer per-call joins)
 *   - completeLeagues can compute final standings from W/L records
 *
 * Should be called after nfl_player_stats is fresh for the week.
 * Mirrors scoreNflDfsWeek (salary cap) but for traditional starting lineups
 * — reads roster slots and treats every non-bench/IR slot as starting.
 */
// "Is this slot a starter?" — config-agnostic. Anything not bench/IR is a
// starter. Orphan slots get demoted to bench upstream by
// fillEmptyStarterSlots so they're naturally excluded here.

export async function scoreFantasyMatchupsWeek(week, season) {
  // 1. Find every traditional fantasy league that has a matchup for this week.
  //    This is cross-league — 100+ leagues × multiple matchups can blow past
  //    the 1000-row cap and silently leave matchups unscored. Paginate.
  const matchups = await fetchAll(
    supabase
      .from('fantasy_matchups')
      .select('id, league_id, week, home_user_id, away_user_id')
      .eq('week', week)
      .order('id')
  )

  if (!matchups.length) {
    logger.info({ week, season }, 'No fantasy H2H matchups for week')
    // Still run the playoff lifecycle. "No matchups this week" is exactly
    // the state a league is in when its bracket was never generated, so
    // returning here would strand the leagues most in need of recovery.
    // weekIsFinal isn't computed yet at this point, and the lifecycle's
    // steps are all idempotent, so gate on the same week-complete check.
    // MUST be awaited — isWeekFinalNow became async when it stopped guessing
    // from the calendar, and an un-awaited call returns a Promise, which is
    // always truthy.
    if (await isWeekFinalNow(week, season)) {
      try {
        await runPlayoffLifecycle(week, season)
      } catch (err) {
        logger.error({ err, week, season }, 'Playoff lifecycle failed (no-matchup path)')
      }
    }
    return { scored: 0 }
  }

  const leagueIds = [...new Set(matchups.map((m) => m.league_id))]

  // 2. Per-league scoring rules. fetchAll: at scale leagueIds > 1000
  // means late leagues fall past the silent cap and get scored with
  // the default half-PPR preset instead of their real scoring_rules.
  const settingsRows = await fetchAll(
    supabase
      .from('fantasy_settings')
      .select('league_id, scoring_format, scoring_rules, format, season')
      .in('league_id', leagueIds)
      .order('league_id')
  )
  const rulesByLeague = {}
  const isTraditional = {}
  // Only score leagues actually playing THIS season.
  //
  // fantasy_matchups has no season column — matchups are keyed on week
  // alone — so the query above matches "week 1" for every league regardless
  // of year. Re-syncing a past season therefore scored live leagues off
  // last season's stats: on 2026-09-05 a 2025 week-1 backfill put
  // 125.46-140.58 on The Friends League's week 1, hours after they drafted,
  // for a season that had not started, and flipped 11 matchups from pending
  // to active.
  //
  // fantasy_settings.season is the league's actual season, so gate on it.
  // Leagues with no season recorded are still scored, preserving today's
  // behaviour for anything predating the column.
  const seasonMismatch = []
  for (const s of settingsRows) {
    if (season != null && s.season != null && Number(s.season) !== Number(season)) {
      seasonMismatch.push(s.league_id)
      continue
    }
    rulesByLeague[s.league_id] = s.scoring_rules || buildScoringRulesFromPreset(s.scoring_format)
    isTraditional[s.league_id] = s.format !== 'salary_cap'
  }
  if (seasonMismatch.length) {
    logger.info({ week, season, skipped: seasonMismatch.length },
      'Skipped leagues not playing this season')
  }

  // 3. Get every active starting roster (slot in starter set, not bench/IR)
  // fetchAll: leagues × users × ~200 rows per user easily blows past
  // the 1000-row cap; truncated rows mean matchups scored 0-0.
  const userIds = [...new Set(matchups.flatMap((m) => [m.home_user_id, m.away_user_id]))]
  const rosterRows = await fetchAll(
    supabase
      .from('fantasy_rosters')
      .select('league_id, user_id, player_id, slot')
      .in('league_id', leagueIds)
      .in('user_id', userIds)
      .order('league_id')
  )

  // 3a. Check for pre-set weekly lineups and override slots where applicable.
  // Same cap risk — users can pre-set future weeks so volume adds up.
  const weeklyRows = await fetchAll(
    supabase
      .from('fantasy_weekly_lineups')
      .select('league_id, user_id, player_id, slot')
      .in('league_id', leagueIds)
      .in('user_id', userIds)
      .eq('week', week)
      .eq('season', season)
      .order('league_id')
  )

  if (weeklyRows?.length) {
    // Build lookup: league|user|player → weekly slot
    const weeklySlotMap = {}
    for (const w of weeklyRows) {
      weeklySlotMap[`${w.league_id}|${w.user_id}|${w.player_id}`] = w.slot
    }
    // Build set of users who have weekly lineups
    const usersWithWeekly = new Set(weeklyRows.map((w) => `${w.league_id}|${w.user_id}`))

    // For users with a weekly lineup, override their roster slots
    // Players not in the weekly lineup (e.g. traded away then re-acquired) keep their roster slot
    for (const r of rosterRows || []) {
      const userKey = `${r.league_id}|${r.user_id}`
      if (!usersWithWeekly.has(userKey)) continue
      const weeklySlot = weeklySlotMap[`${r.league_id}|${r.user_id}|${r.player_id}`]
      if (weeklySlot) {
        r.slot = weeklySlot
      } else {
        // Player is on roster but not in weekly lineup — bench them
        r.slot = 'bench'
      }
    }

    // Clean up used weekly lineup rows
    await supabase
      .from('fantasy_weekly_lineups')
      .delete()
      .in('league_id', leagueIds)
      .eq('week', week)
      .eq('season', season)

    logger.info({ week, season, weeklyUsers: usersWithWeekly.size }, 'Applied weekly lineup overrides for scoring')
  }

  // 3b. Snapshot rosters to lineup history.
  //
  // This used to pass ignoreDuplicates: true unconditionally, so the FIRST
  // snapshot of a (league, user, week, player) won forever. The first one
  // happens on the first scoring run after the week rolls over — around
  // midnight ET Tuesday, days before anyone sets that week's lineup. Every
  // lineup change a manager then made was dropped on the floor.
  //
  // Scores were never affected: section 4 below reads rosterRows, the live
  // lineup. Only the recorded history was wrong, which is what the past-week
  // matchup view renders — so the matchup screen showed players who were
  // never started, next to a team total computed from the ones who were. In
  // week 2 that was 11 of 14 managers in the John Madden Invitational, one of
  // them off by 48 points.
  //
  // Correct behaviour is to TRACK the lineup while the week is live and
  // FREEZE it once the games are over. A player whose game has kicked off
  // can't be moved anyway (getLockedTeamsForLeague), so tracking during the
  // week can never rewrite a slot that already counted.
  if (rosterRows?.length) {
    // Once the week's games are done, nothing about that lineup can legally
    // change again — and a manual re-score months later must not overwrite
    // history with today's roster.
    //
    // Cached for two minutes: this function is called from the NFL stats tick
    // loop, which runs every 15 seconds during live games, and the check is
    // three queries. A week that just finished is treated as live for at most
    // one more cycle, which is harmless — every team is already kickoff-locked
    // by then, so there is nothing left to record differently.
    const weekIsDone = await cached(
      `nflWeekComplete:${season}:${week}`,
      2 * 60 * 1000,
      () => isNflWeekComplete(season, week),
    )

    const historyRows = rosterRows.map((r) => ({
      league_id: r.league_id,
      user_id: r.user_id,
      week,
      season,
      player_id: r.player_id,
      slot: r.slot,
    }))
    // Upsert in chunks to avoid statement size limits
    const CHUNK = 500
    for (let i = 0; i < historyRows.length; i += CHUNK) {
      await supabase
        .from('fantasy_lineup_history')
        // While the week is live the slot is refreshed on every scoring run;
        // afterwards only genuinely missing rows are added, so a week that
        // was never snapshotted still gets one.
        .upsert(historyRows.slice(i, i + CHUNK), {
          onConflict: 'league_id,user_id,week,player_id',
          ignoreDuplicates: weekIsDone,
        })
    }

    // PRUNE players who have LEFT the roster since the last snapshot.
    //
    // The upsert above only ever adds and updates, so this table was
    // append-only within a week: a player traded, dropped or waived away
    // mid-week kept his row AND his old slot forever. The row he was
    // replaced by lands in the same slot, the past-week matchup view renders
    // one player per slot, and it picked the ghost — so a manager saw a
    // player he no longer owned, in place of the one who actually started.
    //
    // Reported as a trade bug: two Friends League managers swapped Kittle
    // for Walker mid-week 15 and the matchup screen then showed BOTH players
    // on BOTH sides. The trade only made it legible — streaming a D/ST or
    // kicker does the same thing, which is why defx2 and kx2 dominate the
    // 130 affected manager-weeks.
    //
    // Scores were never affected: section 4 below reads rosterRows, the live
    // roster, exactly as it did for the ignoreDuplicates bug this block
    // already documents. Week 15 settled 154.64-139.28, which is both totals
    // with the ghost excluded.
    //
    // Gated on the same freeze as the upsert. Once the week's games are done
    // its lineup is history and a re-score months later must not rewrite it
    // against today's roster — that would silently delete the record of
    // someone who really did start.
    //
    // Only prunes managers who HAVE roster rows in this run. A user missing
    // from rosterRows is absent data, not an empty team, and must not have
    // their week erased.
    if (!weekIsDone) {
      const keepByOwner = new Map()
      for (const r of rosterRows) {
        const key = `${r.league_id}|${r.user_id}`
        if (!keepByOwner.has(key)) keepByOwner.set(key, new Set())
        keepByOwner.get(key).add(r.player_id)
      }
      // fetchAll + explicit order: same 1000-row cap that bites section 3.
      const existingHistory = await fetchAll(
        supabase
          .from('fantasy_lineup_history')
          .select('id, league_id, user_id, player_id')
          .in('league_id', leagueIds)
          .in('user_id', userIds)
          .eq('week', week)
          .eq('season', season)
          .order('id')
      )
      const staleIds = (existingHistory || [])
        .filter((h) => {
          const owned = keepByOwner.get(`${h.league_id}|${h.user_id}`)
          return owned && !owned.has(h.player_id)
        })
        .map((h) => h.id)
      for (let i = 0; i < staleIds.length; i += CHUNK) {
        const { error: pruneErr } = await supabase
          .from('fantasy_lineup_history')
          .delete()
          .in('id', staleIds.slice(i, i + CHUNK))
        if (pruneErr) {
          logger.error({ err: pruneErr, week, season }, 'Failed to prune stale lineup history rows')
          break
        }
      }
      if (staleIds.length) {
        logger.info({ week, season, pruned: staleIds.length }, 'Pruned lineup history rows for departed players')
      }
    }
  }

  // 4. Fetch stats for all rostered starting players
  const allPlayerIds = [...new Set((rosterRows || [])
    .filter((r) => isStarterSlot(r.slot))
    .map((r) => r.player_id))]

  const statsMap = {}
  if (allPlayerIds.length) {
    const { data: stats } = await supabase
      .from('nfl_player_stats')
      .select(`player_id, ${SCORING_STAT_COLUMNS}`)
      .eq('week', week)
      .eq('season', season)
      .in('player_id', allPlayerIds)
    for (const st of stats || []) statsMap[st.player_id] = st
  }

  // GUARD: Sleeper is the sole upstream for nfl_player_stats. If it returns
  // nothing for a week, statsMap is empty, applyScoringRules(undefined, ...)
  // yields 0 for every player, and we would upsert a full slate of zeros as
  // AUTHORITATIVE results. Users wouldn't see an outage — they'd see a
  // completed week where everyone scored 0, which is corrupted standings and
  // far harder to undo than downtime. Refuse to write and shout instead.
  //
  // Guarded on allPlayerIds.length so a genuinely empty slate (no rosters
  // with players) still no-ops quietly rather than paging anyone.
  if (allPlayerIds.length && !Object.keys(statsMap).length) {
    // Before the week's first game there are legitimately no stats, so only
    // treat this as a failure once something has actually finished.
    const { nflWeekHasFinalGames } = await import('../utils/nflWeekHasFinalGames.js')
    if (!(await nflWeekHasFinalGames(week, season))) {
      logger.info({ week, season }, 'No player stats yet and no final games — nothing to score.')
      return { scored: 0 }
    }
    logger.error(
      { week, season, rosteredPlayers: allPlayerIds.length },
      'ABORT traditional fantasy: nfl_player_stats is empty for this week. Refusing to persist zeros. Check the Sleeper sync.'
    )
    try {
      const { sendAdminEmail } = await import('./emailService.js')
      await sendAdminEmail(
        `IKB: traditional fantasy scoring aborted (week ${week})`,
        `nfl_player_stats returned NO rows for season ${season}, week ${week}, `
        + `despite ${allPlayerIds.length} rostered players.\n\n`
        + `Scoring was skipped rather than writing zeros as real results. `
        + `Standings are untouched.\n\n`
        + `Check the Sleeper sync (syncWeeklyStats), then re-run scoring for this week.`
      )
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to send scoring-abort admin alert')
    }
    return { scored: 0, aborted: 'no_player_stats' }
  }

  // 5. Sum starter points per (league, user) using each league's own rules
  const userPointsMap = {} // `${leagueId}|${userId}` → sum
  for (const r of rosterRows || []) {
    if (!isStarterSlot(r.slot)) continue
    if (!isTraditional[r.league_id]) continue
    const rules = rulesByLeague[r.league_id]
    const st = statsMap[r.player_id]
    const pts = applyScoringRules(st, rules)
    const key = `${r.league_id}|${r.user_id}`
    userPointsMap[key] = (userPointsMap[key] || 0) + pts
  }

  // 6. Determine if the week is "complete" — all NFL games for this week are final
  // For now we mark status='active' until the cron explicitly finalizes via the
  // late-night Monday tick. The complete-leagues code already accepts 'completed'
  // matchups for standings; we'll flip status to 'completed' once Monday games end.
  const weekIsFinal = await isWeekFinalNow(week, season)

  // 7. Update each matchup with home/away points
  let scored = 0
  for (const m of matchups) {
    if (!isTraditional[m.league_id]) continue
    const homePts = userPointsMap[`${m.league_id}|${m.home_user_id}`] || 0
    const awayPts = userPointsMap[`${m.league_id}|${m.away_user_id}`] || 0
    const { error } = await supabase
      .from('fantasy_matchups')
      .update({
        home_points: Math.round(homePts * 100) / 100,
        away_points: Math.round(awayPts * 100) / 100,
        status: weekIsFinal ? 'completed' : 'active',
      })
      .eq('id', m.id)
    if (error) {
      logger.error({ error, matchupId: m.id }, 'Failed to update fantasy matchup score')
    } else {
      scored++
    }
  }

  // Notify both users when a matchup is finalized for the first time
  if (weekIsFinal) {
    try {
      const { createNotification } = await import('./notificationService.js')
      // Find matchups we just completed (not ones that were already completed before)
      for (const m of matchups) {
        if (!isTraditional[m.league_id]) continue
        const homePts = Math.round((userPointsMap[`${m.league_id}|${m.home_user_id}`] || 0) * 100) / 100
        const awayPts = Math.round((userPointsMap[`${m.league_id}|${m.away_user_id}`] || 0) * 100) / 100
        // Only notify if we haven't already (check if notification exists for this matchup)
        const { count } = await supabase
          .from('notifications')
          .select('id', { count: 'exact', head: true })
          .eq('type', 'fantasy_matchup_result')
          .eq('user_id', m.home_user_id)
          .contains('metadata', { matchupId: m.id })
        if (count > 0) continue

        const homeWon = homePts > awayPts
        const awayWon = awayPts > homePts
        const tie = homePts === awayPts

        // Get usernames for the message
        const { data: homeUser } = await supabase.from('users').select('display_name, username').eq('id', m.home_user_id).single()
        const { data: awayUser } = await supabase.from('users').select('display_name, username').eq('id', m.away_user_id).single()
        const homeName = homeUser?.display_name || homeUser?.username || 'Opponent'
        const awayName = awayUser?.display_name || awayUser?.username || 'Opponent'

        const meta = { leagueId: m.league_id, matchupId: m.id, week, homePoints: homePts, awayPoints: awayPts }

        // Notify home user
        const homeResult = tie ? 'tied' : homeWon ? 'won' : 'lost'
        const homeMsg = homeWon
          ? `You beat ${awayName} ${homePts}-${awayPts} in Week ${week}!`
          : tie
            ? `You tied ${awayName} ${homePts}-${awayPts} in Week ${week}`
            : `You lost to ${awayName} ${awayPts}-${homePts} in Week ${week}`
        await createNotification(m.home_user_id, 'fantasy_matchup_result', homeMsg, { ...meta, result: homeResult, opponentId: m.away_user_id })

        // Notify away user
        const awayResult = tie ? 'tied' : awayWon ? 'won' : 'lost'
        const awayMsg = awayWon
          ? `You beat ${homeName} ${awayPts}-${homePts} in Week ${week}!`
          : tie
            ? `You tied ${homeName} ${awayPts}-${homePts} in Week ${week}`
            : `You lost to ${homeName} ${homePts}-${awayPts} in Week ${week}`
        await createNotification(m.away_user_id, 'fantasy_matchup_result', awayMsg, { ...meta, result: awayResult, opponentId: m.home_user_id })
      }
    } catch (err) {
      logger.error({ err }, 'Failed to send matchup result notifications')
    }
  }

  logger.info({ week, season, scored, leagues: leagueIds.length }, 'Fantasy H2H matchup scoring complete')

  // Playoff lifecycle runs over its OWN league set — see runPlayoffLifecycle.
  if (weekIsFinal) await runPlayoffLifecycle(week, season)

  return { scored }
}

// An NFL week is considered complete after 3 AM Tuesday Eastern (post-MNF)
// through Saturday. Extracted so the no-matchup path and the normal path
// can't drift on when a week counts as done.
/**
 * Is every NFL game in this week actually finished?
 *
 * This used to be a calendar guess — "Tuesday 3am ET onward, or any day
 * after" — which assumed the week always runs Thursday to Monday. It does,
 * almost always. On 2026-09-09 it did not: the season opened on a WEDNESDAY,
 * so the moment that game kicked off the code believed Week 1 was over,
 * marked every matchup completed at 0-0, and pushed "You tied 0-0 in Week 1"
 * to everyone.
 *
 * A heuristic that is right most weeks and silently wrong on the exceptions
 * is worse than no heuristic, and the exceptions keep coming: Black Friday,
 * Christmas, the international early kickoffs. So this reads the games.
 *
 * Conservative in two ways, both deliberate — a week wrongly held open just
 * finalises late, a week wrongly closed sends everyone a fabricated result:
 *   - unknown schedule → not final
 *   - fewer games found than the schedule lists → not final, so a game
 *     missing from `games` blocks finalisation instead of allowing it
 */
export async function isWeekFinalNow(week, season) {
  if (!week || !season) return false
  try {
    const { data: sched } = await supabase
      .from('nfl_schedule')
      .select('game_date')
      .eq('season', season)
      .eq('week', week)
    if (!sched?.length) return false

    const dates = sched.map((r) => r.game_date).filter(Boolean).sort()
    if (!dates.length) return false
    const first = dates[0]
    // game_date is the ET calendar date; a Monday-night kickoff lands on the
    // NEXT UTC day, so the window runs two days past the last listed date.
    const end = new Date(new Date(`${dates[dates.length - 1]}T00:00:00Z`).getTime() + 2 * 86400000).toISOString()

    const { data: sportRow } = await supabase
      .from('sports').select('id').eq('key', 'americanfootball_nfl').single()
    if (!sportRow) return false

    const { data: games } = await supabase
      .from('games')
      .select('status')
      .eq('sport_id', sportRow.id)
      .gte('starts_at', first)
      .lt('starts_at', end)
    if (!games?.length) return false

    const finals = games.filter((g) => g.status === 'final').length
    return finals >= sched.length
  } catch (err) {
    logger.warn({ err: err.message, week, season }, 'Could not determine week completion — treating week as unfinished')
    return false
  }
}

// Playoff lifecycle: generate the bracket, advance rounds, flag clinches.
//
// Deliberately queries its own leagues rather than reusing the set that had
// matchups scored this week. Two reasons that mattered:
//
//   * A league whose bracket was never generated has NO playoff-week
//     matchups, so it would be absent from that set — the exact league
//     needing recovery is the one that can't be reached.
//   * scoreFantasyMatchupsWeek returns early when no league has matchups for
//     the week, which skipped this entirely.
//
// Runs for every traditional fantasy league in the season regardless of
// whether it had matchups this week. All three steps are safe to re-run:
// generatePlayoffBracket returns early if matchups at/after startWeek
// already exist, advancePlayoffRound returns early with nothing completed,
// and checkAndMarkClinch is one-shot per team.
export async function runPlayoffLifecycle(week, season) {
  const { data: leagues } = await supabase
    .from('leagues')
    .select('id')
    .eq('format', 'fantasy')
    .in('status', ['open', 'active'])

  for (const { id: leagueId } of leagues || []) {
    const settings = await getFantasySettings(leagueId)
    if (!settings || settings.format === 'salary_cap') continue
    // Don't act on a league still pointed at a previous season.
    if (settings.season != null && Number(settings.season) !== Number(season)) continue
    const startWeek = settings.playoff_start_week || 15

    if (week >= startWeek - 1) {
      // At or past the last regular-season week.
      //
      // Generation used to require week === startWeek - 1 EXACTLY, but
      // `week` comes from Sleeper's state.week, which advances on Sleeper's
      // own schedule (typically Tuesday) while weekIsFinal only opens at 3am
      // ET Tuesday. If Sleeper moved first, the one qualifying call never
      // happened: the bracket was never generated, and the next run took the
      // advance branch and found nothing to advance. Silent — no crash, no
      // error log, playoffs simply never start, and there is no admin
      // endpoint to build one by hand.
      //
      // Ensuring the bracket on every playoff-or-later week makes a missed
      // week self-healing. generatePlayoffBracket returns early when
      // matchups at/after startWeek already exist, so re-running is safe.
      try {
        await generatePlayoffBracket(leagueId)
      } catch (err) {
        logger.error({ err, leagueId }, 'Failed to generate playoff bracket')
      }
      if (week >= startWeek) {
        try {
          await advancePlayoffRound(leagueId, week)
        } catch (err) {
          logger.error({ err, leagueId }, 'Failed to advance playoff round')
        }
      }
    } else {
      // Mid-regular-season week → check if anyone just clinched
      try {
        await checkAndMarkClinch(leagueId, week)
      } catch (err) {
        logger.error({ err, leagueId }, 'Failed to check playoff clinch')
      }
    }
  }
}
