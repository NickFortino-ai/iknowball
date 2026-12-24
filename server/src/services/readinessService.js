import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { earliestDfsGameStart } from './rosterReadinessService.js'

/**
 * Compute a per-league readiness state for a user, used by the My Leagues
 * card list to show a tiny green/yellow/red corner indicator at-a-glance.
 *
 * Each entry is { state, detail } where state is one of:
 *   - 'ready'     → user has done what's needed. Green clip.
 *   - 'attention' → set but something needs eyes (e.g. injured starter).
 *                   Yellow clip.
 *   - 'action'    → user has not yet completed their pick/lineup. Red clip.
 *   - null        → no per-contest action applies (squares, bracket, etc).
 * `detail` is a short human-readable message used as a hover popover on
 * the card.
 *
 * Returns a Map<leagueId, { state, detail }>.
 */
function set(result, leagueId, state, detail) {
  result.set(leagueId, { state, detail })
}

/**
 * For each sport key that's relevant today, decide whether the contest day
 * is "done" — i.e. the latest game for that sport has been over long enough
 * that there's nothing the user can do about today. Returns Set<sportKey>.
 *
 * Heuristic: latest game's starts_at + 4 hours < now. Once true, the
 * readiness check returns null (no clip) until the natural day rollover at
 * midnight ET, when a new game day begins.
 */
async function getDoneSportsForToday(sportKeys, userTz) {
  const done = new Set()
  if (!sportKeys?.length) return done
  const tz = userTz || 'America/Los_Angeles'
  const todayLocal = new Date().toLocaleDateString('en-CA', { timeZone: tz })
  let offset
  try {
    const offsetMatch = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'longOffset',
    }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value
    offset = offsetMatch?.replace('GMT', '') || '+00:00'
  } catch {
    offset = '-05:00'
  }
  const startOfDay = new Date(`${todayLocal}T00:00:00${offset}`)
  const endOfDay = new Date(`${todayLocal}T23:59:59${offset}`)

  const { data: sportRows } = await supabase
    .from('sports')
    .select('id, key')
    .in('key', sportKeys)
  const idByKey = {}
  for (const s of sportRows || []) idByKey[s.key] = s.id

  const sportIds = Object.values(idByKey)
  if (!sportIds.length) return done

  // Pull every game today for these sports along with its status. We'll
  // mark a sport as "done" when it has at least one game today AND none of
  // those games are still upcoming or live. Postponed counts as "not
  // contributing", so a fully postponed slate also counts as done.
  const { data: games } = await supabase
    .from('games')
    .select('sport_id, status')
    .in('sport_id', sportIds)
    .gte('starts_at', startOfDay.toISOString())
    .lte('starts_at', endOfDay.toISOString())

  const stateBySport = {}
  for (const g of games || []) {
    if (!stateBySport[g.sport_id]) {
      stateBySport[g.sport_id] = { total: 0, openish: 0 }
    }
    stateBySport[g.sport_id].total++
    if (g.status === 'upcoming' || g.status === 'live') {
      stateBySport[g.sport_id].openish++
    }
  }

  for (const [key, sportId] of Object.entries(idByKey)) {
    const s = stateBySport[sportId]
    if (!s || s.total === 0) continue // no games today — don't suppress
    if (s.openish === 0) done.add(key) // every game is final/postponed
  }
  return done
}
export async function computeLeagueReadiness(userId, leagues, userTz) {
  const result = new Map()
  if (!leagues?.length) return result

  // Skip completed leagues entirely. Brackets also show readiness when open
  // (so users know whether they've filled out their bracket before lock).
  // Survivor leagues also show readiness when open: with ET-anchored Day 1
  // periods, the first period can be live (and needing a pick) before the
  // league's leagues.starts_at timestamp triggers the activation cron.
  // Daily contests stay 'open' until the slate's first tipoff (see the
  // activation logic in completeLeagues.js). The pick window is open all
  // day right up until that tipoff, so readiness has to fire for open
  // ones — otherwise the user sees no corner flag on the card for hours
  // even though they need to make their picks.
  const DAILY_OPEN_FORMATS = new Set([
    'nba_dfs', 'wnba_dfs', 'mlb_dfs', 'hr_derby', 'strikeouts',
    'three_point', 'wnba_three_point',
  ])
  // For daily-contest formats still in 'open' state, only compute readiness
  // if the league's start date has actually arrived. A league set to start
  // tomorrow shouldn't show a red "you haven't picked tonight" flag today —
  // tonight isn't in the league's window. (For brackets / survivor, the
  // pick window legitimately opens before status flips to 'active'.)
  const nowMs = Date.now()
  const activeLeagues = leagues.filter((l) => {
    if (l.status === 'active') return true
    if (l.status !== 'open') return false
    if (l.format === 'bracket' || l.format === 'survivor') return true
    if (DAILY_OPEN_FORMATS.has(l.format)) {
      if (!l.starts_at) return true
      return new Date(l.starts_at).getTime() <= nowMs
    }
    return false
  })
  if (!activeLeagues.length) return result

  // Group by format for batched queries
  const byFormat = {}
  for (const l of activeLeagues) {
    if (!byFormat[l.format]) byFormat[l.format] = []
    byFormat[l.format].push(l)
  }

  // Today in the user's local timezone — matches what the user sees as
  // "tonight" in the picks UI. Falls back to ET if the user has no tz set.
  const tz = userTz || 'America/Los_Angeles'
  const todayET = new Date().toLocaleDateString('en-CA', { timeZone: tz })
  const yesterdayET = new Date(Date.now() - 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', { timeZone: tz })

  // Pre-compute which sports are "done" for today (last game ended 4h ago).
  // Daily formats whose sport is done will return null (no clip) until the
  // ET day rollover, so the indicator doesn't flip to red the moment the
  // last game ends.
  const relevantSportKeys = new Set()
  if (byFormat.nba_dfs?.length || byFormat.three_point?.length) relevantSportKeys.add('basketball_nba')
  if (byFormat.wnba_dfs?.length || byFormat.wnba_three_point?.length) relevantSportKeys.add('basketball_wnba')
  if (byFormat.mlb_dfs?.length || byFormat.hr_derby?.length || byFormat.strikeouts?.length) relevantSportKeys.add('baseball_mlb')
  if (byFormat.survivor?.length) {
    for (const l of byFormat.survivor) {
      if (l.sport && l.settings?.pick_frequency === 'daily') relevantSportKeys.add(l.sport)
    }
  }
  const doneSports = await getDoneSportsForToday([...relevantSportKeys], userTz)

  try {
    if (byFormat.nba_dfs?.length) {
      if (!doneSports.has('basketball_nba')) {
        await computeDfsReadiness(byFormat.nba_dfs, userId, todayET, 'nba_dfs_rosters', 'nba_dfs_roster_slots', 'nba_dfs_salaries', result, yesterdayET, 9)
      }
    }
    if (byFormat.wnba_dfs?.length) {
      if (!doneSports.has('basketball_wnba')) {
        await computeDfsReadiness(byFormat.wnba_dfs, userId, todayET, 'wnba_dfs_rosters', 'wnba_dfs_roster_slots', 'wnba_dfs_salaries', result, yesterdayET, 9)
      }
    }
    if (byFormat.mlb_dfs?.length) {
      if (!doneSports.has('baseball_mlb')) {
        await computeDfsReadiness(byFormat.mlb_dfs, userId, todayET, 'mlb_dfs_rosters', 'mlb_dfs_roster_slots', 'mlb_dfs_salaries', result, yesterdayET, 10)
      }
    }
    if (byFormat.survivor?.length) {
      // Filter out daily survivor leagues whose sport day is done, AND
      // NFL survivor leagues while the NFL is still in preseason. Full
      // Season NFL survivors created before kickoff have Week 1 anchored
      // to this week's Tuesday (auto by generateLeagueWeeks), so the
      // current-week gate in computeSurvivorReadiness would mark them
      // red even though NFL Week 1 is 30+ days out.
      let nflIsPreSeason = false
      try {
        const { getCurrentNflWeek } = await import('./tdPassService.js')
        const { isPreSeason } = await getCurrentNflWeek()
        nflIsPreSeason = !!isPreSeason
      } catch { /* leave false — don't let this gate break readiness */ }
      const eligible = byFormat.survivor.filter((l) => {
        const isDaily = l.settings?.pick_frequency === 'daily'
        if (isDaily && doneSports.has(l.sport)) return false
        if (nflIsPreSeason && l.sport === 'americanfootball_nfl') return false
        return true
      })
      if (eligible.length) await computeSurvivorReadiness(eligible, userId, result)
    }
    if (byFormat.hr_derby?.length) {
      if (!doneSports.has('baseball_mlb')) {
        await computeHrDerbyReadiness(byFormat.hr_derby, userId, todayET, result)
      }
    }
    if (byFormat.strikeouts?.length) {
      if (!doneSports.has('baseball_mlb')) {
        await computeStrikeoutsReadiness(byFormat.strikeouts, userId, todayET, result)
      }
    }
    if (byFormat.three_point?.length) {
      if (!doneSports.has('basketball_nba')) {
        await computeThreePointReadiness(byFormat.three_point, userId, todayET, result)
      }
    }
    if (byFormat.wnba_three_point?.length) {
      if (!doneSports.has('basketball_wnba')) {
        await computeWnbaThreePointReadiness(byFormat.wnba_three_point, userId, todayET, result)
      }
    }
    if (byFormat.td_pass?.length) {
      await computeTdPassReadiness(byFormat.td_pass, userId, result)
    }
    for (const [fmt, table] of Object.entries(WEEKLY_THREE_PICK_TABLES)) {
      if (byFormat[fmt]?.length) {
        await computeWeeklyThreePickReadiness(byFormat[fmt], userId, result, table)
      }
    }
    if (byFormat.fantasy?.length) {
      await computeFantasyReadiness(byFormat.fantasy, userId, result)
    }
    if (byFormat.pickem?.length) {
      await computePickemReadiness(byFormat.pickem, userId, result)
    }
    if (byFormat.squares?.length) {
      await computeSquaresReadiness(byFormat.squares, userId, result)
    }
    if (byFormat.bracket?.length) {
      await computeBracketReadiness(byFormat.bracket, userId, result)
    }
    // Salary cap fantasy is the same league.format='fantasy' bucket — handled
    // inside computeFantasyReadiness now.
  } catch (err) {
    logger.error({ err }, 'Failed to compute league readiness')
  }

  // Downgrade leagues whose picks include an injured (Out) player. Same
  // pattern as FF: the user already submitted picks (so we'd otherwise
  // mark them ready/attention), but they need to swap an out player.
  try {
    await applyInjuryDowngrades(byFormat, userId, todayET, result)
  } catch (err) {
    logger.error({ err }, 'Failed to apply injury downgrades to readiness')
  }

  // Anything we don't have a definite signal for stays null (no clip).
  // Showing nothing is strictly better than lying with a green dot.
  return result
}

// Statuses that mean the player CANNOT play, not merely that he might not.
//
// "Out" is one week; IR, PUP, NA and a suspension are longer than that and
// strictly more severe, yet they were grouped with Questionable as a yellow
// flag. A manager with De'Von Achane on IR in his starting lineup saw an
// amber "needs eyes" marker on a slot that is a guaranteed zero.
//
// Doubtful and Questionable stay yellow — those are genuine judgement calls.
//
// Suspensions are matched by PREFIX, not by name. Sleeper writes 'Sus',
// 'Suspended' AND 'Suspension'; this list carried the first two, so Montez
// Sweat ('Suspension') started a week with the flag showing green. Kept
// separate from utils/injuryStatus.js on purpose — that set includes
// Doubtful, which stays yellow here because it is a judgement call.
const UNAVAILABLE_STATUSES = new Set([
  'out', 'ir', 'injured reserve', 'pup', 'na', 'sus', 'suspended', 'suspension', 'dnr',
])
const isUnavailableStatus = (s) => {
  const v = String(s || '').trim().toLowerCase()
  return v.startsWith('sus') || UNAVAILABLE_STATUSES.has(v)
}

async function applyInjuryDowngrades(byFormat, userId, todayET, result) {
  // Split injured players into Out (red downgrade) and yellow-flag (Q / DTD /
  // Doubtful / IR — yellow downgrade). Probable doesn't downgrade.
  const isYellowStatus = (s) => s && s !== 'Probable' && !isUnavailableStatus(s)
  const downgradeAttention = (leagueId, detail) => {
    // Only downgrade from 'ready' — don't overwrite a more severe 'action'.
    const cur = result.get(leagueId)
    if (cur?.state === 'action') return
    set(result, leagueId, 'attention', detail)
  }

  // ── NBA daily (Three-Point) ─────────────────────────────────────
  if (byFormat.three_point?.length) {
    const leagueIds = byFormat.three_point.map((l) => l.id)
    const { data: salaryRows } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, injury_status')
      .eq('game_date', todayET)
      .not('injury_status', 'is', null)
    const outIds = []
    const yellowIds = []
    for (const r of salaryRows || []) {
      if (isUnavailableStatus(r.injury_status)) outIds.push(r.espn_player_id)
      else if (isYellowStatus(r.injury_status)) yellowIds.push(r.espn_player_id)
    }
    if (outIds.length || yellowIds.length) {
      const { data: badPicks } = await supabase
        .from('three_point_picks')
        .select('league_id, espn_player_id')
        .in('league_id', leagueIds)
        .eq('user_id', userId)
        .eq('game_date', todayET)
        .in('espn_player_id', [...outIds, ...yellowIds])
      const outSet = new Set(outIds)
      const outHit = new Set()
      const yellowHit = new Set()
      for (const p of badPicks || []) {
        if (outSet.has(p.espn_player_id)) outHit.add(p.league_id)
        else yellowHit.add(p.league_id)
      }
      for (const id of outHit) set(result, id, 'action', 'Injured player on lineup — swap before tip-off')
      for (const id of yellowHit) if (!outHit.has(id)) downgradeAttention(id, 'Questionable/DTD player on lineup')
    }
  }

  // ── WNBA daily (Three-Point) ────────────────────────────────────
  if (byFormat.wnba_three_point?.length) {
    const leagueIds = byFormat.wnba_three_point.map((l) => l.id)
    const { data: salaryRows } = await supabase
      .from('wnba_dfs_salaries')
      .select('espn_player_id, injury_status')
      .eq('game_date', todayET)
      .not('injury_status', 'is', null)
    const outIds = []
    const yellowIds = []
    for (const r of salaryRows || []) {
      if (isUnavailableStatus(r.injury_status)) outIds.push(r.espn_player_id)
      else if (isYellowStatus(r.injury_status)) yellowIds.push(r.espn_player_id)
    }
    if (outIds.length || yellowIds.length) {
      const { data: badPicks } = await supabase
        .from('wnba_three_point_picks')
        .select('league_id, espn_player_id')
        .in('league_id', leagueIds)
        .eq('user_id', userId)
        .eq('game_date', todayET)
        .in('espn_player_id', [...outIds, ...yellowIds])
      const outSet = new Set(outIds)
      const outHit = new Set()
      const yellowHit = new Set()
      for (const p of badPicks || []) {
        if (outSet.has(p.espn_player_id)) outHit.add(p.league_id)
        else yellowHit.add(p.league_id)
      }
      for (const id of outHit) set(result, id, 'action', 'Injured player on lineup — swap before tip-off')
      for (const id of yellowHit) if (!outHit.has(id)) downgradeAttention(id, 'Questionable/DTD player on lineup')
    }
  }

  // ── MLB daily (HR Derby + Strikeouts) ───────────────────────────
  const mlbDaily = []
  if (byFormat.hr_derby?.length) mlbDaily.push({ table: 'hr_derby_picks', leagues: byFormat.hr_derby })
  if (byFormat.strikeouts?.length) mlbDaily.push({ table: 'strikeouts_picks', leagues: byFormat.strikeouts })
  if (mlbDaily.length) {
    const { data: salaryRows } = await supabase
      .from('mlb_dfs_salaries')
      .select('espn_player_id, injury_status')
      .eq('game_date', todayET)
      .not('injury_status', 'is', null)
    const outIds = []
    const yellowIds = []
    for (const r of salaryRows || []) {
      if (isUnavailableStatus(r.injury_status)) outIds.push(r.espn_player_id)
      else if (isYellowStatus(r.injury_status)) yellowIds.push(r.espn_player_id)
    }
    if (outIds.length || yellowIds.length) {
      const outSet = new Set(outIds)
      for (const { table, leagues } of mlbDaily) {
        const leagueIds = leagues.map((l) => l.id)
        const { data: badPicks } = await supabase
          .from(table)
          .select('league_id, espn_player_id')
          .in('league_id', leagueIds)
          .eq('user_id', userId)
          .eq('game_date', todayET)
          .in('espn_player_id', [...outIds, ...yellowIds])
        const outHit = new Set()
        const yellowHit = new Set()
        for (const p of badPicks || []) {
          if (outSet.has(p.espn_player_id)) outHit.add(p.league_id)
          else yellowHit.add(p.league_id)
        }
        for (const id of outHit) set(result, id, 'action', 'Injured player on lineup — swap before first pitch')
        for (const id of yellowHit) if (!outHit.has(id)) downgradeAttention(id, 'Questionable/DTD player on lineup')
      }
    }
  }

  // ── NFL weekly (Sacks, Ints, Tackles, Receptions, TD Pass) ──────
  // Driven off the same table map as readiness itself, so a format can't be
  // wired into one sweep and forgotten in the other — which is how Tackles
  // and Receptions ended up with no clip and no injury downgrade.
  const nflWeekly = []
  for (const [fmt, table] of Object.entries(WEEKLY_THREE_PICK_TABLES)) {
    if (byFormat[fmt]?.length) nflWeekly.push({ table, col: 'sleeper_player_id', leagues: byFormat[fmt] })
  }
  if (byFormat.td_pass?.length) nflWeekly.push({ table: 'td_pass_picks', col: 'qb_player_id', leagues: byFormat.td_pass })

  // Survivor pools can be player-based (touchdown survivor writes player_id /
  // player_name), and those picks are just as swappable — and just as ruined
  // by an inactive — as any weekly pick. They read from the same nfl_players
  // injury set below, but can't join the loop above: survivor_picks has no
  // week/season columns, keying off league_week_id and status instead.
  // Only leagues readiness actually computed a state for. The dispatch above
  // deliberately skips some survivor leagues (daily pools whose sport is done
  // for the day, NFL pools still in preseason) and leaving those blank is the
  // point — a downgrade here would conjure a clip where the file's own rule
  // is that showing nothing beats lying with one.
  const survivorLeagues = (byFormat.survivor || []).filter((l) => result.get(l.id)?.state)

  if (nflWeekly.length || survivorLeagues.length) {
    const { data: injuredPlayers } = await supabase
      .from('nfl_players')
      .select('id, injury_status')
      .not('injury_status', 'is', null)
      .not('team', 'is', null)
    const outIds = []
    const yellowIds = []
    for (const p of injuredPlayers || []) {
      if (isUnavailableStatus(p.injury_status)) outIds.push(p.id)
      else if (isYellowStatus(p.injury_status)) yellowIds.push(p.id)
    }
    if (outIds.length || yellowIds.length) {
      const outSet = new Set(outIds)

      if (survivorLeagues.length) {
        // Only `pending` picks. lockPicks flips a pick to `locked` the moment
        // its game kicks off, and a locked pick can't be changed — telling
        // someone their player is Out once it's too late to swap is noise,
        // not a warning. Team-based picks carry a null player_id and simply
        // don't match the `.in()`.
        const { data: badPicks } = await supabase
          .from('survivor_picks')
          .select('league_id, player_id')
          .in('league_id', survivorLeagues.map((l) => l.id))
          .eq('user_id', userId)
          .eq('status', 'pending')
          .in('player_id', [...outIds, ...yellowIds])
        const outHit = new Set()
        const yellowHit = new Set()
        for (const p of badPicks || []) {
          if (outSet.has(p.player_id)) outHit.add(p.league_id)
          else yellowHit.add(p.league_id)
        }
        for (const id of outHit) set(result, id, 'action', 'Injured player on your survivor pick — swap before kickoff')
        for (const id of yellowHit) if (!outHit.has(id)) downgradeAttention(id, 'Questionable player on your survivor pick')
      }

      if (!nflWeekly.length) return
      const { getCurrentNflWeek } = await import('./tdPassService.js')
      const { week, season } = await getCurrentNflWeek()
      for (const { table, col, leagues } of nflWeekly) {
        const leagueIds = leagues.map((l) => l.id)
        const { data: badPicks } = await supabase
          .from(table)
          .select(`league_id, ${col}`)
          .in('league_id', leagueIds)
          .eq('user_id', userId)
          .eq('week', week)
          .eq('season', season)
          .in(col, [...outIds, ...yellowIds])
        const outHit = new Set()
        const yellowHit = new Set()
        for (const p of badPicks || []) {
          if (outSet.has(p[col])) outHit.add(p.league_id)
          else yellowHit.add(p.league_id)
        }
        for (const id of outHit) set(result, id, 'action', `Injured player on Week ${week} pick — swap before kickoff`)
        for (const id of yellowHit) if (!outHit.has(id)) downgradeAttention(id, `Questionable player on Week ${week} pick`)
      }
    }
  }
}

/**
 * DFS readiness: a roster exists for tonight AND none of its players have an
 * injury status of 'Out'. Players with 'Questionable' / 'Day-To-Day' flag the
 * lineup as 'attention'.
 */
async function computeDfsReadiness(leagues, userId, todayET, rosterTable, slotTable, salaryTable, result, yesterdayET, expectedSlotCount) {
  const leagueIds = leagues.map((l) => l.id)
  // Check today's roster first; if none found for a league, fall back to
  // yesterday's — handles post-midnight when last night's games are still live.
  const { data: todayRosters } = await supabase
    .from(rosterTable)
    .select(`id, league_id, game_date, ${slotTable}(espn_player_id)`)
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('game_date', todayET)

  const { data: yesterdayRosters } = yesterdayET ? await supabase
    .from(rosterTable)
    .select(`id, league_id, game_date, ${slotTable}(espn_player_id)`)
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('game_date', yesterdayET)
    : { data: [] }

  // Check if yesterday's games are still live (any game from yesterday not final).
  // Also scope the yesterday fallback to the legitimate post-midnight overlap
  // window (before 8am ET) — outside that window, showing yesterday's roster as
  // "today's readiness" is a lie. A stale 'live' game status in the DB should
  // not keep pinning the card to yesterday all day long.
  let yesterdayStillLive = false
  const nowEtHour = parseInt(
    new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }),
    10
  )
  const inOverlapWindow = nowEtHour < 8
  if (inOverlapWindow && yesterdayET && yesterdayET !== todayET) {
    const sportKeyForTable = rosterTable === 'nba_dfs_rosters' ? 'basketball_nba'
      : rosterTable === 'wnba_dfs_rosters' ? 'basketball_wnba'
      : 'baseball_mlb'
    const { data: sportRow } = await supabase.from('sports').select('id').eq('key', sportKeyForTable).single()
    if (sportRow) {
      const yStart = new Date(yesterdayET + 'T00:00:00-05:00')
      const yEnd = new Date(yStart.getTime() + 36 * 60 * 60 * 1000)
      const { count } = await supabase
        .from('games')
        .select('id', { count: 'exact', head: true })
        .eq('sport_id', sportRow.id)
        .eq('status', 'live')
        .gte('starts_at', yStart.toISOString())
        .lte('starts_at', yEnd.toISOString())
      yesterdayStillLive = (count || 0) > 0
    }
  }

  // No-slate gate: if there are no games today for this sport (and last
  // night's slate isn't still overlapping into the morning), skip readiness
  // entirely so every league of this sport shows no clip. Without this,
  // empty WNBA/MLB off-days red-flagged every member with "you haven't set
  // tonight's lineup" for a slate that doesn't exist.
  //
  // Games-table fallback: WNBA odds sync sometimes lags the day's slate
  // by hours, but the DFS salary generator pulls straight from ESPN and
  // populates <sport>_dfs_salaries earlier. If today has salary rows,
  // treat that as a slate even when the games table is still empty —
  // otherwise brand-new leagues on day 1 show no readiness flag until
  // odds sync catches up.
  const dfsSport = rosterTable === 'nba_dfs_rosters' ? 'nba'
    : rosterTable === 'wnba_dfs_rosters' ? 'wnba'
    : 'mlb'
  const firstGameToday = await earliestDfsGameStart(dfsSport, todayET)
  let salariesExistToday = false
  if (!firstGameToday && !yesterdayStillLive) {
    const { count } = await supabase
      .from(salaryTable)
      .select('espn_player_id', { count: 'exact', head: true })
      .eq('game_date', todayET)
    salariesExistToday = (count || 0) > 0
  }
  if (!firstGameToday && !yesterdayStillLive && !salariesExistToday) return

  const rosterByLeague = {}
  for (const r of todayRosters || []) rosterByLeague[r.league_id] = r
  // Yesterday fallback — only if yesterday's games are still live
  if (yesterdayStillLive) {
    for (const r of yesterdayRosters || []) {
      if (!rosterByLeague[r.league_id]) rosterByLeague[r.league_id] = r
    }
  }
  // Use the matched roster's date for salary lookups
  const effectiveDateByLeague = {}
  for (const [lid, r] of Object.entries(rosterByLeague)) effectiveDateByLeague[lid] = r.game_date || todayET

  // Pull injury statuses for every player on every roster in one query
  const allPlayerIds = new Set()
  for (const r of Object.values(rosterByLeague)) {
    for (const slot of r[slotTable] || []) {
      if (slot.espn_player_id) allPlayerIds.add(slot.espn_player_id)
    }
  }
  // Pull salary rows for both today and yesterday so injury data matches
  // whichever date the roster was found under.
  const knownPlayer = new Set()
  const injuryByPlayer = {}
  const lineupByPlayer = {}
  if (allPlayerIds.size > 0) {
    const dates = [todayET]
    if (yesterdayET && yesterdayET !== todayET) dates.push(yesterdayET)
    const lineupSelect = rosterTable === 'mlb_dfs_rosters' ? ', lineup_status' : ''
    const { data: salaries } = await supabase
      .from(salaryTable)
      .select(`espn_player_id, injury_status${lineupSelect}`)
      .in('game_date', dates)
      .in('espn_player_id', [...allPlayerIds])
    for (const s of salaries || []) {
      knownPlayer.add(s.espn_player_id)
      if (s.injury_status) injuryByPlayer[s.espn_player_id] = s.injury_status
      if ('lineup_status' in s) lineupByPlayer[s.espn_player_id] = s.lineup_status
    }
  }

  for (const l of leagues) {
    const r = rosterByLeague[l.id]
    if (!r) {
      set(result, l.id, 'action', "You haven't set tonight's lineup")
      continue
    }
    const slots = r[slotTable] || []
    // An empty or incomplete roster is not a set lineup — even if a row exists
    // in the rosters table, the user still has work to do. Without this guard,
    // an empty slot list passes `.every()` vacuously and falsely reports ready.
    if (slots.length < expectedSlotCount) {
      set(result, l.id, 'action', "You haven't set tonight's lineup")
      continue
    }
    // Every roster player must have a known salary row for us to trust the
    // injury check. If any player is missing from the salaries table for
    // tonight, leave readiness null rather than green-lying.
    const allKnown = slots.every((s) => knownPlayer.has(s.espn_player_id))
    if (!allKnown) {
      // Don't set anything — readiness stays null and the card shows no clip
      continue
    }
    const outPlayers = []
    const flagged = []
    const notStarting = []
    const lineupPending = []
    const trackLineup = rosterTable === 'mlb_dfs_rosters'
    for (const slot of slots) {
      const status = injuryByPlayer[slot.espn_player_id]
      if (isUnavailableStatus(status)) outPlayers.push(status)
      else if (status && status !== 'Probable' && !isUnavailableStatus(status)) flagged.push(status)
      if (trackLineup) {
        const ls = lineupByPlayer[slot.espn_player_id]
        if (ls === 'not_starting') notStarting.push(slot.espn_player_id)
        else if (ls == null) lineupPending.push(slot.espn_player_id)
      }
    }
    // Severity order: Out players or NS lineup → action (red); injury flagged or
    // lineup pending → attention (yellow); all clear → ready (green).
    if (outPlayers.length > 0 || notStarting.length > 0) {
      const parts = []
      if (outPlayers.length > 0) parts.push(`${outPlayers.length} Out`)
      if (notStarting.length > 0) parts.push(`${notStarting.length} not starting`)
      set(result, l.id, 'action', `${parts.join(', ')} on your lineup`)
    } else if (flagged.length > 0 || lineupPending.length > 0) {
      const parts = []
      if (flagged.length > 0) {
        parts.push(flagged.length === 1 ? `1 ${flagged[0]}` : `${flagged.length} flagged`)
      }
      if (lineupPending.length > 0) parts.push(`${lineupPending.length} lineup pending`)
      set(result, l.id, 'attention', `${parts.join(', ')} on your lineup`)
    } else {
      set(result, l.id, 'ready', 'Lineup set, no injuries')
    }
  }
}

/**
 * Survivor readiness: ready if the user is eliminated (no action possible),
 * or if they have a pick for the current league_week (status pending/locked/
 * survived). Otherwise → action.
 */
async function computeSurvivorReadiness(leagues, userId, result) {
  const leagueIds = leagues.map((l) => l.id)
  const now = new Date().toISOString()

  // Pull every period for these leagues so we can pick whichever one
  // matches the survivor service's "current period" rule:
  // (a) the period whose starts_at <= now <= ends_at, or
  // (b) if none match (between periods), the next upcoming period.
  const { data: weeks } = await supabase
    .from('league_weeks')
    .select('id, league_id, starts_at, ends_at')
    .in('league_id', leagueIds)
    .order('starts_at', { ascending: true })

  const weeksByLeague = {}
  for (const w of weeks || []) {
    if (!weeksByLeague[w.league_id]) weeksByLeague[w.league_id] = []
    weeksByLeague[w.league_id].push(w)
  }
  const currentWeekByLeague = {}
  for (const [lid, wks] of Object.entries(weeksByLeague)) {
    const active = wks.find((w) => w.starts_at <= now && w.ends_at >= now)
    if (active) {
      currentWeekByLeague[lid] = active
    } else {
      const upcoming = wks.find((w) => w.starts_at > now)
      if (upcoming) currentWeekByLeague[lid] = upcoming
    }
  }

  // Pull this user's picks for ALL of these leagues — match by league_id
  // rather than by week_id so a pick made for an adjacent period (e.g.
  // user picked early for the next week) still counts as "ready".
  const { data: picks } = await supabase
    .from('survivor_picks')
    .select('league_id, league_week_id, status')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
  const picksByLeague = {}
  for (const p of picks || []) {
    if (!picksByLeague[p.league_id]) picksByLeague[p.league_id] = []
    picksByLeague[p.league_id].push(p)
  }

  // Eliminated users don't need to do anything
  const { data: members } = await supabase
    .from('league_members')
    .select('league_id, lives_remaining')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
  const eliminatedSet = new Set(
    (members || []).filter((m) => m.lives_remaining === 0).map((m) => m.league_id)
  )

  for (const l of leagues) {
    if (eliminatedSet.has(l.id)) {
      set(result, l.id, 'ready', "You're eliminated — no action needed")
      continue
    }
    const week = currentWeekByLeague[l.id]
    if (!week) {
      // No current/upcoming period found — nothing to do
      set(result, l.id, 'ready', 'No active period')
      continue
    }
    const userPicks = picksByLeague[l.id] || []
    const currentPick = userPicks.find((p) => p.league_week_id === week.id)

    // A pick for the current period — even a settled one — keeps the card
    // green. Nick's rule: don't nag on a day where a pick was made. Once
    // the ET calendar day rolls over (6 AM ET / 3 AM PT), the `week`
    // selector naturally advances to the next period, and if no pick
    // exists for that new period, the red flag fires below.
    if (currentPick) {
      set(result, l.id, 'ready', 'Survivor pick submitted')
      continue
    }

    // No pick for the current period. Flag red only if that period is
    // active NOW (not just approaching it). Pre-start leagues get no
    // flag so the card stays clean before kickoff.
    const isActiveNow = week.starts_at <= now && week.ends_at >= now
    if (isActiveNow) {
      set(result, l.id, 'action', "You haven't made this period's pick")
    }
  }
}

// Shared helper for HR Derby + Strikeouts readiness — both pull picks per
// league, join lineup_status from mlb_dfs_salaries, and downgrade the
// per-league state based on confirmed/pending/not_starting counts.
//   no picks      → action (red, "you haven't picked")
//   any NS pick   → action (red, "X not starting on your picks")
//   any pending   → attention (yellow, "X lineup pending on your picks")
//   all confirmed → ready (green)
async function computeMlbContestReadiness(leagues, userId, todayET, result, opts) {
  const { picksTable, noPickDetail, noun } = opts
  if (!(await earliestDfsGameStart('mlb', todayET))) return
  const leagueIds = leagues.map((l) => l.id)
  const { data: picks } = await supabase
    .from(picksTable)
    .select('league_id, espn_player_id')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('game_date', todayET)

  const picksByLeague = {}
  const allEspnIds = new Set()
  for (const p of picks || []) {
    if (!picksByLeague[p.league_id]) picksByLeague[p.league_id] = []
    picksByLeague[p.league_id].push(p)
    if (p.espn_player_id) allEspnIds.add(p.espn_player_id)
  }

  const lineupByPlayer = {}
  if (allEspnIds.size > 0) {
    const { data: salaries } = await supabase
      .from('mlb_dfs_salaries')
      .select('espn_player_id, lineup_status')
      .eq('game_date', todayET)
      .in('espn_player_id', [...allEspnIds])
    for (const s of salaries || []) lineupByPlayer[s.espn_player_id] = s.lineup_status
  }

  for (const l of leagues) {
    const leaguePicks = picksByLeague[l.id] || []
    const n = leaguePicks.length
    if (n === 0) {
      set(result, l.id, 'action', noPickDetail)
      continue
    }
    let notStarting = 0
    let pending = 0
    for (const p of leaguePicks) {
      const ls = lineupByPlayer[p.espn_player_id]
      if (ls === 'not_starting') notStarting++
      else if (ls == null) pending++
    }
    if (notStarting > 0) {
      set(result, l.id, 'action', `${notStarting} not starting on your picks`)
    } else if (pending > 0) {
      set(result, l.id, 'attention', `${pending} lineup pending on your picks`)
    } else {
      set(result, l.id, 'ready', `${n}/3 ${noun}${n === 1 ? '' : 's'} confirmed for today`)
    }
  }
}

async function computeHrDerbyReadiness(leagues, userId, todayET, result) {
  await computeMlbContestReadiness(leagues, userId, todayET, result, {
    picksTable: 'hr_derby_picks',
    noPickDetail: "You haven't picked today's hitters",
    noun: 'hitter',
  })
}

async function computeStrikeoutsReadiness(leagues, userId, todayET, result) {
  await computeMlbContestReadiness(leagues, userId, todayET, result, {
    picksTable: 'strikeouts_picks',
    noPickDetail: "You haven't picked today's pitchers",
    noun: 'pitcher',
  })
}

async function computeThreePointReadiness(leagues, userId, todayET, result) {
  if (!(await earliestDfsGameStart('nba', todayET))) return
  const leagueIds = leagues.map((l) => l.id)
  const { data: picks } = await supabase
    .from('three_point_picks')
    .select('league_id')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('game_date', todayET)
  const countByLeague = {}
  for (const p of picks || []) {
    countByLeague[p.league_id] = (countByLeague[p.league_id] || 0) + 1
  }
  for (const l of leagues) {
    const n = countByLeague[l.id] || 0
    if (n > 0) set(result, l.id, 'ready', `${n}/3 shooter${n === 1 ? '' : 's'} picked for tonight`)
    else set(result, l.id, 'action', "You haven't picked tonight's shooters")
  }
}

async function computeWnbaThreePointReadiness(leagues, userId, todayET, result) {
  if (!(await earliestDfsGameStart('wnba', todayET))) return
  const leagueIds = leagues.map((l) => l.id)
  const { data: picks } = await supabase
    .from('wnba_three_point_picks')
    .select('league_id')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('game_date', todayET)
  const countByLeague = {}
  for (const p of picks || []) {
    countByLeague[p.league_id] = (countByLeague[p.league_id] || 0) + 1
  }
  for (const l of leagues) {
    const n = countByLeague[l.id] || 0
    if (n > 0) set(result, l.id, 'ready', `${n}/3 shooter${n === 1 ? '' : 's'} picked for tonight`)
    else set(result, l.id, 'action', "You haven't picked tonight's shooters")
  }
}

async function computeTdPassReadiness(leagues, userId, result) {
  const { getCurrentNflWeek } = await import('./tdPassService.js')
  const { week, isPreSeason } = await getCurrentNflWeek()
  // Preseason: Week 1 hasn't kicked off yet. A red "Week 1 QB not picked"
  // flag on brand-new leagues weeks before the season starts spooked new
  // members Nick was inviting for launch — surfaces as urgency for an
  // event that isn't imminent. Skip readiness until Week 1 actually opens.
  if (isPreSeason) return
  const leagueIds = leagues.map((l) => l.id)
  const { data: picks } = await supabase
    .from('td_pass_picks')
    .select('league_id')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('week', week)
  const has = new Set((picks || []).map((p) => p.league_id))
  for (const l of leagues) {
    if (has.has(l.id)) set(result, l.id, 'ready', `Week ${week} QB picked`)
    else set(result, l.id, 'action', `Week ${week} QB not picked yet`)
  }
}

/**
 * Sacks, Ints, Tackles and Receptions are one contest with four different
 * stats: pick exactly three NFL players for the week (every one of those
 * routes rejects `players.length !== 3`). Readiness is therefore identical
 * across them apart from which picks table to count.
 *
 * This used to be one copy-pasted function per format, and when Tackles and
 * Receptions were added nobody made a fifth and sixth copy — so those two
 * formats silently produced no clip at all, for anyone, ever. Keeping it
 * table-driven means adding the next stat contest is a one-line entry here
 * and in the injury sweep, not a new function to forget.
 */
const WEEKLY_THREE_PICK_TABLES = {
  sacks: 'sacks_picks',
  ints: 'ints_picks',
  tackles: 'tackles_picks',
  receptions: 'receptions_picks',
}

async function computeWeeklyThreePickReadiness(leagues, userId, result, table) {
  const { getCurrentNflWeek } = await import('./tdPassService.js')
  const { week, isPreSeason } = await getCurrentNflWeek()
  if (isPreSeason) return
  const leagueIds = leagues.map((l) => l.id)
  const { data: picks } = await supabase
    .from(table)
    .select('league_id')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
    .eq('week', week)
  const counts = {}
  for (const p of picks || []) counts[p.league_id] = (counts[p.league_id] || 0) + 1
  for (const l of leagues) {
    const n = counts[l.id] || 0
    if (n >= 3) set(result, l.id, 'ready', `Week ${week} picks in (3/3)`)
    else if (n > 0) set(result, l.id, 'attention', `Week ${week} picks in (${n}/3)`)
    else set(result, l.id, 'action', `Week ${week} picks not in yet`)
  }
}

/**
 * Check if all NFL games for a given fantasy week are final/postponed.
 * When true, the readiness clip should be suppressed until the week rolls over.
 */
async function isNflWeekDone(week, season) {
  if (!week || !season) return false
  try {
    const { getNflGamesForWeek } = await import('./sleeperService.js')
    // Sleeper doesn't have a direct week→games endpoint, so we check our DB
    // for NFL games in the week's date range. NFL weeks roughly:
    // Thursday through Monday. We check if any game is still upcoming/live.
    const { data: sportRow } = await supabase
      .from('sports')
      .select('id')
      .eq('key', 'americanfootball_nfl')
      .single()
    if (!sportRow) return false

    // Get all NFL games that have fantasy stats for this week
    const { data: stats } = await supabase
      .from('nfl_player_stats')
      .select('player_id')
      .eq('week', week)
      .eq('season', season)
      .limit(1)

    // If no stats rows exist for this week, the week hasn't started
    if (!stats?.length) return false

    // Check if any NFL game is still live or upcoming this week by looking at
    // games within a reasonable window. NFL weeks span Thu-Mon.
    // Alternative approach: check fantasy_matchups status
    const { data: matchups } = await supabase
      .from('fantasy_matchups')
      .select('status')
      .eq('week', week)
      .limit(5)

    // If all matchups for this week are 'completed', the week is done
    if (matchups?.length > 0 && matchups.every((m) => m.status === 'completed')) {
      return true
    }
  } catch {}
  return false
}

/**
 * Fantasy traditional: ready if every required starter slot is filled AND no
 * starter is currently 'Out'. Questionable starters → attention.
 */
async function computeFantasyReadiness(leagues, userId, result) {
  // Preseason gate — same reasoning as computeTdPassReadiness. A pre-Week 1
  // "Set your Week 1 lineup" flag on a fresh league weeks before kickoff
  // reads as urgency for an event that isn't imminent, which scares new
  // members. Traditional fantasy also hasn't even drafted yet in preseason.
  try {
    const { getCurrentNflWeek } = await import('./tdPassService.js')
    const { isPreSeason } = await getCurrentNflWeek()
    if (isPreSeason) return
  } catch { /* fall through — never let this gate silently break readiness */ }

  const leagueIds = leagues.map((l) => l.id)
  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('league_id, format, roster_slots, current_week, season')
    .in('league_id', leagueIds)
  const settingsByLeague = {}
  for (const s of settings || []) settingsByLeague[s.league_id] = s

  // Check if all NFL games for the current fantasy week are done.
  // If so, suppress clips until the week rolls over (Tuesday 3 AM ET).
  const weekDoneCache = {}
  for (const s of settings || []) {
    if (s.current_week && s.season) {
      const key = `${s.season}-${s.current_week}`
      if (!(key in weekDoneCache)) {
        weekDoneCache[key] = await isNflWeekDone(s.current_week, s.season)
      }
    }
  }

  const { data: rosters } = await supabase
    .from('fantasy_rosters')
    .select('league_id, player_id, slot, nfl_players(full_name, injury_status, bye_week, team)')
    .in('league_id', leagueIds)
    .eq('user_id', userId)

  // Eliminated managers have nothing left to set. `fantasy_eliminated_at` is
  // stamped only once a manager has no downstream matchup at all — missing
  // the playoffs outright (generatePlayoffBracket) or losing a bracket game
  // with no consolation slot to fall into (advancePlayoffRound) — so it is
  // exactly the "no more matchups" signal, consolation included.
  //
  // Readiness is a call to ACTION, the same principle that already excludes
  // kickoff-locked players below. A red "3/9 starting slots filled" on a team
  // whose season ended three weeks ago is asking for a move that changes
  // nothing and that the roster lock would refuse anyway.
  //
  // Salary cap never carries the stamp, so it is unaffected.
  const { data: fantasyMembers } = await supabase
    .from('league_members')
    .select('league_id, fantasy_eliminated_at')
    .in('league_id', leagueIds)
    .eq('user_id', userId)
  const eliminatedLeagueIds = new Set(
    (fantasyMembers || []).filter((m) => m.fantasy_eliminated_at).map((m) => m.league_id)
  )

  // Kickoff locks. Readiness is a call to ACTION, so it must only speak to
  // players the manager can still do something about. Before this, a starter
  // whose game had already been played still drove the flag red -- Kyler
  // Murray sat Out in a salary-cap lineup after his game finished, so the
  // card stayed red until the week rolled with nothing the manager could do.
  // Locked players are excluded from every injury/bye check below; if the
  // only problems are locked, the lineup reads green because everything
  // still editable is fine.
  let lockedTeams = new Set()
  try {
    const { getLockedTeamSet } = await import('./tdPassService.js')
    lockedTeams = await getLockedTeamSet()
  } catch (err) {
    // Fail OPEN (empty set = nothing locked = previous behaviour). Treating
    // an errored lookup as "everything locked" would suppress real warnings
    // about players who can still be benched.
    logger.warn({ err }, 'Readiness: locked-team lookup failed, treating all players as editable')
  }
  const isEditable = (p) => !p?.team || !lockedTeams.has(p.team)

  // Current NFL week — used to flag bye-week starters
  let currentNflWeek = null
  try {
    const { getCurrentNflWeek } = await import('./tdPassService.js')
    const w = await getCurrentNflWeek()
    currentNflWeek = w?.week || null
  } catch {}
  const rosterByLeague = {}
  for (const r of rosters || []) {
    if (!rosterByLeague[r.league_id]) rosterByLeague[r.league_id] = []
    rosterByLeague[r.league_id].push(r)
  }

  // Salary cap fantasy uses dfs_rosters keyed by nfl_week. Pre-fetch for all
  // salary cap leagues in one shot using the current NFL week, and join the
  // slot rows so we can apply the same injury/bye check as traditional.
  const salaryCapLeagueIds = (leagues || [])
    .filter((l) => settingsByLeague[l.id]?.format === 'salary_cap')
    .map((l) => l.id)
  let salaryCapRosterByLeague = {}
  if (salaryCapLeagueIds.length && currentNflWeek) {
    const { data: dfsRosters } = await supabase
      .from('dfs_rosters')
      .select('league_id, id, dfs_roster_slots(player_id, nfl_players(full_name, injury_status, bye_week, team))')
      .in('league_id', salaryCapLeagueIds)
      .eq('user_id', userId)
      .eq('nfl_week', currentNflWeek)
    for (const r of dfsRosters || []) salaryCapRosterByLeague[r.league_id] = r
  }

  for (const l of leagues) {
    const s = settingsByLeague[l.id]
    // No settings row at all → can't verify, leave null
    if (!s) continue
    // No flag at all, not a green one. A green check still draws the eye and
    // still says "there is a state here worth reporting" — for a season that
    // ended there is nothing to report either way. Survivor reports
    // elimination as 'ready'; Nick's call is that fantasy shows nothing.
    if (eliminatedLeagueIds.has(l.id)) continue
    // If all NFL games for this week are final, suppress the clip
    const weekKey = s.current_week && s.season ? `${s.season}-${s.current_week}` : null
    if (weekKey && weekDoneCache[weekKey]) continue
    // Salary cap fantasy: red if no lineup OR any Out player; yellow if any
    // Questionable/Doubtful; green otherwise. Bye-week players in the lineup
    // are also red since the slot is effectively wasted.
    if (s.format === 'salary_cap') {
      if (!currentNflWeek) continue // can't verify
      const r = salaryCapRosterByLeague[l.id]
      if (!r) {
        set(result, l.id, 'action', `No lineup set for week ${currentNflWeek}`)
        continue
      }
      // Only players whose game hasn't kicked off can still be swapped, so
      // only they can make this flag actionable.
      const slots = (r.dfs_roster_slots || []).filter((sl) => isEditable(sl.nfl_players))
      const onBye = slots.filter((sl) => sl.nfl_players?.bye_week === currentNflWeek)
      if (onBye.length > 0) {
        const summary = onBye.length === 1
          ? `${onBye[0].nfl_players?.full_name || 'A player'} is on bye`
          : `${onBye.length} players on bye this week`
        set(result, l.id, 'action', summary)
        continue
      }
      const outPlayers = slots.filter((sl) => isUnavailableStatus(sl.nfl_players?.injury_status))
      if (outPlayers.length > 0) {
        const summary = outPlayers.length === 1
          ? `${outPlayers[0].nfl_players?.full_name || 'A player'} is Out`
          : `${outPlayers.length} Out players in your lineup`
        set(result, l.id, 'action', summary)
        continue
      }
      const flagged = slots.filter((sl) => {
        const inj = sl.nfl_players?.injury_status
        return inj && inj !== 'Probable' && inj !== 'Out'
      })
      if (flagged.length > 0) {
        const summary = flagged.length === 1
          ? `${flagged[0].nfl_players?.full_name || 'A player'} is ${flagged[0].nfl_players?.injury_status}`
          : `${flagged.length} flagged players in your lineup`
        set(result, l.id, 'attention', summary)
      } else {
        set(result, l.id, 'ready', `Lineup set for week ${currentNflWeek}`)
      }
      continue
    }
    const slots = s.roster_slots || {}
    const requiredStarterCount =
      (slots.qb || 0) + (slots.rb || 0) + (slots.wr || 0) + (slots.te || 0) +
      (slots.flex || 0) + (slots.superflex || 0) + (slots.k || 0) + (slots.def || 0)
    if (requiredStarterCount === 0) continue // unknown roster shape, don't guess

    const myRoster = rosterByLeague[l.id] || []
    if (!myRoster.length) continue // draft not complete or empty roster — null
    const allStarters = myRoster.filter((r) => r.slot && r.slot !== 'bench' && r.slot !== 'ir')
    // Slot-count check uses ALL starters -- an unfilled slot is a real
    // problem whether or not the surrounding players have played. The
    // injury/bye checks below use only the editable ones.
    const starters = allStarters.filter((r) => isEditable(r.nfl_players))
    if (requiredStarterCount > 0 && allStarters.length < requiredStarterCount) {
      set(result, l.id, 'action', `${allStarters.length}/${requiredStarterCount} starting slots filled`)
      continue
    }
    // Bye-week starters take priority — if any starter is on bye this week,
    // that's an action item, not just an attention flag.
    const onBye = currentNflWeek
      ? starters.filter((r) => r.nfl_players?.bye_week === currentNflWeek)
      : []
    if (onBye.length > 0) {
      const summary = onBye.length === 1
        ? `${onBye[0].nfl_players?.full_name || 'A starter'} is on bye`
        : `${onBye.length} starters on bye this week`
      set(result, l.id, 'action', summary)
      continue
    }
    const outStarters = starters.filter((r) => isUnavailableStatus(r.nfl_players?.injury_status))
    if (outStarters.length > 0) {
      const summary = outStarters.length === 1
        ? `${outStarters[0].nfl_players?.full_name || 'A starter'} is Out`
        : `${outStarters.length} Out starters`
      set(result, l.id, 'action', summary)
      continue
    }
    const flagged = starters.filter((r) => {
      const inj = r.nfl_players?.injury_status
      return inj && inj !== 'Probable'
    })
    if (flagged.length === 0) {
      set(result, l.id, 'ready', 'Lineup set')
    } else {
      const summary = flagged.length === 1
        ? `${flagged[0].nfl_players?.full_name || 'A starter'} is ${flagged[0].nfl_players?.injury_status}`
        : `${flagged.length} flagged starters`
      set(result, l.id, 'attention', summary)
    }
  }
}

/**
 * Pickem: ready only if the user has submitted ALL required picks for the
 * current period. The required count comes from leagues.settings.games_per_week.
 * If that setting is missing we conservatively leave readiness null rather
 * than guessing.
 */
async function computePickemReadiness(leagues, userId, result) {
  const leagueIds = leagues.map((l) => l.id)
  const now = new Date().toISOString()

  // Pull all periods so we can match the active one by [starts_at, ends_at]
  // (mirrors the survivor approach — status can lag).
  const { data: weeks } = await supabase
    .from('league_weeks')
    .select('id, league_id, week_number, starts_at, ends_at')
    .in('league_id', leagueIds)
    .order('starts_at', { ascending: true })

  const weeksByLeague = {}
  for (const w of weeks || []) {
    if (!weeksByLeague[w.league_id]) weeksByLeague[w.league_id] = []
    weeksByLeague[w.league_id].push(w)
  }
  const currentWeekByLeague = {}
  for (const [lid, wks] of Object.entries(weeksByLeague)) {
    const active = wks.find((w) => w.starts_at <= now && w.ends_at >= now)
    currentWeekByLeague[lid] = active || wks.find((w) => w.starts_at > now) || null
  }

  const weekIds = Object.values(currentWeekByLeague).filter(Boolean).map((w) => w.id)
  const { data: picks } = weekIds.length
    ? await supabase
        .from('league_picks')
        .select('league_id, league_week_id')
        .in('league_week_id', weekIds)
        .eq('user_id', userId)
    : { data: [] }
  const countByLeague = {}
  for (const p of picks || []) {
    countByLeague[p.league_id] = (countByLeague[p.league_id] || 0) + 1
  }

  for (const l of leagues) {
    const week = currentWeekByLeague[l.id]
    if (!week) continue // no active period — leave null
    const required = Number(l.settings?.games_per_week) || null
    const n = countByLeague[l.id] || 0
    if (!required) {
      // Can't verify the threshold — leave the clip off rather than guess
      continue
    }
    if (n >= required) {
      set(result, l.id, 'ready', `${n}/${required} picks in for week ${week.week_number}`)
    } else if (n > 0) {
      set(result, l.id, 'attention', `${n}/${required} picks in for week ${week.week_number}`)
    } else {
      set(result, l.id, 'action', `0/${required} picks for week ${week.week_number}`)
    }
  }
}

/**
 * Squares: yellow once the user has claimed at least one square; green once
 * every square on the board (10x10 = 100 total) has been claimed by anyone.
 * Action (red) only when the user has claimed nothing yet.
 */
async function computeSquaresReadiness(leagues, userId, result) {
  const leagueIds = leagues.map((l) => l.id)
  const { data: boards } = await supabase
    .from('squares_boards')
    .select('id, league_id, total_squares')
    .in('league_id', leagueIds)
  const boardByLeague = {}
  for (const b of boards || []) boardByLeague[b.league_id] = b

  const boardIds = (boards || []).map((b) => b.id)
  const { data: claims } = boardIds.length
    ? await supabase
        .from('squares_claims')
        .select('board_id, user_id')
        .in('board_id', boardIds)
    : { data: [] }

  const totalByBoard = {}
  const myCountByBoard = {}
  for (const c of claims || []) {
    totalByBoard[c.board_id] = (totalByBoard[c.board_id] || 0) + 1
    if (c.user_id === userId) {
      myCountByBoard[c.board_id] = (myCountByBoard[c.board_id] || 0) + 1
    }
  }

  for (const l of leagues) {
    const board = boardByLeague[l.id]
    if (!board) continue // no board yet — leave null
    const expected = Number(board.total_squares) || 100
    const myClaims = myCountByBoard[board.id] || 0
    const totalClaims = totalByBoard[board.id] || 0
    if (myClaims === 0) {
      set(result, l.id, 'action', "You haven't claimed any squares")
    } else if (totalClaims < expected) {
      set(result, l.id, 'attention', `${myClaims} claimed · ${totalClaims}/${expected} board filled`)
    } else {
      set(result, l.id, 'ready', `Board full · you have ${myClaims}`)
    }
  }
}

/**
 * Bracket: yellow if the user is in the league but the bracket isn't filled
 * out yet (or hasn't been generated). Green once their entry has picks for
 * every matchup. Null if there's no tournament for the league.
 */
async function computeBracketReadiness(leagues, userId, result) {
  const leagueIds = leagues.map((l) => l.id)
  // Join in the template's picks_available_at so we can suppress the
  // red "you haven't picked" flag before picks are even open. Without
  // this, a World Cup bracket league created weeks before the bracket
  // publishes shows red on every card the moment the league is joined.
  const { data: tournaments } = await supabase
    .from('bracket_tournaments')
    .select('id, league_id, locks_at, status, bracket_templates(picks_available_at)')
    .in('league_id', leagueIds)
  const tournamentByLeague = {}
  for (const t of tournaments || []) tournamentByLeague[t.league_id] = t

  const tournamentIds = (tournaments || []).map((t) => t.id)

  // Total matchups per tournament (the target pick count)
  const { data: matchups } = tournamentIds.length
    ? await supabase
        .from('bracket_matchups')
        .select('tournament_id')
        .in('tournament_id', tournamentIds)
    : { data: [] }
  const matchupCountByTournament = {}
  for (const m of matchups || []) {
    matchupCountByTournament[m.tournament_id] =
      (matchupCountByTournament[m.tournament_id] || 0) + 1
  }

  // User entries
  const { data: entries } = tournamentIds.length
    ? await supabase
        .from('bracket_entries')
        .select('id, tournament_id')
        .in('tournament_id', tournamentIds)
        .eq('user_id', userId)
    : { data: [] }
  const entryByTournament = {}
  for (const e of entries || []) entryByTournament[e.tournament_id] = e

  // Pick count per entry
  const entryIds = (entries || []).map((e) => e.id)
  const { data: picks } = entryIds.length
    ? await supabase
        .from('bracket_picks')
        .select('entry_id')
        .in('entry_id', entryIds)
    : { data: [] }
  const pickCountByEntry = {}
  for (const p of picks || []) {
    pickCountByEntry[p.entry_id] = (pickCountByEntry[p.entry_id] || 0) + 1
  }

  const nowMs = Date.now()
  for (const l of leagues) {
    const t = tournamentByLeague[l.id]
    if (!t) continue // no tournament yet
    // If the template hasn't reached its picks_available_at, the bracket
    // isn't pickable yet — leave the clip off rather than red-flagging
    // users for action they can't take.
    const picksAvailableAt = t.bracket_templates?.picks_available_at
    if (picksAvailableAt && new Date(picksAvailableAt).getTime() > nowMs) {
      continue
    }
    const totalMatchups = matchupCountByTournament[t.id] || 0
    if (totalMatchups === 0) {
      // Tournament exists but bracket isn't published yet
      set(result, l.id, 'attention', "Bracket isn't available yet")
      continue
    }
    const entry = entryByTournament[t.id]
    if (!entry) {
      set(result, l.id, 'action', "You haven't filled out the bracket")
      continue
    }
    const filledPicks = pickCountByEntry[entry.id] || 0
    if (filledPicks >= totalMatchups) {
      set(result, l.id, 'ready', 'Bracket filled out')
    } else {
      set(result, l.id, 'action', `${filledPicks}/${totalMatchups} picks made`)
    }
  }
}
