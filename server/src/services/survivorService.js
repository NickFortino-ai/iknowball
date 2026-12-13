import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { createNotification } from './notificationService.js'
import { checkRecordAfterSettle } from './recordService.js'
import { fetchAll } from '../utils/fetchAll.js'

export async function submitSurvivorPick(leagueId, userId, weekId, gameId, pickedTeam) {
  // Check league state
  const { data: league } = await supabase
    .from('leagues')
    .select('status, sport, starts_at')
    .eq('id', leagueId)
    .single()

  if (league?.status === 'completed') {
    const err = new Error('This league has been completed')
    err.status = 400
    throw err
  }
  // (Pre-start picks are allowed for games on/after league.starts_at — the
  // game.starts_at vs league.starts_at check below handles the dangerous case.)

  // Verify user is alive
  const { data: member } = await supabase
    .from('league_members')
    .select('is_alive, lives_remaining')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .single()

  if (!member) {
    const err = new Error('You are not a member of this league')
    err.status = 403
    throw err
  }

  if (!member.is_alive) {
    const err = new Error('You have been eliminated from this league')
    err.status = 400
    throw err
  }

  // Get game to determine team name
  const { data: game } = await supabase
    .from('games')
    .select('id, status, starts_at, home_team, away_team')
    .eq('id', gameId)
    .single()

  if (!game) {
    const err = new Error('Game not found')
    err.status = 404
    throw err
  }

  if (game.status !== 'upcoming') {
    const err = new Error('This game has already started')
    err.status = 400
    throw err
  }

  if (new Date(game.starts_at) <= new Date()) {
    const err = new Error('This game has already started')
    err.status = 400
    throw err
  }

  // Validity = the game falls within one of this league's generated
  // periods. We used to compare game.starts_at < league.starts_at, but
  // that's too strict now that Day 1's window is anchored to the ET
  // calendar date of starts_at (so the period legitimately starts BEFORE
  // league.starts_at when a commissioner picks a same-day evening kickoff).
  // The period lookup is the source of truth — if it lands in a period,
  // it'll be scored; if not, this pick wouldn't survive any cron.
  const { data: gameWeek } = await supabase
    .from('league_weeks')
    .select('id')
    .eq('league_id', leagueId)
    .lte('starts_at', game.starts_at)
    .gte('ends_at', game.starts_at)
    .maybeSingle()

  if (!gameWeek) {
    const err = new Error("That game falls outside this league's schedule — pick a game on or after the league start date.")
    err.status = 400
    throw err
  }

  const resolvedWeekId = gameWeek?.id || weekId

  // Refuse to overwrite a pick that has already left 'pending' state —
  // once a period's pick is locked (game started) or settled
  // (survived / eliminated / survived_wrong), the user can no longer
  // change it. Without this, a user tapping a game in the pick form
  // that BELONGS TO A PAST/SETTLED PERIOD would silently upsert over
  // their settled pick and lose the survived credit.
  const { data: existingPick } = await supabase
    .from('survivor_picks')
    .select('id, status')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('league_week_id', resolvedWeekId)
    .maybeSingle()

  if (existingPick && existingPick.status !== 'pending') {
    const err = new Error("You've already submitted your pick for this period and it can't be changed.")
    err.status = 400
    throw err
  }

  const teamName = pickedTeam === 'home' ? game.home_team : game.away_team

  // Check if team has been used before in this league. Include 'pending'
  // so pre-picked future days count too — otherwise a user could stack
  // the same team on multiple future days while all are still pending and
  // slip through. Exclude the current week's own row so editing your own
  // pending pick still works.
  const { data: usedPicks } = await supabase
    .from('survivor_picks')
    .select('team_name')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .in('status', ['pending', 'locked', 'survived', 'survived_wrong', 'pushed', 'eliminated'])
    .neq('league_week_id', resolvedWeekId)

  const usedTeams = (usedPicks || []).map((p) => p.team_name)
  if (usedTeams.includes(teamName)) {
    // Check if ALL available teams for this period are used (pool expansion)
    let poolExpanded = false
    const { data: weekBounds } = await supabase
      .from('league_weeks')
      .select('starts_at, ends_at')
      .eq('id', resolvedWeekId)
      .single()

    if (weekBounds) {
      let periodGamesQuery = supabase
        .from('games')
        .select('home_team, away_team')
        .gte('starts_at', weekBounds.starts_at)
        .lt('starts_at', weekBounds.ends_at)

      if (league.sport !== 'all') {
        const { data: sport } = await supabase
          .from('sports')
          .select('id')
          .eq('key', league.sport)
          .single()
        if (sport) periodGamesQuery = periodGamesQuery.eq('sport_id', sport.id)
      }

      const { data: periodGames } = await periodGamesQuery
      const availableTeams = new Set()
      for (const g of periodGames || []) {
        availableTeams.add(g.home_team)
        availableTeams.add(g.away_team)
      }
      poolExpanded = availableTeams.size > 0 && [...availableTeams].every((t) => usedTeams.includes(t))
    }

    if (!poolExpanded) {
      const err = new Error(`You have already used ${teamName} in this league`)
      err.status = 400
      throw err
    }
    logger.info({ leagueId, userId, teamName }, 'Pool expanded — allowing re-pick of used team')
  }

  // Upsert pick for the resolved week (based on game date, not client-supplied week)
  const { data, error } = await supabase
    .from('survivor_picks')
    .upsert(
      {
        league_id: leagueId,
        user_id: userId,
        league_week_id: resolvedWeekId,
        game_id: gameId,
        picked_team: pickedTeam,
        team_name: teamName,
        status: 'pending',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'league_id,user_id,league_week_id' }
    )
    .select()
    .single()

  if (error) {
    logger.error({ error }, 'Failed to submit survivor pick')
    throw error
  }

  return data
}

/**
 * Submit a touchdown survivor pick — pick a player to score a non-passing TD.
 */
export async function submitTouchdownPick(leagueId, userId, weekId, playerId) {
  const { data: league } = await supabase
    .from('leagues')
    .select('status, settings, starts_at')
    .eq('id', leagueId)
    .single()

  if (league?.status === 'completed') {
    const err = new Error('This league has been completed')
    err.status = 400
    throw err
  }

  // (Pre-start picks are allowed for games on/after league.starts_at — the
  // playerGame.starts_at vs league.starts_at check below handles the
  // dangerous case.)

  // Look up the player
  const { data: player } = await supabase
    .from('nfl_players')
    .select('id, full_name, team, position, headshot_url')
    .eq('id', playerId)
    .single()

  if (!player) {
    const err = new Error('Player not found')
    err.status = 404
    throw err
  }

  // Find the player's next game to determine the week and lock time.
  //
  // Scoped to NFL. This read every sport's upcoming games and then matched on
  // `home_team.includes(player.team)` — a SUBSTRING test against a two-letter
  // abbreviation. "UNLV Rebels".includes("LV") is true, so Ashton Jeanty (LV)
  // was filed against California @ UNLV, a college game that kicked a day
  // before the Raiders played. Nothing ever scored the pick: the NFL survivor
  // scorer resolves picks by NFL game, and this one pointed into NCAAF. It sat
  // 'locked' through the week while every other pick in the league settled.
  // "LA" matches "UCLA Bruins" the same way.
  const now = new Date()
  const { data: nflSport } = await supabase
    .from('sports').select('id').eq('key', 'americanfootball_nfl').single()
  if (!nflSport) {
    const err = new Error('NFL sport row missing')
    err.status = 500
    throw err
  }
  const { data: upcomingGames } = await supabase
    .from('games')
    .select('id, starts_at, home_team, away_team')
    .eq('sport_id', nflSport.id)
    .eq('status', 'upcoming')
    .gte('starts_at', now.toISOString())
    .order('starts_at', { ascending: true })

  // Exact abbreviation only. The substring arms are gone: they could never
  // make a correct match the abbreviation lookup would miss, and every match
  // unique to them was a false one.
  const playerGame = (upcomingGames || []).find((g) =>
    player.team === getTeamAbbrev(g.home_team) || player.team === getTeamAbbrev(g.away_team)
  )

  // Validity = the player's game falls within one of this league's
  // generated periods (mirrors the team-pick path). Replaces the old
  // `game.starts_at < league.starts_at` check, which was too strict once
  // periods became ET-calendar-anchored.
  const { data: weeks } = await supabase
    .from('league_weeks')
    .select('id, starts_at, ends_at')
    .eq('league_id', leagueId)
    .order('week_number', { ascending: true })

  let resolvedWeekId = weekId
  if (playerGame && weeks?.length) {
    const gameWeek = weeks.find((w) => playerGame.starts_at >= w.starts_at && playerGame.starts_at <= w.ends_at)
    if (gameWeek) {
      // The pick must land in the week the user was picking for. `upcomingGames`
      // only contains games that have not started, so a player whose game is
      // already underway matches his NEXT game instead — and this used to
      // quietly file the pick under that later week.
      //
      // Observed 2026-09-09: a manager picked Jaxon Smith-Njigba during his
      // own game. Rather than being refused, the pick was written to Week 2.
      // He then picked again for Week 1, and his row showed two players, which
      // read as "I got two picks in one week".
      //
      // week_id is required and validated by the route, so the caller always
      // states its intent. Honour it or refuse — never silently retarget.
      if (weekId && gameWeek.id !== weekId) {
        const err = new Error(`${player.full_name} has already played this week — pick a player whose game hasn't started yet`)
        err.status = 400
        throw err
      }
      resolvedWeekId = gameWeek.id
    } else {
      const err = new Error("That game falls outside this league's schedule — pick a player whose game is on or after the league start date.")
      err.status = 400
      throw err
    }
  }

  // Check if player has been used before
  const { data: usedPicks } = await supabase
    .from('survivor_picks')
    .select('player_id')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .in('status', ['locked', 'survived', 'survived_wrong', 'pushed', 'eliminated'])

  const usedPlayerIds = new Set((usedPicks || []).map((p) => p.player_id).filter(Boolean))
  if (usedPlayerIds.has(playerId)) {
    const err = new Error(`You have already used ${player.full_name} in this league`)
    err.status = 400
    throw err
  }

  const { data, error } = await supabase
    .from('survivor_picks')
    .upsert(
      {
        league_id: leagueId,
        user_id: userId,
        league_week_id: resolvedWeekId,
        game_id: playerGame?.id || null,
        picked_team: null,
        team_name: player.full_name,
        player_id: playerId,
        player_name: player.full_name,
        status: 'pending',
        updated_at: now.toISOString(),
      },
      { onConflict: 'league_id,user_id,league_week_id' }
    )
    .select()
    .single()

  if (error) {
    logger.error({ error }, 'Failed to submit touchdown survivor pick')
    throw error
  }

  return data
}

function getTeamAbbrev(fullName) {
  if (!fullName) return ''
  // Common NFL team abbreviations from full names
  const map = {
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
  return map[fullName] || ''
}

export async function deleteSurvivorPick(leagueId, userId, weekId) {
  const { data: pick } = await supabase
    .from('survivor_picks')
    .select('id, status')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .eq('league_week_id', weekId)
    .single()

  if (!pick) {
    const err = new Error('Pick not found')
    err.status = 404
    throw err
  }

  if (pick.status !== 'pending') {
    const err = new Error('Cannot undo a locked or settled pick')
    err.status = 400
    throw err
  }

  const { error } = await supabase
    .from('survivor_picks')
    .delete()
    .eq('id', pick.id)

  if (error) throw error
  logger.warn({ site: 'deleteSurvivorPick', leagueId, userId, weekId, pickId: pick.id, priorStatus: pick.status },
    'survivor_picks DELETE — user undo of pending pick')
}

async function getDisplayPeriodNumber(leagueId, rawWeekNumber) {
  const { data: weeks } = await supabase
    .from('league_weeks')
    .select('id, week_number')
    .eq('league_id', leagueId)
    .order('week_number', { ascending: true })

  if (!weeks?.length) return rawWeekNumber

  const { data: picks } = await supabase
    .from('survivor_picks')
    .select('league_week_id')
    .eq('league_id', leagueId)

  const weekIdsWithPicks = new Set((picks || []).map((p) => p.league_week_id))

  const now = new Date().toISOString()
  const { data: currentWeekRows } = await supabase
    .from('league_weeks')
    .select('id')
    .eq('league_id', leagueId)
    .lte('starts_at', now)
    .gte('ends_at', now)
    .limit(1)

  const currentWeekId = currentWeekRows?.[0]?.id

  const firstActiveIndex = weeks.findIndex(
    (w) => weekIdsWithPicks.has(w.id) || w.id === currentWeekId
  )

  const targetIndex = weeks.findIndex((w) => w.week_number === rawWeekNumber)

  if (firstActiveIndex >= 0 && targetIndex >= 0) {
    return targetIndex - firstActiveIndex + 1
  }
  return rawWeekNumber
}

export async function getSurvivorBoard(leagueId, requestingUserId) {
  const { data: members } = await supabase
    .from('league_members')
    .select('*, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', leagueId)
    .order('is_alive', { ascending: false })

  // fetchAll pages past the 1000-row cap. A long-running daily-period
  // survivor league (e.g. all-sports "I WILL SURVIVE" with 200+ periods
  // × several members) can cross 1000 total picks and a plain .select()
  // would silently drop the oldest picks — showing users as never
  // having picked in early weeks.
  const picks = await fetchAll(
    supabase
      .from('survivor_picks')
      // sports(key) rides along so the client can resolve the right crest for
      // a team pick. An all-sports survivor league mixes leagues inside one
      // history row, so league.sport ('all') can't answer it there.
      .select('*, league_weeks(week_number), games(starts_at, sports(key))')
      .eq('league_id', leagueId)
      .order('league_weeks(week_number)', { ascending: true })
  )

  const { data: weeks } = await supabase
    .from('league_weeks')
    .select('*')
    .eq('league_id', leagueId)
    .order('week_number', { ascending: true })

  // Find current week. Before the league starts, no week is "live" yet —
  // fall through to the first upcoming week so the pick form has Day 1
  // games to render (lets users pick a day early).
  const now = new Date().toISOString()
  const currentWeek = (weeks || []).find((w) => w.starts_at <= now && w.ends_at >= now)
    || (weeks || []).find((w) => w.starts_at > now)
  const currentWeekId = currentWeek?.id

  // Check if requesting user has made their pick for the current week
  const userCurrentPick = currentWeekId && (picks || []).find(
    (p) => p.user_id === requestingUserId && p.league_week_id === currentWeekId
  )
  const userHasPicked = !!userCurrentPick

  // Determine pick week: if user's current pick is locked/settled, advance to next week
  let pickWeek = currentWeek
  let pickWeekUserHasPicked = userHasPicked
  if (userCurrentPick && userCurrentPick.status !== 'pending') {
    const currentIdx = (weeks || []).findIndex((w) => w.id === currentWeekId)
    const nextWeek = currentIdx >= 0 ? weeks[currentIdx + 1] : null
    if (nextWeek) {
      pickWeek = nextWeek
      pickWeekUserHasPicked = (picks || []).some(
        (p) => p.user_id === requestingUserId && p.league_week_id === nextWeek.id
      )
    } else {
      pickWeek = null
      pickWeekUserHasPicked = false
    }
  }

  // Group picks by user, hiding other users' picks until their picked game has started
  const picksByUser = {}
  for (const pick of picks || []) {
    if (!picksByUser[pick.user_id]) picksByUser[pick.user_id] = []
    const isOtherUser = pick.user_id !== requestingUserId
    const gameStarted = pick.games?.starts_at && new Date(pick.games.starts_at) <= new Date()
    const isSettled = pick.status === 'won' || pick.status === 'lost'
    if (isOtherUser && !gameStarted && !isSettled) {
      // Masking team_name alone wasn't enough: touchdown-survivor picks also
      // carry player_id and player_name, so a hidden pick was fully readable
      // in the payload even though the UI rendered '???'. Strip both.
      picksByUser[pick.user_id].push({
        ...pick,
        team_name: 'Locked',
        game_id: null,
        player_id: null,
        player_name: null,
      })
    } else {
      picksByUser[pick.user_id].push(pick)
    }
  }

  // Headshots for touchdown-survivor picks, so the board can show a face
  // rather than a last name. Only for picks that are actually visible —
  // the masked ones above have no player_id left to look up.
  const pickPlayerIds = [...new Set(
    Object.values(picksByUser).flat().map((p) => p.player_id).filter(Boolean),
  )]
  if (pickPlayerIds.length) {
    const { data: headshotRows } = await supabase
      .from('nfl_players')
      .select('id, headshot_url')
      .in('id', pickPlayerIds)
    const headshotById = Object.fromEntries((headshotRows || []).map((r) => [r.id, r.headshot_url]))
    for (const list of Object.values(picksByUser)) {
      for (const pick of list) {
        if (pick.player_id) pick.headshot_url = headshotById[pick.player_id] || null
      }
    }
  }

  // Two separate period numbers so the header and the pick-form button
  // can disagree without confusing the user:
  //   displayPeriodNumber → bound to currentWeek (wall-clock period).
  //     Used for the "N Day" header tile. Should NOT bump to Day 2 just
  //     because a user's Day 1 pick settled.
  //   pickPeriodNumber → bound to pickWeek (advances past a user's own
  //     settled picks). Used for the "Make/Edit Day N Pick" button.
  const weekIdsWithPicks = new Set((picks || []).map((p) => p.league_week_id))
  const firstActiveIndex = (weeks || []).findIndex(
    (w) => weekIdsWithPicks.has(w.id) || w.id === currentWeekId
  )
  const currentWeekIndex = currentWeek
    ? (weeks || []).findIndex((w) => w.id === currentWeek.id)
    : -1
  const pickWeekIndex = pickWeek
    ? (weeks || []).findIndex((w) => w.id === pickWeek.id)
    : -1
  const displayPeriodNumber = firstActiveIndex >= 0 && currentWeekIndex >= 0
    ? currentWeekIndex - firstActiveIndex + 1
    : currentWeek?.week_number || null
  const pickPeriodNumber = firstActiveIndex >= 0 && pickWeekIndex >= 0
    ? pickWeekIndex - firstActiveIndex + 1
    : pickWeek?.week_number || null

  // Find user's current pick for the pick week (for highlighting in form)
  const userPickWeekPick = pickWeek && (picks || []).find(
    (p) => p.user_id === requestingUserId && p.league_week_id === pickWeek.id
  )

  // Check for survivor winner (bonus_points entry with type 'survivor_win')
  const { data: winnerBonus } = await supabase
    .from('bonus_points')
    .select('user_id, points')
    .eq('league_id', leagueId)
    .eq('type', 'survivor_win')
    .maybeSingle()

  let survivorWinner = null
  if (winnerBonus) {
    const { count: memberCount } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', leagueId)

    survivorWinner = {
      user_id: winnerBonus.user_id,
      points: winnerBonus.points,
      outlasted: (memberCount || 1) - 1,
    }
  }

  return {
    members: (members || []).map((m) => ({
      ...m,
      picks: picksByUser[m.user_id] || [],
    })),
    weeks: weeks || [],
    user_has_picked: !!pickWeekUserHasPicked,
    display_period_number: displayPeriodNumber,
    pick_period_number: pickPeriodNumber,
    pick_week: pickWeek,
    current_pick: userPickWeekPick ? { team_name: userPickWeekPick.team_name, game_id: userPickWeekPick.game_id } : null,
    survivor_winner: survivorWinner,
  }
}

/**
 * Regenerate league_weeks for a survivor league using the current
 * settings.pick_frequency, remapping any existing picks to the new
 * periods by matching each pick's game.starts_at to the new window.
 *
 * Existed to unblock leagues that were toggled weekly ↔ daily after
 * league_weeks was already generated — the setting flipped but the
 * periods didn't, leaving users with the wrong-length windows.
 *
 * Only safe when every existing pick's game falls inside exactly one
 * new period. That's naturally true for the daily case since daily
 * periods are strict subsets of weekly ones.
 */
export async function regenerateSurvivorPeriods(leagueId) {
  const { data: league, error: leagueErr } = await supabase
    .from('leagues')
    .select('id, format, starts_at, ends_at, sport, settings')
    .eq('id', leagueId)
    .single()
  if (leagueErr || !league) throw new Error('League not found')
  if (league.format !== 'survivor') throw new Error('Not a survivor league')

  // Import generateLeagueWeeks lazily to avoid a cycle
  const { generateLeagueWeeks } = await import('./leagueService.js')

  // fetchAll — a long-running survivor league can hold >1000 picks and
  // a plain .select() would leave the oldest picks unremapped when we
  // regenerate periods, silently orphaning them.
  const existingPicks = await fetchAll(
    supabase
      .from('survivor_picks')
      .select('id, game_id, league_week_id, games!inner(starts_at)')
      .eq('league_id', leagueId)
  )

  const { data: oldWeeks } = await supabase
    .from('league_weeks')
    .select('id, week_number')
    .eq('league_id', leagueId)
    .order('week_number', { ascending: true })

  const oldIds = new Set((oldWeeks || []).map((w) => w.id))

  // Shift every old row's week_number into the negative range so the
  // fresh insert from generateLeagueWeeks (1..N) doesn't collide with
  // the UNIQUE(league_id, week_number) constraint. Old week_numbers are
  // always ≥ 1 so -w.week_number gives us -1..-N, distinct + negative.
  for (const w of oldWeeks || []) {
    await supabase
      .from('league_weeks')
      .update({ week_number: -w.week_number })
      .eq('id', w.id)
  }

  await generateLeagueWeeks(league)

  const { data: allWeeks } = await supabase
    .from('league_weeks')
    .select('*')
    .eq('league_id', leagueId)
    .order('week_number', { ascending: true })
  const newPeriods = (allWeeks || []).filter((w) => !oldIds.has(w.id) && w.week_number > 0)
  if (!newPeriods.length) throw new Error('Failed to generate new periods')

  // Remap each existing pick by matching game.starts_at to a new period
  for (const pick of existingPicks || []) {
    const gameStart = pick.games?.starts_at
    if (!gameStart) continue
    const match = newPeriods.find((p) => gameStart >= p.starts_at && gameStart <= p.ends_at)
    if (!match) {
      logger.warn({ pickId: pick.id, gameStart, leagueId }, 'No matching new period for pick — leaving on old period')
      continue
    }
    if (match.id === pick.league_week_id) continue
    await supabase
      .from('survivor_picks')
      .update({ league_week_id: match.id })
      .eq('id', pick.id)
  }

  // Delete the old periods (cascade would drop any pick still on them,
  // which by this point is only the "no match" cases we warned about).
  if (oldIds.size) {
    // Snapshot which picks are about to cascade-delete so we can attribute
    // any post-mortem to this call site. If picks show up here, they were
    // orphaned (game.starts_at didn't match any new period).
    const { data: cascadePicks } = await supabase
      .from('survivor_picks')
      .select('id, user_id, status, team_name')
      .in('league_week_id', Array.from(oldIds))
    if (cascadePicks?.length) {
      logger.warn({ site: 'regenerateSurvivorPeriods', leagueId, cascadeCount: cascadePicks.length, cascadePicks },
        'survivor_picks CASCADE DELETE — orphaned picks via league_weeks removal')
    }
    await supabase
      .from('league_weeks')
      .delete()
      .in('id', Array.from(oldIds))
  }

  // No renumber needed — generateLeagueWeeks already inserted with 1..N.

  logger.info({
    leagueId,
    pickFrequency: league.settings?.pick_frequency,
    oldPeriodCount: oldIds.size,
    newPeriodCount: newPeriods.length,
    picksRemapped: (existingPicks || []).length,
  }, 'Regenerated survivor periods')

  return {
    old_period_count: oldIds.size,
    new_period_count: newPeriods.length,
    picks_remapped: (existingPicks || []).length,
  }
}

export async function getUsedTeams(leagueId, userId) {
  const { data, error } = await supabase
    .from('survivor_picks')
    .select('team_name, status')
    .eq('league_id', leagueId)
    .eq('user_id', userId)
    .in('status', ['locked', 'survived', 'survived_wrong', 'pushed', 'eliminated'])

  if (error) throw error
  return (data || []).map((p) => p.team_name)
}

/**
 * Score touchdown survivor picks for a completed NFL game.
 * Checks ESPN box score for non-passing TDs by each picked player.
 */
export async function scoreTouchdownSurvivorPicks(gameId) {
  // Find unsettled touchdown survivor picks for this game. Accept both
  // 'locked' and 'pending' — see scoreSurvivorPicks for rationale.
  const { data: rawPicks, error } = await supabase
    .from('survivor_picks')
    .select('*, leagues(name, settings, starts_at), league_weeks(week_number, starts_at)')
    .eq('game_id', gameId)
    .in('status', ['locked', 'pending'])
    .not('player_id', 'is', null)

  if (error || !rawPicks?.length) return

  // Defense in depth: skip picks whose period hasn't started yet. We check
  // league_weeks.starts_at instead of leagues.starts_at because the
  // ET-anchored period boundary can fall earlier than the league's nominal
  // start date — without this, a legit Day 1 pick can't settle.
  const nowMs = Date.now()
  const picks = rawPicks.filter((p) => {
    const periodStart = p.league_weeks?.starts_at
    if (periodStart) return new Date(periodStart).getTime() <= nowMs
    const leagueStart = p.leagues?.starts_at
    return !leagueStart || new Date(leagueStart).getTime() <= nowMs
  })
  if (!picks.length) return

  // Touchdowns come from nfl_player_stats, not from scraping ESPN's scoring
  // plays. The old path built a set of ESPN athlete ids from
  // summary.scoringPlays[].athleteId / .scoringAthletes — and ESPN populates
  // NEITHER field. Both are absent on every play; only the text carries the
  // scorer ("Jonathan Taylor 1 Yd Rush"). So the id set was ALWAYS empty and
  // every touchdown survivor pick was marked failed regardless of what the
  // player actually did. Jahmyr Gibbs (2 rushing TDs) and Jonathan Taylor
  // (2 rushing TDs) each lost a life on the first real Sunday.
  //
  // A second, independent failure sat underneath it: nfl_players.espn_id is
  // null for plenty of players — Gibbs included — and the old code treated a
  // missing id as "did not score" rather than "cannot tell".
  //
  // We already sync rushing, receiving and return touchdowns per player per
  // week from Sleeper, and every other scoring path in the app trusts them.
  const { data: gameRow2 } = await supabase
    .from('games')
    .select('starts_at, season, week, sports(key)')
    .eq('id', gameId)
    .single()
  if (gameRow2?.sports?.key !== 'americanfootball_nfl') return

  const { getCurrentNflWeek } = await import('./tdPassService.js')
  const nflState = await getCurrentNflWeek()
  const season = gameRow2.season || nflState.season
  const week = gameRow2.week || nflState.week

  const playerIds = [...new Set(picks.map((p) => p.player_id).filter(Boolean))]
  if (!playerIds.length) return

  const { data: statRows } = await supabase
    .from('nfl_player_stats')
    .select('player_id, rush_td, rec_td, return_td')
    .eq('season', season)
    .eq('week', week)
    .in('player_id', playerIds)

  const tdsByPlayer = {}
  for (const st of statRows || []) {
    tdsByPlayer[st.player_id] = (st.rush_td || 0) + (st.rec_td || 0) + (st.return_td || 0)
  }

  // Score each pick
  for (const pick of picks) {
    const { data: memberCheck } = await supabase
      .from('league_members')
      .select('is_alive')
      .eq('league_id', pick.league_id)
      .eq('user_id', pick.user_id)
      .single()

    if (memberCheck && !memberCheck.is_alive) continue

    // No stat row yet means the sync has not caught up, NOT that he failed.
    // Skip and let a later pass settle it — the old code's "missing id means
    // eliminated" is exactly how this went wrong.
    if (tdsByPlayer[pick.player_id] === undefined) continue
    const survived = tdsByPlayer[pick.player_id] > 0

    const isDaily = pick.leagues?.settings?.pick_frequency === 'daily'
    const periodLabel = isDaily ? 'Day' : 'Week'
    const rawWeekNum = pick.league_weeks?.week_number || '?'
    const periodNum = rawWeekNum !== '?' ? await getDisplayPeriodNumber(pick.league_id, rawWeekNum) : '?'
    const leagueName = pick.leagues?.name || 'Touchdown Survivor'

    await supabase
      .from('survivor_picks')
      .update({ status: survived ? 'survived' : 'eliminated', updated_at: new Date().toISOString() })
      .eq('id', pick.id)

    if (survived) {
      await createNotification(pick.user_id, 'survivor_result',
        `${pick.player_name} scored a TD! You survived ${periodLabel} ${periodNum} in ${leagueName}!`,
        { leagueId: pick.league_id, outcome: 'survived' })
    } else {
      const { data: member } = await supabase
        .from('league_members')
        .select('lives_remaining')
        .eq('league_id', pick.league_id)
        .eq('user_id', pick.user_id)
        .single()

      const newLives = Math.max(0, (member?.lives_remaining || 1) - 1)
      await supabase
        .from('league_members')
        // No updated_at on league_members — including it made PostgREST
        // reject the whole update, silently, because the error was never
        // captured. The life was never actually taken here.
        .update({ lives_remaining: newLives, is_alive: newLives > 0, eliminated_week: newLives === 0 ? rawWeekNum : null })
        .eq('league_id', pick.league_id)
        .eq('user_id', pick.user_id)

      if (newLives > 0) {
        // "lost a life" is in the copy deliberately: the CURRENT client picks
        // its icon by scanning this message, and without that phrase a losing
        // pick fell through to the survived branch and rendered a green tick.
        // Newer clients read metadata.outcome and ignore the prose.
        await createNotification(pick.user_id, 'survivor_result',
          `${pick.player_name} didn't score a TD in ${periodLabel} ${periodNum} of ${leagueName} — lost a life (${newLives} remaining)`,
          { leagueId: pick.league_id, outcome: 'lost_life' })
      } else {
        await createNotification(pick.user_id, 'survivor_result',
          `${pick.player_name} didn't score a TD — you've been eliminated from ${leagueName}`,
          { leagueId: pick.league_id, streakEnded: true, outcome: 'eliminated' })
      }
    }
  }

  // Check for winner
  const leagueIds = [...new Set(picks.map((p) => p.league_id))]
  for (const leagueId of leagueIds) {
    await checkSurvivorWinner(leagueId)
  }

  logger.info({ gameId, picks: picks.length, scorers: Object.values(tdsByPlayer).filter((n) => n > 0).length }, 'Touchdown survivor picks scored')
}

/**
 * Could an elimination in this period still be undone?
 *
 * Only under all_eliminated_survive, and only while NOBODY still alive has
 * banked a surviving pick for the period. One survivor is enough to make
 * every other elimination final, because the all-lose condition can no
 * longer be met.
 *
 * A player who is alive with no pick at all counts as still-losable — the
 * missed-pick job will take them out, which is exactly the path that leads
 * to a mass elimination.
 *
 * Conservative on error: returns false, so the message stays as it was
 * rather than hedging an elimination that is actually settled.
 */
async function isEliminationReversible(leagueId, weekId) {
  if (!weekId) return false
  try {
    const { data: league } = await supabase
      .from('leagues')
      .select('settings')
      .eq('id', leagueId)
      .single()
    if (!league?.settings?.all_eliminated_survive) return false

    const { data: alive } = await supabase
      .from('league_members')
      .select('user_id')
      .eq('league_id', leagueId)
      .eq('is_alive', true)
    if (!alive?.length) return false

    const { data: safePicks } = await supabase
      .from('survivor_picks')
      .select('user_id')
      .eq('league_id', leagueId)
      .eq('league_week_id', weekId)
      .in('status', ['survived', 'survived_wrong', 'pushed'])
      .in('user_id', alive.map((m) => m.user_id))

    return !safePicks?.length
  } catch (err) {
    logger.warn({ err: err.message, leagueId, weekId }, 'Reversibility check failed — sending the plain elimination notice')
    return false
  }
}

export async function scoreSurvivorPicks(gameId, winner) {
  // Find all unsettled survivor picks for this game. We accept both 'locked'
  // (the happy path — lockPicks ran before the game finalized) and 'pending'
  // (lockPicks missed it, e.g. because scoreGames flipped upcoming→final on
  // a stale ESPN snapshot before lockPicks could see 'upcoming'). Without
  // the 'pending' fallback the pick stays unsettled forever and the user
  // never gets eliminated, blocking the league from declaring a winner.
  // TEAM picks only. Touchdown survivor picks live in the same table with
  // player_id set and picked_team null, and scoreGames calls this function
  // BEFORE scoreTouchdownSurvivorPicks on the same game. Without this filter
  // a touchdown pick was read as a team pick, failed the winner comparison
  // against a null team, and was eliminated — taking a life with it. The
  // touchdown scorer then found nothing left in 'locked'/'pending' to score.
  // That is how five managers whose players scored were charged a life.
  const { data: rawPicks, error } = await supabase
    .from('survivor_picks')
    .select('*, leagues(name, settings, starts_at), league_weeks(week_number, starts_at)')
    .eq('game_id', gameId)
    .in('status', ['locked', 'pending'])
    .is('player_id', null)

  if (error) {
    logger.error({ error, gameId }, 'Failed to fetch survivor picks for scoring')
    return
  }

  if (!rawPicks?.length) return

  // Defense in depth: skip picks whose period hasn't started yet. We check
  // league_weeks.starts_at instead of leagues.starts_at because the
  // ET-anchored period boundary can fall earlier than the league's nominal
  // start date — without this, a legitimate Day 1 pick whose game has
  // finished stays stuck at 'locked' forever.
  const nowMs = Date.now()
  const picks = rawPicks.filter((p) => {
    const periodStart = p.league_weeks?.starts_at
    if (periodStart) return new Date(periodStart).getTime() <= nowMs
    const leagueStart = p.leagues?.starts_at
    return !leagueStart || new Date(leagueStart).getTime() <= nowMs
  })
  if (!picks.length) return

  // The game's CURRENT sides, to resolve each pick by team NAME.
  //
  // survivor_picks.picked_team stores a POSITION ('home' / 'away'), not a
  // team. That is only meaningful relative to the games row as it stood
  // when the pick was made — and on a NEUTRAL-SITE game the odds feed can
  // later swap which side it calls home. When it does, every stored pick
  // silently starts pointing at the opposing team, and this scorer settles
  // all of them backwards with nothing logged.
  //
  // That happened on Army vs Navy at MetLife on 2026-12-12 (a neutral site,
  // 127th meeting). Three picks were stored against Army-as-home; the row
  // later flipped to Army-as-away. Army won, and the pool eliminated the
  // one user who picked Army while advancing the two who picked Navy.
  //
  // team_name is the durable record of what the user actually chose, so it
  // wins whenever it still matches one of the two sides. picked_team stays
  // as the fallback for rows with no team_name.
  const { data: gameRow } = await supabase
    .from('games')
    .select('home_team, away_team')
    .eq('id', gameId)
    .single()

  const sideOf = (pick) => {
    const name = pick.team_name
    if (name && gameRow) {
      if (name === gameRow.home_team) return 'home'
      if (name === gameRow.away_team) return 'away'
      // A name matching neither side means the row was rewritten more
      // deeply than a swap. Fall through rather than guess.
      logger.warn(
        { gameId, pickId: pick.id, teamName: name, home: gameRow.home_team, away: gameRow.away_team },
        'Survivor pick team_name matches neither side of its game — falling back to stored position',
      )
    }
    return pick.picked_team
  }

  // Collect deferred notifications — we send them AFTER checkSurvivorWinner
  // so that if all users are eliminated and revived, we don't send false
  // elimination notifications.
  const deferredNotifications = []
  const deferredPickDeletions = []

  for (const pick of picks) {
    // Skip picks for members already eliminated (e.g. by missed pick or earlier game)
    const { data: memberCheck } = await supabase
      .from('league_members')
      .select('is_alive')
      .eq('league_id', pick.league_id)
      .eq('user_id', pick.user_id)
      .single()

    if (memberCheck && !memberCheck.is_alive) continue

    const isDaily = pick.leagues?.settings?.pick_frequency === 'daily'
    const periodLabel = isDaily ? 'Day' : 'Week'
    const rawWeekNum = pick.league_weeks?.week_number || '?'
    const periodNum = rawWeekNum !== '?' ? await getDisplayPeriodNumber(pick.league_id, rawWeekNum) : '?'
    const leagueName = pick.leagues?.name || 'Survivor'

    if (winner === null) {
      // No winner — a draw, or a result we could not resolve. The user
      // advances, but this was not a win, so it gets its own status and the
      // board shows a yellow ring rather than a green one. 'pushed' counts
      // as survived everywhere it matters, including burning the team.
      await supabase
        .from('survivor_picks')
        .update({ status: 'pushed', updated_at: new Date().toISOString() })
        .eq('id', pick.id)

      deferredNotifications.push({ userId: pick.user_id, leagueId: pick.league_id,
        message: `You survived ${periodLabel} ${periodNum} in ${leagueName}!`, onlyIfAlive: false })
      continue
    }

    const pickedSide = sideOf(pick)
    if (pickedSide !== pick.picked_team) {
      logger.warn(
        { gameId, pickId: pick.id, userId: pick.user_id, stored: pick.picked_team, resolved: pickedSide, teamName: pick.team_name },
        'Game sides swapped since this pick was made — scoring by team name, not stored position',
      )
    }
    const survived = pickedSide === winner

    await supabase
      .from('survivor_picks')
      .update({
        status: survived ? 'survived' : 'eliminated',
        updated_at: new Date().toISOString(),
      })
      .eq('id', pick.id)

    if (survived) {
      deferredNotifications.push({ userId: pick.user_id, leagueId: pick.league_id,
        message: `You survived ${periodLabel} ${periodNum} in ${leagueName}!`, onlyIfAlive: false })
    }

    if (!survived) {
      // Decrement lives
      const { data: member } = await supabase
        .from('league_members')
        .select('lives_remaining')
        .eq('league_id', pick.league_id)
        .eq('user_id', pick.user_id)
        .single()

      const newLives = (member?.lives_remaining || 1) - 1

      if (newLives <= 0) {
        // Get week number for eliminated_week
        const { data: week } = await supabase
          .from('league_weeks')
          .select('week_number')
          .eq('id', pick.league_week_id)
          .single()

        await supabase
          .from('league_members')
          .update({
            is_alive: false,
            lives_remaining: 0,
            eliminated_week: week?.week_number || null,
          })
          .eq('league_id', pick.league_id)
          .eq('user_id', pick.user_id)

        // Defer elimination notification — only send if user is still eliminated
        // after checkSurvivorWinner (which may revive everyone).
        //
        // weekId and teamName ride along so the send loop can tell a FINAL
        // elimination from one that is still reversible — see the note there.
        deferredNotifications.push({ userId: pick.user_id, leagueId: pick.league_id,
          message: `You were eliminated in ${periodLabel} ${periodNum} of ${leagueName}`,
          weekId: pick.league_week_id,
          teamName: pick.team_name,
          periodLabel,
          periodNum,
          leagueName,
          onlyIfEliminated: true })

        // Defer pending pick deletion — only delete if user stays eliminated
        // (if all users are eliminated and revived, their future picks should remain)
        deferredPickDeletions.push({ userId: pick.user_id, leagueId: pick.league_id })
      } else {
        await supabase
          .from('league_members')
          .update({ lives_remaining: newLives })
          .eq('league_id', pick.league_id)
          .eq('user_id', pick.user_id)

        deferredNotifications.push({ userId: pick.user_id, leagueId: pick.league_id,
          message: `You lost a life in ${periodLabel} ${periodNum} of ${leagueName} (${newLives} remaining)`,
          onlyIfAlive: false })
      }
    }
  }

  // Check for winner after processing all picks — this may revive all-eliminated users
  const leagueIds = [...new Set(picks.map((p) => p.league_id))]
  for (const leagueId of leagueIds) {
    await checkSurvivorWinner(leagueId)
  }

  // Delete pending future picks only for users who are still eliminated
  for (const d of deferredPickDeletions) {
    const { data: check } = await supabase
      .from('league_members')
      .select('is_alive')
      .eq('league_id', d.leagueId)
      .eq('user_id', d.userId)
      .single()
    if (!check?.is_alive) {
      const { count } = await supabase
        .from('survivor_picks')
        .delete({ count: 'exact' })
        .eq('league_id', d.leagueId)
        .eq('user_id', d.userId)
        .eq('status', 'pending')
      if ((count ?? 0) > 0) {
        logger.warn({ site: 'scoreSurvivorPicks.deferredPickDeletions', leagueId: d.leagueId, userId: d.userId, deleted: count },
          'survivor_picks DELETE — pending picks cleaned after elimination')
      }
    }
  }

  // Now send deferred notifications, checking current alive status for elimination ones
  for (const n of deferredNotifications) {
    if (n.onlyIfEliminated) {
      // Re-check if user is actually still eliminated (may have been revived)
      const { data: check } = await supabase
        .from('league_members')
        .select('is_alive')
        .eq('league_id', n.leagueId)
        .eq('user_id', n.userId)
        .single()
      if (check?.is_alive) {
        // User was revived — send survival notification instead
        await createNotification(n.userId, 'survivor_result',
          'Everyone was eliminated — you all survive! Pick again next round.',
          { leagueId: n.leagueId })
        continue
      }

      // Still eliminated — but is that FINAL?
      //
      // Under all_eliminated_survive, an elimination is undone if every
      // remaining player also goes out this period. The revival check above
      // only sees picks that settled in THIS run, and games finish at
      // different times: userpick was told he was eliminated in Immortality
      // while the last player standing had an unsettled pick, so the result
      // could still have been reversed. If it had been, he would have got a
      // flat contradiction a few hours later.
      //
      // So when nobody left alive has yet locked in a surviving pick for the
      // period, say so rather than asserting something we do not know. The
      // notice is still sent immediately — no new trigger, nothing that can
      // leave a user un-notified — it just stops being wrong.
      const soft = await isEliminationReversible(n.leagueId, n.weekId)
      if (soft) {
        await createNotification(n.userId, 'survivor_result',
          `${n.teamName} lost — you're eliminated in ${n.periodLabel} ${n.periodNum} of ${n.leagueName}, unless everyone still alive loses too.`,
          { leagueId: n.leagueId })
        continue
      }
    }
    await createNotification(n.userId, 'survivor_result', n.message, { leagueId: n.leagueId })
  }

  logger.info({ gameId, picksScored: picks.length }, 'Survivor picks scored')
}

/**
 * Backfill: rescue any survivor picks stuck at 'locked' whose game has already
 * finalized. scoreGames calls scoreSurvivorPicks inline when it finalizes a
 * game, but if that call no-ops (e.g. starts_at guard, transient error), the
 * pick stays locked forever. This catches those leftovers so an outage or a
 * scoring-filter bug can't leave users hanging in 'locked' limbo.
 */
export async function backfillStuckSurvivorPicks() {
  const { data: stuck, error } = await supabase
    .from('survivor_picks')
    .select('game_id, games!inner(status, winner)')
    .in('status', ['locked', 'pending'])
    .eq('games.status', 'final')
    .limit(200)

  if (error) {
    logger.error({ error }, 'backfillStuckSurvivorPicks: query failed')
    return
  }
  if (!stuck?.length) return

  const byGame = new Map()
  for (const p of stuck) {
    if (!byGame.has(p.game_id)) byGame.set(p.game_id, p.games?.winner ?? null)
  }
  for (const [gameId, winner] of byGame) {
    try {
      await scoreSurvivorPicks(gameId, winner)
      // Touchdown picks too. This only ever called the team scorer, which
      // used to "work" by accident — it had no player_id filter, so it
      // swallowed touchdown picks and eliminated them. Now that it correctly
      // skips them, a touchdown pick whose game finalized without the
      // touchdown scorer running would stay 'locked' forever with no job able
      // to settle it. Saquon Barkley's pick sat stuck exactly that way.
      await scoreTouchdownSurvivorPicks(gameId)
    } catch (err) {
      logger.error({ err, gameId }, 'backfillStuckSurvivorPicks: rescore threw')
    }
  }
  logger.info({ rescuedGames: byGame.size, picksProcessed: stuck.length }, 'Backfilled stuck survivor picks')
}

export async function autoEliminateMissedPicks() {
  // Quiet-hours behavior is handled centrally in notificationService's
  // QUIET_HOURS_TYPES gate — survivor_result / survivor_win push emissions
  // during 10 PM – 8 AM PT skip fanout but still write the DB row. This
  // fn is safe to run continuously; state updates and in-app
  // notifications land immediately, phone pushes wait until morning.

  // Find active survivor leagues
  const { data: leagues } = await supabase
    .from('leagues')
    .select('id, sport, name, settings, starts_at')
    .eq('format', 'survivor')
    .neq('status', 'completed')

  if (!leagues?.length) return

  const now = new Date().toISOString()
  const nowMs = Date.now()

  for (const league of leagues) {
    // Don't process leagues that haven't actually started yet. Without this
    // guard, league_weeks rows with starts_at <= now (e.g. a "Week 1" the
    // schedule generator placed before league.starts_at) would mark every
    // member as missed-pick-eliminated for a Day that hasn't existed.
    if (league.starts_at && new Date(league.starts_at).getTime() > nowMs) {
      continue
    }

    // Per-league safety net: re-check for a sole survivor every pass,
    // independent of week processing. checkSurvivorWinner is otherwise
    // only called at the end of each successfully-processed week below
    // — meaning if a deciding game's `scoreSurvivorPicks` errored, or a
    // postponed game in the period keeps `allFinal=false`, the league
    // can stay 'active' forever after a clear winner has emerged. This
    // safety net is cheap (a few SELECTs per league per 15 min) and
    // ensures every survivor league self-heals.
    await checkSurvivorWinner(league.id)

    const isDaily = league.settings?.pick_frequency === 'daily'
    const periodLabel = isDaily ? 'Day' : 'Week'

    // Get weeks that have started and haven't been processed yet
    // (includes in-progress weeks so we can settle as soon as all games are final)
    const { data: weeks } = await supabase
      .from('league_weeks')
      .select('*')
      .eq('league_id', league.id)
      .lte('starts_at', now)
      .eq('missed_picks_processed', false)
      .order('week_number', { ascending: true })

    if (!weeks?.length) continue

    for (const week of weeks) {
      // Don't retroactively eliminate users for periods that ended more than
      // 24 hours ago — this guards against backfills, cron downtime, and any
      // case where a period was added or activated after it had already ended.
      const weekEndedMs = new Date(week.ends_at).getTime()
      const ageHours = (Date.now() - weekEndedMs) / (1000 * 60 * 60)
      if (ageHours > 24) {
        // Push any still-locked picks (postponed games etc.) so users
        // aren't stuck with an unresolved pick blocking their next period.
        // Sportsbook convention: postponed = push. Team stays burned.
        await supabase
          .from('survivor_picks')
          .update({ status: 'pushed', updated_at: new Date().toISOString() })
          .eq('league_id', league.id)
          .eq('league_week_id', week.id)
          .eq('status', 'locked')
        await supabase
          .from('league_weeks')
          .update({ missed_picks_processed: true })
          .eq('id', week.id)
        logger.info({ leagueId: league.id, weekId: week.id, ageHours }, 'Skipping retroactive missed-pick processing for old period; locked picks pushed')
        continue
      }

      const displayPeriodNum = await getDisplayPeriodNumber(league.id, week.week_number)

      // Count games in this period, filtered by sport if not 'all'
      let gamesQuery = supabase
        .from('games')
        .select('id, status, home_team, away_team')
        .gte('starts_at', week.starts_at)
        .lt('starts_at', week.ends_at)

      if (league.sport !== 'all') {
        const { data: sport } = await supabase
          .from('sports')
          .select('id')
          .eq('key', league.sport)
          .single()

        if (sport) {
          gamesQuery = gamesQuery.eq('sport_id', sport.id)
        }
      }

      const { data: games } = await gamesQuery

      // No games in this period — nothing to pick, skip
      if (!games?.length) {
        await supabase
          .from('league_weeks')
          .update({ missed_picks_processed: true })
          .eq('id', week.id)
        continue
      }

      // Fire missed-pick elimination as soon as ALL games in the period
      // have started (user can no longer pick their way out). Previously
      // waited for 'final', which pushed daily-survivor eliminations to
      // 3 AM PT the next day for late West Coast games. Missed-pick
      // elimination doesn't depend on game outcome (the user made no
      // pick), so firing at the last-kickoff moment is safe and lands
      // hours earlier:
      //   Daily MLB: ~10 PM PT (last WC game start) instead of ~3 AM PT
      //   Weekly NFL: ~5:15 PM PT Mon (MNF kickoff) instead of ~3 AM Tue
      // Note: scoreSurvivorPicks continues to settle each pick's
      // survived/eliminated state as its own game finishes, so picked
      // users still get real-time results.
      //
      // CRITICAL: games use status 'upcoming' before start, not 'scheduled'
      // (that literal never appears in the schema). Earlier version of this
      // check used `!== 'scheduled'` which is vacuously true for every
      // status, so the cron fired at the *start* of each new period and
      // wrongly eliminated everyone who hadn't yet picked for the day.
      const STARTED_STATUSES = new Set(['live', 'final', 'postponed'])
      const allStarted = games.every((g) => STARTED_STATUSES.has(g.status))
      if (!allStarted) continue

      // Get alive members. We pull joined_at so we can skip any member who
      // joined AFTER this period ENDED — they couldn't have picked and
      // shouldn't be retroactively eliminated. Members who joined mid-period
      // (allowed for the first period by the join gate in leagueService) had
      // opportunity to pick and ARE eligible for missed-pick elimination.
      const { data: aliveMembers } = await supabase
        .from('league_members')
        .select('user_id, lives_remaining, joined_at')
        .eq('league_id', league.id)
        .eq('is_alive', true)

      if (!aliveMembers?.length) {
        await supabase
          .from('league_weeks')
          .update({ missed_picks_processed: true })
          .eq('id', week.id)
        continue
      }

      // Get existing picks for this week
      const { data: existingPicks } = await supabase
        .from('survivor_picks')
        .select('user_id')
        .eq('league_id', league.id)
        .eq('league_week_id', week.id)

      const pickedUserIds = new Set((existingPicks || []).map((p) => p.user_id))

      // Find alive members with no pick for this week. Skip anyone who
      // joined the league after this period's END — they couldn't have
      // picked. Mid-period joiners (allowed for the first period) had
      // opportunity to pick and ARE eligible for elimination if they
      // didn't. Their first-period joining doesn't grant Day-1 immunity.
      const weekEndMs = new Date(week.ends_at).getTime()
      const missedMembers = aliveMembers.filter((m) =>
        !pickedUserIds.has(m.user_id) &&
        new Date(m.joined_at).getTime() < weekEndMs
      )

      // Collect all team names that were actually pickable in this period.
      // Skip postponed games — their teams weren't a real option for anyone,
      // so a user whose only remaining unused team was on a postponed game
      // shouldn't be eliminated for "missing" a pick that wasn't possible.
      const periodTeamNames = new Set()
      for (const g of games) {
        if (g.status === 'postponed') continue
        periodTeamNames.add(g.home_team)
        periodTeamNames.add(g.away_team)
      }

      // Filter out members who had no available teams (pool exhaustion — not their fault)
      const membersToEliminate = []
      for (const member of missedMembers) {
        const { data: memberUsedPicks } = await supabase
          .from('survivor_picks')
          .select('team_name')
          .eq('league_id', league.id)
          .eq('user_id', member.user_id)
          .in('status', ['locked', 'survived', 'survived_wrong', 'pushed', 'eliminated'])

        const memberUsedTeams = new Set((memberUsedPicks || []).map((p) => p.team_name))
        const hadAvailableTeam = [...periodTeamNames].some((t) => !memberUsedTeams.has(t))

        if (hadAvailableTeam) {
          membersToEliminate.push(member)
        } else {
          logger.info({ leagueId: league.id, userId: member.user_id, week: week.week_number },
            'Skipping missed-pick elimination — all available teams were used (pool expanded)')
        }
      }

      for (const member of membersToEliminate) {
        const newLives = (member.lives_remaining || 1) - 1

        if (newLives <= 0) {
          await supabase
            .from('league_members')
            .update({
              is_alive: false,
              lives_remaining: 0,
              eliminated_week: week.week_number,
            })
            .eq('league_id', league.id)
            .eq('user_id', member.user_id)

          await createNotification(member.user_id, 'survivor_result',
            `You were eliminated in ${periodLabel} ${displayPeriodNum} of ${league.name} (missed pick)`,
            { leagueId: league.id })

          // Delete any pending future picks
          const { count: deletedPending } = await supabase
            .from('survivor_picks')
            .delete({ count: 'exact' })
            .eq('league_id', league.id)
            .eq('user_id', member.user_id)
            .eq('status', 'pending')
          if ((deletedPending ?? 0) > 0) {
            logger.warn({ site: 'autoEliminateMissedPicks', leagueId: league.id, userId: member.user_id, week: week.week_number, deleted: deletedPending },
              'survivor_picks DELETE — pending picks cleaned after missed-pick elimination')
          }
        } else {
          await supabase
            .from('league_members')
            .update({ lives_remaining: newLives })
            .eq('league_id', league.id)
            .eq('user_id', member.user_id)

          await createNotification(member.user_id, 'survivor_result',
            `You lost a life in ${periodLabel} ${displayPeriodNum} of ${league.name} (missed pick, ${newLives} remaining)`,
            { leagueId: league.id })
        }
      }

      // Push any pick left locked on a POSTPONED game before closing the
      // week out.
      //
      // scoreSurvivorPicks only ever runs when a game FINALIZES, and a
      // postponed game never does — so such a pick cannot settle on its
      // own. There is a 24-hour fallback further up that pushes stragglers,
      // but it only looks at weeks with missed_picks_processed = false, and
      // the update below is about to set that true. Once it does, this week
      // is filtered out of every future pass and the pick is stranded at
      // 'locked' permanently.
      //
      // That is exactly what happened to daluz's Day 2 Guardians pick in
      // Immortality: the Rays @ Guardians game was postponed, `allStarted`
      // counts 'postponed' as started, so the week processed normally about
      // 15 hours in and closed with his pick still locked.
      //
      // ONLY postponed games. A pick whose game is still 'live' also reads
      // as locked here — allStarted admits 'live' — and that one must be
      // left alone to settle on its own when the game ends.
      //
      // Sportsbook convention, same as the 24h branch: postponed = push.
      // The user survives and the team stays burned.
      const postponedGameIds = games.filter((g) => g.status === 'postponed').map((g) => g.id)
      if (postponedGameIds.length) {
        const { data: pushedPicks, error: pushErr } = await supabase
          .from('survivor_picks')
          .update({ status: 'pushed', updated_at: new Date().toISOString() })
          .eq('league_id', league.id)
          .eq('league_week_id', week.id)
          .eq('status', 'locked')
          .in('game_id', postponedGameIds)
          .select('id, user_id')
        if (pushErr) {
          logger.error({ pushErr, leagueId: league.id, weekId: week.id }, 'Failed to push locked picks on postponed games')
        } else if (pushedPicks?.length) {
          logger.info({ leagueId: league.id, weekId: week.id, pushed: pushedPicks.length },
            'Pushed survivor picks stranded on postponed games')
        }
      }

      // Mark week as processed
      await supabase
        .from('league_weeks')
        .update({ missed_picks_processed: true })
        .eq('id', week.id)

      // Check for winner (handles single survivor + all-eliminated-survive)
      await checkSurvivorWinner(league.id)
    }
  }

  logger.info('Auto-eliminate missed survivor picks completed')
}

export async function settleSurvivorLeague(leagueId, userId) {
  // Verify the requesting user IS the winner
  const { data: bonusEntry } = await supabase
    .from('bonus_points')
    .select('user_id, points')
    .eq('league_id', leagueId)
    .eq('type', 'survivor_win')
    .eq('user_id', userId)
    .maybeSingle()

  if (!bonusEntry) {
    const err = new Error('You are not the winner of this league')
    err.status = 403
    throw err
  }

  // Check league is not already completed
  const { data: league } = await supabase
    .from('leagues')
    .select('status, name, settings')
    .eq('id', leagueId)
    .single()

  if (!league) {
    const err = new Error('League not found')
    err.status = 404
    throw err
  }

  if (league.status === 'completed') {
    const err = new Error('League is already settled')
    err.status = 400
    throw err
  }

  const { count: memberCount } = await supabase
    .from('league_members')
    .select('id', { count: 'exact', head: true })
    .eq('league_id', leagueId)

  const outlasted = (memberCount || 1) - 1
  const leagueName = league.name || 'Survivor'

  // Mark league as completed
  await supabase
    .from('leagues')
    .update({ status: 'completed', updated_at: new Date().toISOString() })
    .eq('id', leagueId)

  // Send settle notification
  await createNotification(userId, 'survivor_result',
    `You settled ${leagueName}. Great run!`,
    { leagueId, settled: true, leagueName, points: bonusEntry.points, outlasted })

  // Check survivor streak record
  try {
    await checkRecordAfterSettle(userId, 'survivor', {})
  } catch (err) {
    logger.error({ err, leagueId, userId }, 'Failed to check survivor streak record on settle')
  }

  return { points: bonusEntry.points, outlasted }
}

async function checkSurvivorWinner(leagueId) {
  const { data: aliveMembers } = await supabase
    .from('league_members')
    .select('user_id, lives_remaining')
    .eq('league_id', leagueId)
    .eq('is_alive', true)

  if (!aliveMembers) return

  // Check for existing survivor_win bonus (prevents double-award)
  const { data: existingBonus } = await supabase
    .from('bonus_points')
    .select('id')
    .eq('league_id', leagueId)
    .eq('type', 'survivor_win')
    .limit(1)

  const bonusExists = existingBonus?.length > 0

  // Get league info
  const { data: league } = await supabase
    .from('leagues')
    .select('name, sport, settings')
    .eq('id', leagueId)
    .single()

  if (aliveMembers.length === 1 && !bonusExists) {
    const winnerId = aliveMembers[0].user_id

    // Don't declare a winner if their current-or-past pick is still unsettled.
    // 'pending' / 'locked' picks in periods that have ALREADY STARTED mean the
    // outcome is genuinely TBD. But pre-emptive picks for future periods
    // (e.g. user picked Day 9 the night Day 8 settled) shouldn't block a
    // winner declaration — the league is over and those picks will be
    // cleaned up below. Filter to started periods only.
    const nowIso = new Date().toISOString()
    const { data: unsettledPicks } = await supabase
      .from('survivor_picks')
      .select('id, league_weeks!inner(starts_at)')
      .eq('league_id', leagueId)
      .eq('user_id', winnerId)
      .in('status', ['pending', 'locked'])
      .lte('league_weeks.starts_at', nowIso)
      .limit(1)

    if (unsettledPicks?.length > 0) {
      logger.info({ leagueId, winnerId }, 'Last survivor standing has unsettled pick in a started period — waiting before declaring winner')
      return
    }

    // Guard: in all_eliminated_survive mode, if the sole survivor has 1 life
    // left AND there's a started period whose missed-pick processing hasn't
    // run yet AND they have no pick in it, autoEliminateMissedPicks could
    // still eliminate them → 0 alive → mass-revive fires → league continues.
    // Declaring a winner now would be premature and get reversed. Wait until
    // missed_picks_processed=true for the period.
    if (
      league?.settings?.all_eliminated_survive
      && (aliveMembers[0].lives_remaining || 0) <= 1
    ) {
      const { data: pendingPeriods } = await supabase
        .from('league_weeks')
        .select('id, week_number')
        .eq('league_id', leagueId)
        .eq('missed_picks_processed', false)
        .lte('starts_at', nowIso)

      if (pendingPeriods?.length > 0) {
        const periodIds = pendingPeriods.map((p) => p.id)
        const { data: winnerPicks } = await supabase
          .from('survivor_picks')
          .select('league_week_id')
          .eq('league_id', leagueId)
          .eq('user_id', winnerId)
          .in('league_week_id', periodIds)

        const pickedPeriodIds = new Set((winnerPicks || []).map((p) => p.league_week_id))
        const unpickedPeriods = pendingPeriods.filter((p) => !pickedPeriodIds.has(p.id))

        if (unpickedPeriods.length > 0) {
          logger.info(
            {
              leagueId,
              winnerId,
              winnerLives: aliveMembers[0].lives_remaining,
              unpickedPeriodWeeks: unpickedPeriods.map((p) => p.week_number),
            },
            'Last survivor standing has 1 life + unprocessed missed-pick period(s) with no pick — waiting to declare winner (mass-revive could fire)'
          )
          return
        }
      }
    }

    // First time single survivor — award bonus, send win notification, but do NOT mark league completed

    const { count: memberCount } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', leagueId)

    // Survivor pools typically resolve in a few weeks, so the bonus tiers
    // are intentionally smaller than the shared scaledWinnerBonus used by
    // long-format DFS/contests (which got a +10 bump in commit 3ef82b0f).
    let winnerBonus
    if (memberCount >= 41) winnerBonus = 100
    else if (memberCount >= 31) winnerBonus = 75
    else if (memberCount >= 16) winnerBonus = 50
    else if (memberCount >= 11) winnerBonus = 30
    else if (memberCount >= 6) winnerBonus = 20
    else winnerBonus = 10

    const outlasted = (memberCount || 1) - 1

    // Award bonus to global points
    const { error } = await supabase.rpc('increment_user_points', {
      user_row_id: winnerId,
      points_delta: winnerBonus,
    })

    if (error) {
      logger.error({ error, winnerId, leagueId }, 'Failed to award survivor winner bonus')
    } else {
      logger.info({ winnerId, leagueId, winnerBonus, memberCount }, 'Survivor winner awarded')
    }

    // Record bonus_points entry for pick history
    await supabase.from('bonus_points').insert({
      user_id: winnerId,
      league_id: leagueId,
      type: 'survivor_win',
      label: `Survivor Pool win +${winnerBonus}`,
      points: winnerBonus,
    })

    // Award bonus to sport stats
    if (league?.sport && league.sport !== 'all') {
      const { data: sport } = await supabase
        .from('sports')
        .select('id')
        .eq('key', league.sport)
        .single()

      if (sport) {
        const { error: statsError } = await supabase
          .rpc('update_sport_stats', {
            p_user_id: winnerId,
            p_sport_id: sport.id,
            p_is_correct: true,
            p_points: winnerBonus,
          })

        if (statsError) {
          logger.error({ statsError, winnerId, leagueId }, 'Failed to update sport stats for survivor bonus')
        }
      }
    }

    // Send survivor_win notification and mark league completed
    const leagueName = league?.name || 'Survivor'
    await createNotification(winnerId, 'survivor_win',
      `You won the ${leagueName} survivor pool! +${winnerBonus} pts`,
      { leagueId, points: winnerBonus, outlasted, leagueName })

    // Mark league as completed
    await supabase
      .from('leagues')
      .update({ status: 'completed', updated_at: new Date().toISOString() })
      .eq('id', leagueId)

    // Clean up any pending advance picks (league is over, these would never be scored)
    const { error: cleanupErr, count: cleanupCount } = await supabase
      .from('survivor_picks')
      .delete({ count: 'exact' })
      .eq('league_id', leagueId)
      .eq('status', 'pending')

    if (cleanupErr) {
      logger.error({ cleanupErr, leagueId }, 'Failed to clean up pending survivor picks')
    } else {
      logger.warn({ site: 'checkSurvivorWinner', leagueId, deleted: cleanupCount ?? 0 },
        'survivor_picks DELETE — pending picks cleaned after league completion')
    }

    // Check survivor streak record
    try {
      await checkRecordAfterSettle(winnerId, 'survivor', {})
    } catch (err) {
      logger.error({ err, leagueId, winnerId }, 'Failed to check survivor streak record on win')
    }

    // Notify all other league members
    const { data: winnerUser } = await supabase
      .from('users')
      .select('username, display_name')
      .eq('id', winnerId)
      .single()
    const winnerName = winnerUser?.display_name || winnerUser?.username || 'Someone'

    const { data: allMembers } = await supabase
      .from('league_members')
      .select('user_id')
      .eq('league_id', leagueId)
    if (allMembers) {
      for (const member of allMembers) {
        if (member.user_id === winnerId) continue
        await createNotification(member.user_id, 'league_win',
          `${winnerName} won the ${leagueName} survivor pool!`,
          { leagueId, leagueName, format: 'survivor', isWinner: false })
      }
    }

  } else if (aliveMembers.length === 0 && !bonusExists) {
    // All eliminated — check league settings
    if (league?.settings?.all_eliminated_survive) {
      // Revive all members who were just eliminated this round
      const { data: eliminated } = await supabase
        .from('league_members')
        .select('user_id, eliminated_week')
        .eq('league_id', leagueId)
        .eq('is_alive', false)
        .order('eliminated_week', { ascending: false })

      if (eliminated?.length) {
        const latestWeek = eliminated[0].eliminated_week
        const toRevive = eliminated.filter((m) => m.eliminated_week === latestWeek)
        const leagueName = league?.name || 'Survivor'
        const isDaily = league?.settings?.pick_frequency === 'daily'
        const periodLabel = isDaily ? 'Day' : 'Week'
        const displayPeriodNum = latestWeek != null
          ? await getDisplayPeriodNumber(leagueId, latestWeek)
          : '?'

        // Revive with the league's configured lives-per-member (falls back
        // to 1 if unset — matches the join-time fallback). Previously
        // hardcoded to 1 which quietly downgraded a 2-life league to 1 for
        // everyone after the first mass-elimination event, so the next
        // missed pick eliminated them instead of costing a life.
        const reviveLives = league?.settings?.lives || 1
        for (const m of toRevive) {
          await supabase
            .from('league_members')
            .update({
              is_alive: true,
              lives_remaining: reviveLives,
              eliminated_week: null,
            })
            .eq('league_id', leagueId)
            .eq('user_id', m.user_id)

          // Revert the pick status — mark as survived_wrong so the UI
          // can distinguish "correct pick" from "wrong but everyone lost"
          await supabase
            .from('survivor_picks')
            .update({ status: 'survived_wrong', updated_at: new Date().toISOString() })
            .eq('league_id', leagueId)
            .eq('user_id', m.user_id)
            .eq('status', 'eliminated')

          // Notify each revived member. Critical for the first-eliminated
          // member of the round: their original eliminated notification
          // was sent before this revival fired (their game scored first,
          // alive count wasn't yet zero), so they'd otherwise be left
          // staring at a misleading "you were eliminated" message.
          await createNotification(m.user_id, 'survivor_result',
            `Everyone lost ${periodLabel} ${displayPeriodNum} of ${leagueName} — you all survive! Pick again next round.`,
            { leagueId })
        }

        logger.info({ leagueId, revived: toRevive.length }, 'All eliminated — all survive rule applied')
      }
    } else {
      // No all_eliminated_survive setting — just mark completed
      await supabase
        .from('leagues')
        .update({ status: 'completed', updated_at: new Date().toISOString() })
        .eq('id', leagueId)
    }
  } else if (aliveMembers.length > 1 && !bonusExists) {
    // Multiple survivors — check if league has ended (no more future weeks)
    const { count: futureWeeks } = await supabase
      .from('league_weeks')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', leagueId)
      .gt('ends_at', new Date().toISOString())

    if (futureWeeks === 0) {
      // League has ended with multiple survivors — split the bonus
      const { count: memberCount } = await supabase
        .from('league_members')
        .select('id', { count: 'exact', head: true })
        .eq('league_id', leagueId)

      // Survivor pools resolve in a few weeks, so use the original modest
      // tiers — NOT the bumped scaledWinnerBonus used by long-format leagues.
      let totalBonus
      if (memberCount >= 41) totalBonus = 100
      else if (memberCount >= 31) totalBonus = 75
      else if (memberCount >= 16) totalBonus = 50
      else if (memberCount >= 11) totalBonus = 30
      else if (memberCount >= 6) totalBonus = 20
      else totalBonus = 10

      const splitBonus = Math.round(totalBonus / aliveMembers.length)
      const outlasted = (memberCount || 1) - aliveMembers.length
      const leagueName = league?.name || 'Survivor'

      for (const member of aliveMembers) {
        // Award split bonus to global points
        await supabase.rpc('increment_user_points', {
          user_row_id: member.user_id,
          points_delta: splitBonus,
        })

        // Record bonus_points entry
        await supabase.from('bonus_points').insert({
          user_id: member.user_id,
          league_id: leagueId,
          type: 'survivor_win',
          label: `Survivor Pool co-winner (${aliveMembers.length}-way split) +${splitBonus}`,
          points: splitBonus,
        })

        // Award to sport stats
        if (league?.sport && league.sport !== 'all') {
          const { data: sport } = await supabase
            .from('sports')
            .select('id')
            .eq('key', league.sport)
            .single()

          if (sport) {
            await supabase.rpc('update_sport_stats', {
              p_user_id: member.user_id,
              p_sport_id: sport.id,
              p_is_correct: true,
              p_points: splitBonus,
            })
          }
        }

        await createNotification(member.user_id, 'survivor_win',
          `You co-won the ${leagueName} survivor pool! (${aliveMembers.length}-way split) +${splitBonus} pts`,
          { leagueId, points: splitBonus, outlasted, leagueName })
      }

      // Mark league as completed
      await supabase
        .from('leagues')
        .update({ status: 'completed', updated_at: new Date().toISOString() })
        .eq('id', leagueId)

      logger.info({ leagueId, survivors: aliveMembers.length, splitBonus, totalBonus }, 'Survivor pool ended with split bonus')
    }
  }
}
