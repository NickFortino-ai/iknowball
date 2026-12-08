import { supabase } from '../config/supabase.js'
import { fetchAll } from '../utils/fetchAll.js'
import { logger } from '../utils/logger.js'
import { isUnavailable } from '../utils/injuryStatus.js'

// Preseason QB ranking — used before Week 1 stats exist.
// Once any pass_td data is recorded, sorting switches to actual TDs.
const PRESEASON_QB_RANKING = [
  'Josh Allen', 'Joe Burrow', 'Lamar Jackson', 'Patrick Mahomes',
  'Matthew Stafford', 'Brock Purdy', 'Jalen Hurts', 'Sam Darnold',
  'Baker Mayfield', 'Jordan Love', 'Jared Goff', 'Caleb Williams',
  'Jayden Daniels', 'Dak Prescott', 'Justin Herbert', 'Bo Nix',
  'Drake Maye', 'CJ Stroud', 'Daniel Jones', 'Aaron Rodgers',
  'Trevor Lawrence', 'Cam Ward', 'Jaxson Dart', 'Kyler Murray',
  'Michael Penix', 'Bryce Young', 'Tyler Shough', 'Jacoby Brissett',
  'Shedeur Sanders', 'Geno Smith', 'Malik Willis',
]
const PRESEASON_QB_RANK = {}
PRESEASON_QB_RANKING.forEach((name, i) => { PRESEASON_QB_RANK[name] = i })

/**
 * Determine the current NFL week + season for the TD Pass competition.
 * Uses nfl_schedule directly so the result reflects what's actually loaded
 * in the DB (no Sleeper roundtrip required).
 *
 * Adds an `isPreSeason` flag: true when no Week 1 game has happened yet for
 * the current/upcoming season — i.e. we're in the offseason or preseason
 * window, before regular-season kickoff. Used to gate features that should
 * only be available before the season starts (e.g. traditional fantasy
 * league creation).
 */
export async function getCurrentNflWeek() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  // Find the smallest week number whose latest game is still today-or-future.
  const { data: rows } = await supabase
    .from('nfl_schedule')
    .select('season, week, game_date')
    .gte('game_date', today)
    .order('week', { ascending: true })
    .order('game_date', { ascending: true })
    .limit(1)
  if (rows?.length) {
    const season = rows[0].season
    const week = rows[0].week
    // If the only upcoming games we know about are Week 1 or later AND no
    // Week 1 game has actually started yet, we're still pre-season for this
    // year's schedule.
    const { data: w1Past } = await supabase
      .from('nfl_schedule')
      .select('id')
      .eq('season', season)
      .eq('week', 1)
      .lt('game_date', today)
      .limit(1)
    const isPreSeason = !w1Past?.length
    return { season, week, isPreSeason }
  }
  // Fallback: highest known week (offseason after a season ends, before
  // next year's schedule is loaded). Treat as pre-season so creation
  // gates open up.
  const { data: latest } = await supabase
    .from('nfl_schedule')
    .select('season, week')
    .order('season', { ascending: false })
    .order('week', { ascending: false })
    .limit(1)
  if (latest?.length) return { season: latest[0].season, week: latest[0].week, isPreSeason: true }
  return { season: new Date().getUTCFullYear(), week: 1, isPreSeason: true }
}

/**
 * Kickoff timestamp of the first NFL Week 1 game of the most recent season
 * loaded into nfl_schedule. Used to lock features that should only be
 * available before the regular season has actually started — e.g.
 * traditional fantasy league creation.
 *
 * Returns an ISO timestamp string, or null if no Week 1 schedule exists.
 */
export async function getSeasonOpenerKickoff() {
  // Latest season we know about in the schedule
  const { data: latestRow } = await supabase
    .from('nfl_schedule')
    .select('season')
    .order('season', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!latestRow?.season) return null
  const season = latestRow.season

  // Week 1 game dates for that season
  const { data: w1Rows } = await supabase
    .from('nfl_schedule')
    .select('game_date, home_team, away_team')
    .eq('season', season)
    .eq('week', 1)
  if (!w1Rows?.length) return null

  // The actual kickoff timestamps live on the games table. Find NFL games
  // matching those Week 1 dates and grab the earliest starts_at.
  const { data: sport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()
  if (!sport?.id) return null

  const dates = [...new Set(w1Rows.map((r) => r.game_date))].sort()
  if (!dates.length) return null
  const minDate = dates[0]
  const maxDate = dates[dates.length - 1]
  const { data: games } = await supabase
    .from('games')
    .select('starts_at')
    .eq('sport_id', sport.id)
    .gte('starts_at', `${minDate}T00:00:00Z`)
    .lt('starts_at', `${maxDate}T23:59:59Z`)
    .order('starts_at', { ascending: true })
    .limit(1)
  return games?.[0]?.starts_at || null
}

/**
 * Earliest kickoff time of the current NFL week. Used as the starts_at
 * for TD Pass leagues so the league doesn't appear "already started"
 * before the first game kicks off.
 */
export async function getCurrentWeekFirstKickoff() {
  const { week, season } = await getCurrentNflWeek()
  const { data: weekRows } = await supabase
    .from('nfl_schedule')
    .select('game_date')
    .eq('season', season)
    .eq('week', week)
  if (!weekRows?.length) return null
  const dates = weekRows.map((r) => r.game_date).sort()
  const minDate = dates[0]
  const maxDate = dates[dates.length - 1]

  const { data: sport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()
  if (!sport?.id) return null
  const { data: games } = await supabase
    .from('games')
    .select('starts_at')
    .eq('sport_id', sport.id)
    .gte('starts_at', `${minDate}T00:00:00Z`)
    .lt('starts_at', `${maxDate}T23:59:59Z`)
    .order('starts_at', { ascending: true })
    .limit(1)
  return games?.[0]?.starts_at || null
}

/**
 * Latest kickoff time of the current NFL week. Used as the joins_locked_at
 * for a TD Pass league created mid-week — users can join up until the start
 * of the very last game (e.g. MNF nightcap on a doubleheader week).
 *
 * Returns an ISO timestamp string, or null if no games are loaded.
 */
export async function getCurrentWeekLastKickoff() {
  const { week, season } = await getCurrentNflWeek()
  // Look up the date range for that week
  const { data: weekRows } = await supabase
    .from('nfl_schedule')
    .select('game_date')
    .eq('season', season)
    .eq('week', week)
  if (!weekRows?.length) return null
  const dates = weekRows.map((r) => r.game_date).sort()
  const minDate = dates[0]
  const maxDate = dates[dates.length - 1]

  // Find the latest NFL kickoff in that range from the games table (real ts)
  const { data: sport } = await supabase
    .from('sports')
    .select('id')
    .eq('key', 'americanfootball_nfl')
    .single()
  if (!sport?.id) return null
  const { data: games } = await supabase
    .from('games')
    .select('starts_at')
    .eq('sport_id', sport.id)
    .gte('starts_at', `${minDate}T00:00:00Z`)
    .lt('starts_at', `${maxDate}T23:59:59Z`)
    .order('starts_at', { ascending: false })
    .limit(1)
  return games?.[0]?.starts_at || null
}

/**
 * Set of NFL team abbreviations whose game has already started today (ET).
 * Used by every NFL pick-style contest (TD Pass, Sacks, Interceptions) to
 * lock players whose team has already kicked off.
 */
// Exported: the same mapping disambiguates a shared player name against the
// two teams in a game (there are two Justin Jeffersons, on MIN and CLE).
export const NFL_FULL_TO_ABBR_LOCK = {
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
 * Set of NFL team abbreviations whose CURRENT-WEEK game has already kicked off.
 * Lock per-game-kickoff (not midnight ET of the game day) by lifting precise
 * starts_at timestamps from the games table (Odds API). Falls back to the
 * old date-based lock for rows the games table is missing, and scopes the
 * lookup to the current NFL week so past weeks don't keep their teams locked
 * forever once their game_date is in the past.
 */
export async function getLockedTeamSet() {
  const { season, week } = await getCurrentNflWeek()
  const { data: weekRows } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date')
    .eq('season', season)
    .eq('week', week)
  if (!weekRows?.length) return new Set()

  const teams = new Set()
  const dates = [...new Set(weekRows.map((r) => r.game_date).filter(Boolean))].sort()
  if (dates.length) {
    const minDate = dates[0]
    const maxDate = dates[dates.length - 1]
    // nfl_schedule.game_date is an ET CALENDAR date; `games.starts_at` is a
    // UTC instant. Any kickoff after 8 PM ET lands on the NEXT UTC day, so
    // bounding the search at `${maxDate}T23:59:59Z` silently dropped the
    // week's last game: Monday night carries game_date 2026-09-14 but starts
    // 2026-09-15T00:15Z.
    //
    // Consequence was invisible rather than loud -- KC and DEN never entered
    // the locked set for all of week 1. TD Pass hid a Mahomes pick through
    // his own game, and the single-stat contests treated Monday-night
    // players as still editable while they were playing.
    //
    // Padding the upper bound by a day can't bleed into the next week: the
    // following week's earliest kickoff is the next Thursday.
    const maxPlusOne = new Date(`${maxDate}T00:00:00Z`)
    maxPlusOne.setUTCDate(maxPlusOne.getUTCDate() + 1)
    const upperBound = `${maxPlusOne.toISOString().slice(0, 10)}T23:59:59Z`
    const { data: nflSport } = await supabase
      .from('sports')
      .select('id')
      .eq('key', 'americanfootball_nfl')
      .single()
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
        const homeAbbr = NFL_FULL_TO_ABBR_LOCK[g.home_team]
        const awayAbbr = NFL_FULL_TO_ABBR_LOCK[g.away_team]
        if (homeAbbr) teams.add(homeAbbr)
        if (awayAbbr) teams.add(awayAbbr)
      }
    }
  }

  // Fallback: any week-row whose game_date is strictly BEFORE today ET is
  // unambiguously past kickoff. Catches data gaps where games is missing rows.
  const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  for (const g of weekRows) {
    if (g.game_date && g.game_date < todayET) {
      if (g.home_team) teams.add(g.home_team)
      if (g.away_team) teams.add(g.away_team)
    }
  }

  return teams
}

/**
 * Returns the QB pool for a TD Pass league pick. Excludes:
 *  - QBs the user has already picked any other week
 *  - QBs whose team game has already started today (locked)
 */
export async function getAvailableQBs(leagueId, userId) {
  const { data: usedPicks } = await supabase
    .from('td_pass_picks')
    .select('qb_player_id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
  const usedSet = new Set((usedPicks || []).map((p) => p.qb_player_id))

  const lockedTeams = await getLockedTeamSet()

  const { season } = await getCurrentNflWeek()

  const { data: qbs } = await supabase
    .from('nfl_players')
    .select('id, full_name, team, headshot_url, injury_status')
    .eq('position', 'QB')
    .not('team', 'is', null)
    .order('full_name', { ascending: true })

  // Aggregate season passing TDs from nfl_player_stats.
  //
  // fetchAll with an explicit order: this table holds 5,541 rows for 2026 and
  // a plain select silently returns the first 1,000. Postgres has no stable
  // order without ORDER BY, so in practice that was every WEEK 1 row and
  // nothing else — "Season TD" was showing each quarterback's week-1 passing
  // touchdowns. Almost every starter threw exactly one in week 1, so the
  // entire board read 1 and looked plausible: Burrow showed 1 against an
  // actual 6, Lamar 1 against 4.
  const tdStats = await fetchAll(
    supabase
      .from('nfl_player_stats')
      .select('player_id, pass_td')
      .eq('season', season)
      .order('id')
  )

  const tdMap = {}
  for (const s of (tdStats || [])) {
    tdMap[s.player_id] = (tdMap[s.player_id] || 0) + (s.pass_td || 0)
  }

  // Pull current-week NFL games so we can attach matchup info to each QB
  const matchupByTeam = await getCurrentWeekMatchups()

  // Locked QBs are FLAGGED, not removed. Filtering them out made a
  // quarterback whose game had started look like he did not exist —
  // searching "lock" for Drew Lock returned "No QBs match your search"
  // while Seattle was playing. The client greys them instead.
  const pool = (qbs || [])
    // Same rule as the other single-stat pools: a QB who cannot take the
    // field is a guaranteed zero for the week, not a gamble worth listing.
    .filter((q) => !isUnavailable(q.injury_status))
    .map((q) => {
      const m = matchupByTeam[q.team] || null
      return {
        id: q.id,
        full_name: q.full_name,
        team: q.team,
        headshot_url: q.headshot_url,
        injury_status: q.injury_status,
        is_locked: lockedTeams.has(q.team),
        season_pass_tds: tdMap[q.id] || 0,
        used: usedSet.has(q.id),
        matchup: m, // { opponent, home_away, starts_at } | null
      }
    })

  // If no stats exist yet (preseason), use curated ranking; otherwise sort by TDs
  // In both cases, bye-week QBs (no matchup) sink to the bottom
  // Locked and already-used QBs deliberately KEEP their normal position in
  // the TD ordering — they are greyed in place, not banished to the bottom.
  // Seeing that the league's top passer is unavailable this week is useful
  // information; making him vanish down the list hides it.
  const sinkRank = (q) => (q.matchup ? 0 : 1)
  const hasStats = Object.values(tdMap).some((v) => v > 0)
  if (hasStats) {
    pool.sort((a, b) => {
      const aBye = sinkRank(a)
      const bBye = sinkRank(b)
      if (aBye !== bBye) return aBye - bBye
      return b.season_pass_tds - a.season_pass_tds || a.full_name.localeCompare(b.full_name)
    })
  } else {
    pool.sort((a, b) => {
      const aBye = sinkRank(a)
      const bBye = sinkRank(b)
      if (aBye !== bBye) return aBye - bBye
      const aRank = PRESEASON_QB_RANK[a.full_name] ?? 999
      const bRank = PRESEASON_QB_RANK[b.full_name] ?? 999
      if (aRank !== bRank) return aRank - bRank
      return a.full_name.localeCompare(b.full_name)
    })
  }
  return pool
}

/**
 * Build a map: team_abbr → { opponent, home_away, starts_at } for the
 * current NFL week. Pulls from the live `games` table (which is what the
 * picks UI uses elsewhere) so abbreviations match.
 */
export async function getCurrentWeekMatchups() {
  const { week, season } = await getCurrentNflWeek()
  // Pull directly from nfl_schedule — home_team / away_team are already
  // Sleeper abbreviations (BUF/BAL/etc.), matching nfl_players.team.
  // Previously joined with the odds-API `games` table for starts_at, but
  // that table lags nfl_schedule during preseason so every defender's
  // opponent came back null and the pickers looked broken. Fall back to
  // noon ET on game_date when we don't have a precise timestamp yet.
  const { data: rows } = await supabase
    .from('nfl_schedule')
    .select('home_team, away_team, game_date')
    .eq('season', season)
    .eq('week', week)

  // Enrich with the games table where a row exists: real kickoff, live
  // status and score. nfl_schedule stays the BASE (that's the preseason fix
  // above — it must keep working when games has nothing), so a missing game
  // row costs the status and the score, never the opponent.
  //
  // The T17:00:00Z fallback is a placeholder 1pm ET, not a real kickoff, so
  // the contests were showing "1:00 PM" for every Thursday and Sunday night
  // game as well as never saying Final.
  const gamesByPair = {}
  try {
    const dates = (rows || []).map((r) => r.game_date).filter(Boolean).sort()
    if (dates.length) {
      const shift = (d, n) => {
        const t = new Date(`${d}T00:00:00Z`)
        t.setUTCDate(t.getUTCDate() + n)
        return t.toISOString().slice(0, 10)
      }
      const { NFL_FULL_TO_ABBR } = await import('./fantasyService.js')
      const { data: nflSport } = await supabase
        .from('sports').select('id').eq('key', 'americanfootball_nfl').single()
      if (nflSport?.id) {
        // Window widened a day each side: game_date is an ET calendar date
        // while starts_at is UTC, so a night game lands on the next UTC day.
        const { data: games } = await supabase
          .from('games')
          .select('home_team, away_team, starts_at, status, home_score, away_score, live_home_score, live_away_score, period, clock')
          .eq('sport_id', nflSport.id)
          .gte('starts_at', `${shift(dates[0], -1)}T00:00:00Z`)
          .lte('starts_at', `${shift(dates[dates.length - 1], 1)}T23:59:59Z`)
        for (const g of games || []) {
          const home = NFL_FULL_TO_ABBR[g.home_team]
          const away = NFL_FULL_TO_ABBR[g.away_team]
          if (home && away) gamesByPair[`${away}|${home}`] = g
        }
      }
    }
  } catch {
    // Enrichment only. The opponent map below still works without it.
  }

  const byTeam = {}
  for (const r of rows || []) {
    const g = gamesByPair[`${r.away_team}|${r.home_team}`]
    const isLive = g?.status === 'live'
    // Live scores live in a shadow column until the game finalizes.
    const homeScore = isLive ? (g.live_home_score ?? g.home_score) : (g?.home_score ?? g?.live_home_score)
    const awayScore = isLive ? (g.live_away_score ?? g.away_score) : (g?.away_score ?? g?.live_away_score)
    const starts_at = g?.starts_at || (r.game_date ? `${r.game_date}T17:00:00Z` : null)
    const status = g?.status || null

    // Quarter and clock ride along with the score. The badge has described
    // itself as showing "Q3 · 17-20" since it was written, but these were
    // never carried on the payload, so it only ever had the score.
    const period = isLive ? (g?.period ?? null) : null
    const clock = isLive ? (g?.clock ?? null) : null

    if (r.home_team) {
      byTeam[r.home_team] = {
        opponent: r.away_team, home_away: 'home', starts_at, game_status: status,
        team_score: homeScore ?? null, opp_score: awayScore ?? null, period, clock,
      }
    }
    if (r.away_team) {
      byTeam[r.away_team] = {
        opponent: r.home_team, home_away: 'away', starts_at, game_status: status,
        team_score: awayScore ?? null, opp_score: homeScore ?? null, period, clock,
      }
    }
  }
  return byTeam
}

export async function getMyPicks(leagueId, userId) {
  const { data } = await supabase
    .from('td_pass_picks')
    .select('*')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .order('week', { ascending: true })
  return data || []
}

/**
 * Every pick from every member of the league. Used by the History view so
 * everyone can see what each member picked in past weeks (and the current
 * week, once locked).
 */
export async function getLeaguePicks(leagueId) {
  // Paged with an id tiebreaker, same reason as getStandings below: league
  // -wide across every week, so it grows with members x weeks, and `week`
  // alone is not a unique sort key to page on.
  const data = await fetchAll(
    supabase
      .from('td_pass_picks')
      .select('id, user_id, season, week, qb_player_id, qb_name, team, headshot_url, td_count, scored_at, users(id, username, display_name, avatar_url, avatar_emoji)')
      .eq('league_id', leagueId)
      .order('week', { ascending: true })
      .order('id', { ascending: true }),
  )
  return data || []
}

export async function submitPick(leagueId, userId, qbPlayerId) {
  if (!qbPlayerId) {
    const err = new Error('qb_player_id required')
    err.status = 400
    throw err
  }

  // Verify membership
  const { data: member } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .maybeSingle()
  if (!member) {
    const err = new Error('Not a member of this league')
    err.status = 403
    throw err
  }

  const { season, week } = await getCurrentNflWeek()

  // Resolve the QB
  const { data: qb } = await supabase
    .from('nfl_players')
    .select('id, full_name, team, headshot_url')
    .eq('id', qbPlayerId)
    .single()
  if (!qb) {
    const err = new Error('QB not found')
    err.status = 404
    throw err
  }

  // Lock check — can't pick a QB whose game has already started
  const lockedTeams = await getLockedTeamSet()
  if (lockedTeams.has(qb.team)) {
    // Name the player. "That QB's game has already started" leaves someone
    // who tapped a row wondering which one, especially now that locked QBs
    // stay listed rather than disappearing.
    const err = new Error(`${qb.full_name || 'That QB'} has already played this week`)
    err.status = 400
    throw err
  }

  // Already used this QB on a different week? Exclude the current week
  // so the user can re-confirm the same QB on an edit (we replace the
  // current week's pick row before inserting, so seeing the QB on the
  // current week would be a false positive).
  const { data: alreadyUsed } = await supabase
    .from('td_pass_picks')
    .select('id, week')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('qb_player_id', qbPlayerId)
    .neq('week', week)
    .maybeSingle()
  if (alreadyUsed) {
    const err = new Error(`You already picked ${qb.full_name} in week ${alreadyUsed.week}`)
    err.status = 400
    throw err
  }

  // If the user is re-confirming the same QB on an edit, leave the existing
  // row in place so its accumulated td_count isn't briefly reset to 0 by a
  // delete-then-insert. Otherwise, delete the prior row and insert fresh.
  const { data: existing } = await supabase
    .from('td_pass_picks')
    .select('id, qb_player_id, qb_name, team')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('week', week)
    .maybeSingle()

  if (existing && existing.qb_player_id === qbPlayerId) {
    return existing
  }

  // The lock check above only covers the QB being picked. Swapping is done by
  // tapping a different QB, which replaces the row outright — so without this
  // a manager could pick a QB on Thursday, watch him throw for nothing, and
  // tap someone else on Sunday, erasing the result. The existing pick's own
  // team has to be checked, and it is on the row rather than requiring a
  // lookup.
  //
  // Re-confirming the same QB returns above, so a locked pick can still be
  // saved over itself harmlessly.
  if (existing && existing.team && lockedTeams.has(existing.team)) {
    const err = new Error(`${existing.qb_name || 'Your current QB'} has already played this week — he can't be swapped out`)
    err.status = 400
    throw err
  }

  if (existing) {
    await supabase.from('td_pass_picks').delete().eq('id', existing.id)
  }

  const { data, error } = await supabase
    .from('td_pass_picks')
    .insert({
      league_id: leagueId,
      user_id: userId,
      season,
      week,
      qb_player_id: qbPlayerId,
      qb_name: qb.full_name,
      team: qb.team,
      headshot_url: qb.headshot_url,
    })
    .select()
    .single()
  if (error) throw error
  return data
}

/**
 * Standings = total accumulated passing TDs across all picks per user.
 */
export async function getStandings(leagueId, viewerUserId) {
  // Paged. This is the one contest query whose size grows without bound:
  // it spans every week and every member, so it is members x picks x weeks.
  // A 20-person league over a full season crosses the 1,000-row cap, and
  // because the sort is week DESCENDING the rows that fall off are the
  // EARLIEST ones — season totals would quietly lose early-season
  // production while the recent weeks still looked right.
  //
  // .order('id') is a tiebreaker, not decoration: `week` is not unique, and
  // Postgres gives no stable order within ties, so without it rows shift
  // between pages and get skipped or double-counted.
  const picks = await fetchAll(
    supabase
      .from('td_pass_picks')
      .select('user_id, week, qb_name, team, headshot_url, td_count')
      .eq('league_id', leagueId)
      .order('week', { ascending: true })
      .order('id', { ascending: true }),
  )

  const { week: currentWeek } = await getCurrentNflWeek()
  const lockedTeams = await getLockedTeamSet()

  const totals = {}
  const userPicks = {}
  for (const p of (picks || [])) {
    if (!totals[p.user_id]) totals[p.user_id] = { totalTds: 0, picks: 0 }
    totals[p.user_id].totalTds += p.td_count || 0
    totals[p.user_id].picks += 1
    if (!userPicks[p.user_id]) userPicks[p.user_id] = []
    const isPastWeek = p.week < currentWeek
    const isLive = isPastWeek || lockedTeams.has(p.team)
    const hideFromOpponent = !isLive && p.user_id !== viewerUserId
    userPicks[p.user_id].push({
      week: p.week,
      qb_name: hideFromOpponent ? null : p.qb_name,
      team: hideFromOpponent ? null : p.team,
      headshot_url: hideFromOpponent ? null : p.headshot_url,
      td_count: p.td_count || 0,
      hidden: hideFromOpponent,
    })
  }

  // Include every member, even those with zero picks yet
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', leagueId)

  const rows = (members || []).map((m) => ({
    user: m.users || { id: m.user_id },
    totalTds: totals[m.user_id]?.totalTds || 0,
    picks: totals[m.user_id]?.picks || 0,
    // Most recent week first. The picks query runs week-ascending (the
    // running totals above depend on nothing but the set), so this is a
    // presentation choice made once here rather than in the client — and it
    // matches the "QBs You've Used" panel, which already sorts newest-first.
    history: [...(userPicks[m.user_id] || [])].sort((a, b) => (b.week || 0) - (a.week || 0)),
  }))
    .sort((a, b) => b.totalTds - a.totalTds || b.picks - a.picks)
    .map((r, i) => ({ ...r, rank: i + 1 }))

  return { standings: rows }
}

/**
 * Score every pending td_pass pick. Reads pass_td from nfl_player_stats
 * for each (player, season, week) and writes td_count back to the pick.
 * Called from the NFL stats sync loop so scores update mid-game.
 */
export async function scoreAllTdPassPicks() {
  // Paged too: this table accumulates every pick from every league, every
  // week, so it outgrows the cap as well — and an unread pick is simply
  // never scored.
  const picks = await fetchAll(
    supabase
      .from('td_pass_picks')
      .select('id, qb_player_id, season, week, td_count')
      .order('id', { ascending: true }),
  )
  if (!picks?.length) return { scored: 0 }

  // Load every relevant stat row in one query
  const keys = picks.map((p) => `${p.qb_player_id}|${p.season}|${p.week}`)
  const playerIds = [...new Set(picks.map((p) => p.qb_player_id))]
  const seasons = [...new Set(picks.map((p) => p.season))]

  // fetchAll with an explicit order: one row per picked player per week
  // crosses Supabase's silent 1,000-row cap partway through a season, and a
  // dropped stat row is indistinguishable from a genuine zero — so the
  // scorer writes 0 over real production. That is exactly what hit the
  // Interceptions Contest on 2026-12-07; see intsService for the full note.
  const statRows = await fetchAll(
    supabase
      .from('nfl_player_stats')
      .select('player_id, season, week, pass_td')
      .in('player_id', playerIds)
      .in('season', seasons)
      .order('id', { ascending: true }),
  )
  const statMap = {}
  for (const s of statRows || []) {
    statMap[`${s.player_id}|${s.season}|${s.week}`] = Number(s.pass_td) || 0
  }

  let scored = 0
  for (const p of picks) {
    const live = statMap[`${p.qb_player_id}|${p.season}|${p.week}`] || 0
    if (live !== (p.td_count || 0)) {
      const { error } = await supabase
        .from('td_pass_picks')
        .update({ td_count: live, scored_at: new Date().toISOString() })
        .eq('id', p.id)
      if (!error) scored++
    }
  }
  if (scored > 0) logger.info({ scored }, 'TD Pass picks scored')
  return { scored }
}
