import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { supabase } from '../config/supabase.js'
import { getCurrentNflWeek, getLockedTeamSet, getCurrentWeekMatchups } from '../services/tdPassService.js'
import { logger } from '../utils/logger.js'
import { fetchAll } from '../utils/fetchAll.js'
import { isUnavailable } from '../utils/injuryStatus.js'

const router = Router()
router.use(requireAuth)

// Defensive positions eligible for the Sacks Contest. Anyone who could
// realistically record a sack — front seven heaviest, but DBs occasionally
// blitz so we include them too. Sorting by season idp_sack naturally pushes
// non-rushers to the bottom.
const DEFENSIVE_POSITIONS = [
  'DE', 'DT', 'NT', 'DL', 'LB', 'ILB', 'OLB', 'MLB', 'CB', 'S', 'FS', 'SS', 'DB',
]

// Curated preseason ranking (last year's sack leaders + high-profile IDP
// rookies). Used for the player pool order before any 2026 idp_sack stats
// have been recorded. Once even one defender has a sack on the season,
// sorting flips to live season totals desc.
const PRESEASON_SACK_RANKING = [
  'Myles Garrett', 'Brian Burns', 'Danielle Hunter', 'Aidan Hutchinson',
  'Rueben Bain Jr.', 'Nik Bonitto', 'Tuli Tuipulotu', 'Arvell Reese',
  'Micah Parsons', 'Josh Sweat', 'David Bailey', 'Will Anderson Jr.',
  'Byron Young', 'Akheem Mesidor', 'Al-Quadin Muhammad', 'Jeffery Simmons',
  'Peter Woods', 'Cameron Jordan', 'James Pearce Jr.', 'Lee Hunter',
  'Montez Sweat', 'Maxx Crosby', 'Kayden McDonald', 'Chase Young',
  'Alex Highsmith', 'Sonny Styles', 'Von Miller', 'Jadeveon Clowney',
  'Bradley Chubb', 'Harold Landry III', 'Laiatu Latu', 'Brandon Dorlus',
  'Josh Hines-Allen', 'Jonathon Cooper', 'Will McDonald IV', 'Dallas Turner',
  'John Franklin-Myers', 'Rashan Gary', "K'Lavon Chaisson", 'Odafe Oweh',
  'Nick Herbig', 'Jared Verse', 'Leonard Williams', 'Chris Jones',
  'T.J. Watt', 'Uchenna Nwosu', 'Andrew Van Ginkel', 'Zach Allen',
  "Dre'Mont Jones", 'Kobie Turner', 'Greg Rousseau', 'Byron Murphy II',
  'Yaya Diaby', 'Calais Campbell', 'Maliek Collins', 'Eric Wilson',
]
const PRESEASON_SACK_RANK = {}
PRESEASON_SACK_RANKING.forEach((name, i) => { PRESEASON_SACK_RANK[name] = i })

// Available defenders for the current NFL week. Sorted by season idp_sack
// desc; locked teams are excluded.
router.get('/players', async (req, res) => {
  const { season, week } = await getCurrentNflWeek()
  const lockedTeams = await getLockedTeamSet()

  // Paged: 1278 rostered defenders exceed Supabase's silent 1000-row cap,
  // so a plain select dropped 278 of them from the pool with no error --
  // Travon Walker among them. .order('id') makes the paging deterministic;
  // without a stable sort, rows shift between pages and get skipped.
  const defenders = await fetchAll(
    supabase
      .from('nfl_players')
      .select('id, full_name, position, team, headshot_url, injury_status')
      .in('position', DEFENSIVE_POSITIONS)
      .not('team', 'is', null)
      .order('id', { ascending: true }),
  )

  // Aggregate season idp_sack from nfl_player_stats
  // Paged: this grows to one row per player per week, so it crosses
  // Supabase's silent 1000-row cap a few weeks into the season. Unpaged,
  // season totals would quietly go wrong for most of the pool -- and the
  // contest sorts on those totals. .order('player_id') keeps paging
  // deterministic.
  const sackStats = await fetchAll(
    supabase
      .from('nfl_player_stats')
      .select('player_id, idp_sack')
      .eq('season', season)
      .order('player_id', { ascending: true }),
  )

  const sackMap = {}
  for (const s of (sackStats || [])) {
    sackMap[s.player_id] = (sackMap[s.player_id] || 0) + (Number(s.idp_sack) || 0)
  }

  const matchupByTeam = await getCurrentWeekMatchups()

  // Locked players are only sent when the caller asks for them. Shipped
  // native builds predate the is_locked field entirely and render whatever
  // arrives as a normal, selectable row -- so returning locked players
  // unconditionally let app users pick someone whose game had kicked off and
  // then have the whole 3-player submit rejected. Web sends locked=1; older
  // bundles omit it and keep the previous filtered behaviour until they
  // update.
  const includeLocked = req.query.locked === '1'
  const pool = (defenders || [])
    // Drop players who cannot take the field. These contests are a pick for
    // ONE week, so an IR / PUP / suspended player is not a gamble — he is a
    // guaranteed zero, and listing him among 1,270 names is just a trap.
    // Questionable and Doubtful stay: those are real calls to make.
    .filter((d) => !isUnavailable(d.injury_status))
    .filter((d) => includeLocked || !lockedTeams.has(d.team))
    .map((d) => {
      const m = matchupByTeam[d.team] || null
      return {
        sleeper_player_id: d.id,
        player_name: d.full_name,
        position: d.position,
        team: d.team,
        headshot_url: d.headshot_url,
        // Locked players stay in the pool, flagged rather than dropped. The
        // filter that used to remove them also removed whoever currently
        // leads the stat -- browsing "who has the most" is the main reason
        // to open this list -- and the submit path already rejects a locked
        // pick with "<name>'s game has already started", so the filter was
        // only ever redundant defence.
        is_locked: lockedTeams.has(d.team),
        injury_status: d.injury_status,
        season_sacks: sackMap[d.id] || 0,
        opponent: m?.opponent || null,
        home_away: m?.home_away || null,
        game_starts_at: m?.starts_at || null,
        // Status + score so a finished game reads "Final 24-17" rather than
        // a kickoff time that passed hours ago.
        game_status: m?.game_status || null,
        team_score: m?.team_score ?? null,
        opp_score: m?.opp_score ?? null,
        // The POOL is what a saved pick renders from — the view prefers the
        // pool entry over the pick itself — so the clock has to be here too,
        // not only on /picks.
        period: m?.period ?? null,
        clock: m?.clock ?? null,
      }
    })

  // Once any defender has a sack on the season, sort live; otherwise use
  // the curated preseason ranking. Bye-week defenders sink to the bottom
  // either way.
  const hasStats = pool.some((p) => p.season_sacks > 0)
  pool.sort((a, b) => {
    const aBye = a.opponent ? 0 : 1
    const bBye = b.opponent ? 0 : 1
    if (aBye !== bBye) return aBye - bBye
    if (hasStats) {
      // Tie-break on the curated preseason rank before the name. Without
      // it the first recorded stat of the season flips the whole list to
      // live totals, and the ~1000 players still on zero all tie and fall
      // into alphabetical order -- burying every elite name.
      return b.season_sacks - a.season_sacks
        || (PRESEASON_SACK_RANK[a.player_name] ?? 999) - (PRESEASON_SACK_RANK[b.player_name] ?? 999)
        || a.player_name.localeCompare(b.player_name)
    }
    const aRank = PRESEASON_SACK_RANK[a.player_name] ?? 999
    const bRank = PRESEASON_SACK_RANK[b.player_name] ?? 999
    if (aRank !== bRank) return aRank - bRank
    return a.player_name.localeCompare(b.player_name)
  })

  res.json({ season, week, players: pool })
})

router.get('/picks', async (req, res) => {
  const { league_id } = req.query
  if (!league_id) return res.status(400).json({ error: 'league_id required' })

  const { season, week } = await getCurrentNflWeek()

  const { data } = await supabase
    .from('sacks_picks')
    .select('*')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .eq('season', season)
    .eq('week', week)

  // Stamp kickoff state onto each saved pick. These rows are stored at pick
  // time and carry no game info, so the client had nothing to test: its
  // "every pick locked" check read an absent game_starts_at, evaluated
  // false forever, and left Edit clickable after every game had kicked off.
  // Tapping it opened the editor with a remove X on each player and then
  // failed on save with "<name>'s game has already started".
  //
  // Team-level signal, the same one /players and the submit path use, so
  // all three agree on what "locked" means.
  const [lockedTeams, matchupByTeam] = await Promise.all([
    getLockedTeamSet(),
    getCurrentWeekMatchups(),
  ])

  // Injury + opponent are stamped here rather than left to the client.
  //
  // The client hydrates a saved pick by finding it in the PLAYER POOL, and
  // the pool now drops anyone who can't take the field. So a player picked
  // while healthy who is later ruled Out falls out of the pool, the lookup
  // misses, and his row rendered from a bare fallback: no injury badge, no
  // opponent, no kickoff — the one pick most worth flagging was the only one
  // shown without a flag. (Readiness still caught it; this was display only.)
  //
  // Serving the enrichment with the pick removes the dependency entirely.
  const pickedIds = [...new Set((data || []).map((p) => p.sleeper_player_id).filter(Boolean))]
  const injuryById = {}
  if (pickedIds.length) {
    const { data: rows } = await supabase
      .from('nfl_players')
      .select('id, injury_status')
      .in('id', pickedIds)
    for (const r of rows || []) injuryById[r.id] = r.injury_status
  }

  res.json((data || []).map((p) => ({
    ...p,
    injury_status: injuryById[p.sleeper_player_id] ?? null,
    opponent: matchupByTeam[p.team]?.opponent || null,
    home_away: matchupByTeam[p.team]?.home_away || null,
    game_status: matchupByTeam[p.team]?.game_status || null,
    team_score: matchupByTeam[p.team]?.team_score ?? null,
    opp_score: matchupByTeam[p.team]?.opp_score ?? null,
    // Quarter and clock. This payload is an explicit whitelist, so a
    // field added upstream does not appear here until it is named.
    period: matchupByTeam[p.team]?.period ?? null,
    clock: matchupByTeam[p.team]?.clock ?? null,
    game_starts_at: matchupByTeam[p.team]?.starts_at || null,
    is_locked: lockedTeams.has(p.team),
  })))
})

// Defenders that are exhausted for this season under the league's
// pick_reuse setting (commissioner-tunable: 1x/2x/3x/4x/Unlimited).
// View grays these in the available list. Excludes the current week
// since today's picks are still replaceable.
router.get('/used', async (req, res) => {
  const { league_id } = req.query
  if (!league_id) return res.status(400).json({ error: 'league_id required' })

  const { season, week } = await getCurrentNflWeek()

  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('pick_reuse')
    .eq('league_id', league_id)
    .maybeSingle()
  const reuseMode = settings?.pick_reuse || 'season'
  if (reuseMode === 'unlimited') return res.json([])
  const maxUses = reuseMode === 'season' ? 1 : (parseInt(reuseMode, 10) || 1)

  const { data: priorPicks } = await supabase
    .from('sacks_picks')
    .select('sleeper_player_id, player_name')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .eq('season', season)
    .neq('week', week)

  const counts = {}
  const names = {}
  for (const p of priorPicks || []) {
    counts[p.sleeper_player_id] = (counts[p.sleeper_player_id] || 0) + 1
    names[p.sleeper_player_id] = p.player_name
  }
  const exhausted = Object.entries(counts)
    .filter(([_, c]) => c >= maxUses)
    .map(([id, c]) => ({ sleeper_player_id: id, player_name: names[id], uses: c, max_uses: maxUses }))
  res.json(exhausted)
})

// Submit picks (up to 3 per week). Replaces any existing picks for the
// current week. pick_reuse=season blocks defenders already used in any
// prior week of this season; pick_reuse=unlimited skips the check.
router.post('/picks', async (req, res) => {
  const { league_id, players } = req.body
  if (!league_id || !players?.length) {
    return res.status(400).json({ error: 'league_id and players required' })
  }
  if (players.length !== 3) {
    return res.status(400).json({ error: 'Exactly 3 picks required per week' })
  }

  const { data: member } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .maybeSingle()

  if (!member) return res.status(403).json({ error: 'Not a member of this league' })

  const { season, week } = await getCurrentNflWeek()

  const { data: settings } = await supabase
    .from('fantasy_settings')
    .select('pick_reuse')
    .eq('league_id', league_id)
    .maybeSingle()

  // Reuse rule: 'unlimited' → no cap. Anything else parses to a max-uses
  // count per defender per season ('season' is the legacy alias for 1;
  // '1'/'2'/'3'/'4' are the commissioner-tunable values).
  const reuseMode = settings?.pick_reuse || 'season'
  const maxUses = reuseMode === 'unlimited'
    ? Infinity
    : reuseMode === 'season' ? 1 : (parseInt(reuseMode, 10) || 1)
  const lockedTeams = await getLockedTeamSet()

  const { data: existingPicks } = await supabase
    .from('sacks_picks')
    .select('id, sleeper_player_id, player_name, team')
    .eq('league_id', league_id)
    .eq('user_id', req.user.id)
    .eq('season', season)
    .eq('week', week)

  // A locked player can't be ADDED. He CAN stay. These are different things,
  // and conflating them froze the whole lineup: this loop ran over every
  // submitted player, so a pick whose game had already kicked off rejected
  // the submission even when he was unchanged and the user was editing
  // someone else entirely.
  //
  // DiamondVision hit it in the receptions contest on 2026-09-20 — DJ Moore
  // (BUF) had played Thursday night, so from then on he could not swap
  // anyone, and Puka Nacua stayed in his lineup and went inactive.
  //
  // Removing a locked player is rejected separately, further down.
  const alreadyPicked = new Set((existingPicks || []).map((p) => p.sleeper_player_id))
  for (const p of players) {
    if (alreadyPicked.has(p.sleeper_player_id)) continue
    if (lockedTeams.has(p.team)) {
      return res.status(400).json({ error: `${p.player_name}'s game has already started` })
    }
  }

  if (maxUses < Infinity) {
    const playerIds = players.map((p) => p.sleeper_player_id)
    const { data: priorPicks } = await supabase
      .from('sacks_picks')
      .select('sleeper_player_id, week, player_name')
      .eq('league_id', league_id)
      .eq('user_id', req.user.id)
      .eq('season', season)
      .neq('week', week)
      .in('sleeper_player_id', playerIds)

    const useCount = {}
    for (const p of priorPicks || []) {
      useCount[p.sleeper_player_id] = (useCount[p.sleeper_player_id] || 0) + 1
    }
    for (const p of players) {
      if ((useCount[p.sleeper_player_id] || 0) >= maxUses) {
        return res.status(400).json({
          error: maxUses === 1
            ? `You already picked ${p.player_name} earlier this season`
            : `You've already used ${p.player_name} ${maxUses} times this season`,
        })
      }
    }
  }

  // Diff existing picks against new picks instead of delete-all-reinsert —
  // wiping a row for a kept player briefly resets accumulated sacks to 0.

  const newIds = new Set(players.map((p) => p.sleeper_player_id))
  const existingIds = new Set((existingPicks || []).map((p) => p.sleeper_player_id))
  // A pick whose game has kicked off cannot be REMOVED either. The guard
  // above only rejects locked players being added, so submitting a new set
  // that simply omitted a locked pick deleted him silently — De'Zhaun
  // Stribling was swapped out the morning after he had already played,
  // taking his production with him.
  //
  // Checked against the stored team on the pick rather than the submitted
  // payload, because the player being removed is by definition absent from
  // what was submitted.
  const removed = (existingPicks || []).filter((p) => !newIds.has(p.sleeper_player_id))
  const lockedRemoval = removed.find((p) => p.team && lockedTeams.has(p.team))
  if (lockedRemoval) {
    return res.status(400).json({
      error: `${lockedRemoval.player_name || 'That player'}'s game has already started — he can't be swapped out`,
    })
  }
  const toDeleteIds = removed.map((p) => p.id)
  const toInsert = players
    .filter((p) => !existingIds.has(p.sleeper_player_id))
    .map((p) => ({
      league_id,
      user_id: req.user.id,
      season,
      week,
      sleeper_player_id: p.sleeper_player_id,
      player_name: p.player_name,
      position: p.position,
      team: p.team,
      headshot_url: p.headshot_url,
    }))

  if (toDeleteIds.length) {
    await supabase.from('sacks_picks').delete().in('id', toDeleteIds)
  }
  let pickErr = null
  if (toInsert.length) {
    ;({ error: pickErr } = await supabase.from('sacks_picks').insert(toInsert))
  }
  if (pickErr) throw pickErr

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
      .from('sacks_picks')
      .select('user_id, week, player_name, position, team, headshot_url, sacks')
      .eq('league_id', league_id)
      .order('week', { ascending: false })
      .order('id', { ascending: true }),
  )

  const { week: currentWeek } = await getCurrentNflWeek()
  const lockedTeams = await getLockedTeamSet()
  // Same per-team game state the pool and /picks already carry. Standings is
  // the LIVE view people sit on while games run, and it was the one surface
  // showing a stat with nothing to date it.
  const matchupByTeam = await getCurrentWeekMatchups()

  const userMap = {}
  for (const uid of allMemberIds) userMap[uid] = { totalSacks: 0, picks: [] }
  for (const p of (picks || [])) {
    if (!userMap[p.user_id]) userMap[p.user_id] = { totalSacks: 0, picks: [] }
    userMap[p.user_id].totalSacks += Number(p.sacks) || 0
    // Past weeks always visible. Current week hidden from opponents until
    // the picked team's game has reached its lock date.
    const isPastWeek = p.week < currentWeek
    const isLive = isPastWeek || lockedTeams.has(p.team)
    const hideFromOpponent = !isLive && p.user_id !== req.user.id
    userMap[p.user_id].picks.push({
      week: p.week,
      player_name: hideFromOpponent ? null : p.player_name,
      position: hideFromOpponent ? null : p.position,
      team: hideFromOpponent ? null : p.team,
      headshot_url: hideFromOpponent ? null : p.headshot_url,
      sacks: Number(p.sacks) || 0,
      hidden: hideFromOpponent,
      // Only for the week in play. matchupByTeam holds THIS week's games, so
      // attaching it to an older pick would date last week's number with a
      // live clock from a different game entirely.
      //
      // Withheld along with everything else when the pick is hidden —
      // leaking the game state would tell an opponent which team was picked
      // before kickoff, which is the whole thing `hidden` exists to prevent.
      ...((!hideFromOpponent && p.week === currentWeek && matchupByTeam[p.team]) ? {
        game_starts_at: matchupByTeam[p.team].starts_at || null,
        game_status: matchupByTeam[p.team].game_status || null,
        team_score: matchupByTeam[p.team].team_score ?? null,
        opp_score: matchupByTeam[p.team].opp_score ?? null,
        period: matchupByTeam[p.team].period ?? null,
        clock: matchupByTeam[p.team].clock ?? null,
      } : {}),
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
    .sort((a, b) => b.totalSacks - a.totalSacks)
    .map((s, i) => ({ ...s, rank: i + 1 }))

  res.json({ standings })
})

export default router
