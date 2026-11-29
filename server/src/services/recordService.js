import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { createNotification } from './notificationService.js'
import { fetchAll } from '../utils/fetchAll.js'

// Records whose CHANGE OF HAND is not worth putting in the Hub feed.
//
// A percentage record re-ranks on every settle for every user, so the lead
// flips back and forth between the same handful of people without anyone
// having achieved anything. Over the pool's life Sharpest Prop Picker has
// changed hands 14 times — and it is not even the worst: Highest Overall
// Win % has done it 49 times, Biggest Dog Lover 22. Compare a genuine
// streak record, which only moves when somebody actually goes further.
//
// Nick's call 2026-10-17, on Sharpest Prop Picker specifically. Streak
// records stay loud — those breaks are real news.
//
// This suppresses the FEED ITEM only. The record itself still updates and
// still displays its new value and holder everywhere it is shown, and the
// new holder still gets their personal "you now hold it" notification.
const UNANNOUNCED_RECORD_KEYS = new Set([
  'highest_prop_pct',   // "Sharpest Prop Picker"
])

// Records where a LOWER value is the better one.
//
// updateRecord's comparison was written for bigger-is-better and had no
// direction handling, so all four of these were inverted: a genuine
// improvement FAILED the guard and was rejected, while a WORSENING passed
// it and got announced.
//
// The stored values never actually went wrong, because the 4 AM full
// recalc force-sets every record and bypasses updateRecord entirely. What
// went wrong is that improvements landed SILENTLY — no notification, no
// record_history row, so nothing in the Hub feed.
// fewest_picks_to_baller went 45 -> 9 that way; the only history row it
// has is its original claim.
//
// These are also the only four records in the 'efficiency' category, but
// category is a display grouping, so the direction is listed explicitly
// here rather than derived from it.
const LOWER_IS_BETTER_RECORD_KEYS = new Set([
  'fewest_picks_to_baller',
  'fewest_picks_to_elite',
  'fewest_picks_to_hof',
  'fewest_picks_to_goat',
])

// Tier thresholds (mirrored from client scoring.js)
const TIER_THRESHOLDS = [
  { name: 'GOAT', minPoints: 3000 },
  { name: 'Hall of Famer', minPoints: 1000 },
  { name: 'Elite', minPoints: 500 },
  { name: 'Baller', minPoints: 100 },
]

// ── Update a record if the new value beats the current one ──────────────────
async function updateRecord(key, holderId, value, metadata = {}) {
  // Safety guard: streak/pick-based records must have their value match
  // the length of their constituent pick/parlay/prop IDs. A mismatch has
  // been observed in production where value=25 was stored with only 24
  // pickIds, leading the modal to show a "25" streak with only 24 picks
  // listed. When this happens, trust the length of the ID array over the
  // reported count — each ID represents exactly one qualifying event.
  const streakIdKeys = ['pickIds', 'parlayIds', 'propPickIds']
  for (const idKey of streakIdKeys) {
    const ids = metadata?.[idKey]
    if (Array.isArray(ids) && ids.length !== value) {
      logger.warn({ key, holderId, value, idKey, idCount: ids.length }, 'Record value/ID count mismatch — correcting value to ID count')
      value = ids.length
      break
    }
  }

  const { data: existing } = await supabase
    .from('records')
    .select('record_holder_id, record_value, category')
    .eq('record_key', key)
    .single()

  if (!existing) return false

  // Existing holder retains on tie (strict comparison, in whichever
  // direction counts as better for this record).
  if (existing.record_value !== null) {
    const beatsExisting = LOWER_IS_BETTER_RECORD_KEYS.has(key)
      ? value < existing.record_value
      : value > existing.record_value
    if (!beatsExisting) return false
  }

  const previousHolderId = existing.record_holder_id
  const previousValue = existing.record_value
  // Beating your OWN record is silent, for every category.
  //
  // You break a record once — when you take it off someone else (or claim
  // it first, where previousHolderId is null and this stays loud). Every
  // step after that is you extending it, and firing on each step scales
  // with activity, not achievement: settling two prop picks in one batch
  // sent two "You now hold the record for Longest Prop Streak!" alerts
  // six seconds apart (9->10 off another user, then 10->11 off himself),
  // and one NCAAF streak fired four times in an evening walking 1->2->3->4.
  //
  // This was already the rule for 'percentage' records for exactly this
  // reason; the reasoning applies at least as strongly to streaks, which
  // advance by one on every settle. The record itself still updates and
  // still displays the new value — only the "broke a record" EVENT is
  // suppressed, which is both the notification and the ActivityFeed item.
  const isSilentUpdate = previousHolderId === holderId

  // Update the record
  const { error: updateError } = await supabase
    .from('records')
    .update({
      record_holder_id: holderId,
      record_value: value,
      record_metadata: metadata,
      updated_at: new Date().toISOString(),
    })
    .eq('record_key', key)

  if (updateError) {
    logger.error({ updateError, key }, 'Failed to update record')
    return false
  }

  // Same holder extending their own record: the value above is already
  // written, so the record and its metadata stay current. We just skip
  // the history row (ActivityFeed item) and the notification.
  if (isSilentUpdate) {
    logger.info({ key, holderId, value, previousValue }, 'Record extended by same holder (silent)')
    return true
  }

  // Insert history. This row IS the Hub feed card — connectionService's
  // "Source 5: Record broken" reads record_history directly — so skipping it
  // is what takes a churny record out of everyone's feed.
  if (!UNANNOUNCED_RECORD_KEYS.has(key)) {
    await supabase.from('record_history').insert({
      record_key: key,
      previous_holder_id: previousHolderId,
      new_holder_id: holderId,
      previous_value: previousValue,
      new_value: value,
      metadata,
    })
  } else {
    logger.info({ key, holderId, value, previousHolderId }, 'Record changed hands (feed item suppressed)')
  }

  // Get the record display name for notifications
  const { data: record } = await supabase
    .from('records')
    .select('display_name')
    .eq('record_key', key)
    .single()

  const recordName = record?.display_name || key

  // Notify the new holder. APNs + web push fan-out handles the alert
  // (record_broken is in PUSH_ELIGIBLE_TYPES in notificationService.js)
  // — no separate email needed, the push lands faster anyway.
  await createNotification(
    holderId,
    'record_broken',
    `You now hold the record for ${recordName}!`,
    { recordKey: key, value }
  )

  logger.info({ key, holderId, value, previousHolderId, previousValue }, 'Record broken')
  return true
}

// ── Record Calculators ──────────────────────────────────────────────────────

// Walk settled straight picks per user ordered by game start time, counting consecutive wins
async function calcLongestWinStreak(sportKey) {
  // If filtering by sport, resolve sport_id first
  let sportId = null
  if (sportKey) {
    const { data: sport } = await supabase.from('sports').select('id').eq('key', sportKey).single()
    if (!sport) return null
    sportId = sport.id
  }

  const allPicks = await fetchAll(
    supabase
      .from('picks')
      .select('id, user_id, is_correct, updated_at, games!inner(sport_id, starts_at)')
      .eq('status', 'settled')
      .not('is_correct', 'is', null)
      .order('id')
  )

  if (!allPicks.length) return null

  // Filter by sport in JS (Supabase nested join filters are unreliable)
  const picks = sportId
    ? allPicks.filter((p) => p.games.sport_id === sportId)
    : allPicks

  if (!picks.length) return null

  // Sort by game start time, with losses before wins for same-time games
  // (conservative: a loss in a same-time batch always breaks the streak)
  picks.sort((a, b) => {
    const timeDiff = new Date(a.games.starts_at) - new Date(b.games.starts_at)
    if (timeDiff !== 0) return timeDiff
    // Same start time: losses (false=0) before wins (true=1)
    return (a.is_correct === true ? 1 : 0) - (b.is_correct === true ? 1 : 0)
  })

  // Group by user
  const userPicks = {}
  for (const pick of picks) {
    if (!userPicks[pick.user_id]) userPicks[pick.user_id] = []
    userPicks[pick.user_id].push(pick)
  }

  let bestUserId = null
  let bestStreak = 0
  let bestPickIds = []

  for (const [userId, userPickList] of Object.entries(userPicks)) {
    let streak = 0
    let streakIds = []

    for (const pick of userPickList) {
      if (pick.is_correct === true) {
        streak++
        streakIds.push(pick.id)
      } else if (pick.is_correct === false) {
        // Pushes (is_correct === null) already filtered out
        if (streak > bestStreak) {
          bestStreak = streak
          bestUserId = userId
          bestPickIds = [...streakIds]
        }
        streak = 0
        streakIds = []
      }
    }

    // Check final streak
    if (streak > bestStreak) {
      bestStreak = streak
      bestUserId = userId
      bestPickIds = [...streakIds]
    }
  }

  if (!bestUserId || bestStreak === 0) return null
  return { holderId: bestUserId, value: bestStreak, metadata: { pickIds: bestPickIds } }
}

async function calcLongestParlayStreak() {
  const parlays = await fetchAll(
    supabase
      .from('parlays')
      .select('id, user_id, is_correct')
      .eq('status', 'settled')
      .not('is_correct', 'is', null)
      .order('updated_at', { ascending: true })
  )

  if (!parlays.length) return null

  const userParlays = {}
  for (const p of parlays) {
    if (!userParlays[p.user_id]) userParlays[p.user_id] = []
    userParlays[p.user_id].push(p)
  }

  let bestUserId = null
  let bestStreak = 0
  let bestIds = []

  for (const [userId, list] of Object.entries(userParlays)) {
    let streak = 0
    let ids = []

    for (const p of list) {
      if (p.is_correct === true) {
        streak++
        ids.push(p.id)
      } else {
        if (streak > bestStreak) {
          bestStreak = streak
          bestUserId = userId
          bestIds = [...ids]
        }
        streak = 0
        ids = []
      }
    }

    if (streak > bestStreak) {
      bestStreak = streak
      bestUserId = userId
      bestIds = [...ids]
    }
  }

  if (!bestUserId || bestStreak === 0) return null
  return { holderId: bestUserId, value: bestStreak, metadata: { parlayIds: bestIds } }
}

async function calcLongestPropStreak() {
  const picks = await fetchAll(
    supabase
      .from('prop_picks')
      .select('id, user_id, is_correct, updated_at, player_props!inner(player_name, market_key, game_id)')
      .eq('status', 'settled')
      .not('is_correct', 'is', null)
      .order('id')
  )

  if (!picks.length) return null

  // Sort by updated_at in JS
  picks.sort((a, b) => new Date(a.updated_at) - new Date(b.updated_at))

  // A LADDER COUNTS ONCE.
  //
  // A slider prop invites stacking several lines on one player in one game
  // — eight "over N" picks on the same quarterback. That is ONE opinion
  // expressed at eight confidence levels, not eight predictions, and
  // counting it eight times made this record a measure of how hard someone
  // laddered rather than how often they were right. The standing record of
  // 130 came substantially from that; one 31-win run elsewhere was 29 legs
  // on a SINGLE player-game.
  //
  // Nick's rule, 2026-10-26: sweep the ladder and it counts as one correct
  // pick. So legs are folded into a unit keyed by player + game + market,
  // and the unit is correct only if EVERY leg of it won — one miss and the
  // whole thing breaks the streak, which is what "sweep" means.
  //
  // Ordered by the LAST leg to settle, so a unit takes its place in the
  // timeline at the moment it actually resolved.
  const unitsByUser = {}
  for (const p of picks) {
    const pp = p.player_props || {}
    const unitKey = `${p.user_id}|${pp.player_name || '?'}|${pp.game_id || '?'}|${pp.market_key || '?'}`
    if (!unitsByUser[unitKey]) {
      unitsByUser[unitKey] = { user_id: p.user_id, ids: [], allCorrect: true, updated_at: p.updated_at }
    }
    const u = unitsByUser[unitKey]
    u.ids.push(p.id)
    if (p.is_correct !== true) u.allCorrect = false
    if (new Date(p.updated_at) > new Date(u.updated_at)) u.updated_at = p.updated_at
  }

  const userPicks = {}
  for (const u of Object.values(unitsByUser)) {
    if (!userPicks[u.user_id]) userPicks[u.user_id] = []
    userPicks[u.user_id].push({ id: u.ids, is_correct: u.allCorrect, updated_at: u.updated_at })
  }
  for (const list of Object.values(userPicks)) {
    list.sort((a, b) => new Date(a.updated_at) - new Date(b.updated_at))
  }

  let bestUserId = null
  let bestStreak = 0
  let bestIds = []

  for (const [userId, list] of Object.entries(userPicks)) {
    let streak = 0
    let ids = []

    for (const p of list) {
      if (p.is_correct === true) {
        streak++
        ids.push(p.id)
      } else {
        if (streak > bestStreak) {
          bestStreak = streak
          bestUserId = userId
          bestIds = [...ids]
        }
        streak = 0
        ids = []
      }
    }

    if (streak > bestStreak) {
      bestStreak = streak
      bestUserId = userId
      bestIds = [...ids]
    }
  }

  if (!bestUserId || bestStreak === 0) return null
  // bestIds holds one entry per UNIT, each an array of that unit's leg ids.
  // Flattened so the stored metadata still points at real prop_picks rows.
  return { holderId: bestUserId, value: bestStreak, metadata: { propPickIds: bestIds.flat() } }
}

async function calcHighestPropPct() {
  const picks = await fetchAll(
    supabase
      .from('prop_picks')
      .select('id, user_id, is_correct')
      .eq('status', 'settled')
      .not('is_correct', 'is', null)
      .order('id')
  )

  if (!picks.length) return null

  const stats = {}
  for (const p of picks) {
    if (!stats[p.user_id]) stats[p.user_id] = { total: 0, correct: 0 }
    stats[p.user_id].total++
    if (p.is_correct) stats[p.user_id].correct++
  }

  let bestUserId = null
  let bestPct = 0

  for (const [userId, s] of Object.entries(stats)) {
    if (s.total < 20) continue
    const pct = s.correct / s.total
    if (pct > bestPct) {
      bestPct = pct
      bestUserId = userId
    }
  }

  if (!bestUserId) return null
  const s = stats[bestUserId]
  return {
    holderId: bestUserId,
    value: Math.round(bestPct * 10000) / 100, // Store as percentage with 2 decimals
    metadata: { correct: s.correct, total: s.total },
  }
}

async function calcLongestSurvivorStreak() {
  // Only count 1-life survivor leagues
  const picks = await fetchAll(
    supabase
      .from('survivor_picks')
      .select('id, user_id, league_id, status, league_weeks(week_number), leagues!inner(settings)')
      .in('status', ['survived', 'pushed', 'eliminated'])
      .order('id')
  )

  if (!picks.length) return null

  // Filter to 1-life leagues only
  const oneLifePicks = picks.filter((p) => {
    const lives = p.leagues?.settings?.lives
    return lives === 1 || lives === undefined || lives === null
  })

  if (!oneLifePicks.length) return null

  // Group by (league_id, user_id), sorted by week_number
  const groups = {}
  for (const p of oneLifePicks) {
    const key = `${p.league_id}::${p.user_id}`
    if (!groups[key]) groups[key] = { leagueId: p.league_id, userId: p.user_id, picks: [] }
    groups[key].picks.push(p)
  }

  let bestUserId = null
  let bestStreak = 0
  let bestLeagueId = null

  for (const group of Object.values(groups)) {
    // Sort by week_number
    group.picks.sort((a, b) => (a.league_weeks?.week_number || 0) - (b.league_weeks?.week_number || 0))

    let streak = 0
    for (const p of group.picks) {
      // A push extends the streak — the user survived the period, which is
      // what the streak counts. Only an elimination ends it.
      if (p.status === 'survived' || p.status === 'pushed') {
        streak++
      } else {
        if (streak > bestStreak) {
          bestStreak = streak
          bestUserId = group.userId
          bestLeagueId = group.leagueId
        }
        streak = 0
      }
    }
    // Check final streak (still alive / winner never eliminated)
    if (streak > bestStreak) {
      bestStreak = streak
      bestUserId = group.userId
      bestLeagueId = group.leagueId
    }
  }

  if (!bestUserId || bestStreak === 0) return null
  return { holderId: bestUserId, value: bestStreak, metadata: { leagueId: bestLeagueId } }
}

async function calcBiggestUnderdogHit() {
  const { data: pick, error } = await supabase
    .from('picks')
    .select('id, user_id, odds_at_pick, reward_points, risk_points')
    .eq('status', 'settled')
    .eq('is_correct', true)
    .gt('odds_at_pick', 0)
    .order('odds_at_pick', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error || !pick) return null
  return { holderId: pick.user_id, value: pick.odds_at_pick, metadata: { pickId: pick.id } }
}

async function calcBiggestParlay() {
  const { data: parlay, error } = await supabase
    .from('parlays')
    .select('id, user_id, combined_multiplier, risk_points, reward_points')
    .eq('status', 'settled')
    .eq('is_correct', true)
    .not('combined_multiplier', 'is', null)
    .order('combined_multiplier', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error || !parlay) return null
  return {
    holderId: parlay.user_id,
    value: Math.round(parlay.combined_multiplier * 100) / 100,
    metadata: { parlayId: parlay.id },
  }
}

async function calcMostParlayLegs() {
  const { data: parlay, error } = await supabase
    .from('parlays')
    .select('id, user_id, leg_count')
    .eq('status', 'settled')
    .eq('is_correct', true)
    .order('leg_count', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error || !parlay) return null
  return {
    holderId: parlay.user_id,
    value: parlay.leg_count,
    metadata: { parlayId: parlay.id },
  }
}

async function calcFewestPicksToTier(tierMinPoints) {
  // Get all settled items across types, ordered chronologically
  const [picks, parlays, props, futures] = await Promise.all([
    fetchAll(supabase.from('picks').select('user_id, points_earned, updated_at').eq('status', 'settled').not('points_earned', 'is', null).order('updated_at')),
    fetchAll(supabase.from('parlays').select('user_id, points_earned, updated_at').eq('status', 'settled').not('points_earned', 'is', null).order('updated_at')),
    fetchAll(supabase.from('prop_picks').select('user_id, points_earned, updated_at').eq('status', 'settled').not('points_earned', 'is', null).order('updated_at')),
    fetchAll(supabase.from('futures_picks').select('user_id, points_earned, updated_at').eq('status', 'settled').not('points_earned', 'is', null).order('updated_at')),
  ])

  const allItems = [...picks, ...parlays, ...props, ...futures]
    .sort((a, b) => new Date(a.updated_at) - new Date(b.updated_at))

  if (!allItems.length) return null

  // Replay each user's items chronologically
  const userState = {} // { cumPoints, count, reached }
  let bestUserId = null
  let bestCount = Infinity

  for (const item of allItems) {
    if (!userState[item.user_id]) {
      userState[item.user_id] = { cumPoints: 0, count: 0, reached: false }
    }
    const state = userState[item.user_id]
    if (state.reached) continue

    state.cumPoints += item.points_earned
    state.count++

    if (state.cumPoints >= tierMinPoints) {
      state.reached = true
      if (state.count < bestCount) {
        bestCount = state.count
        bestUserId = item.user_id
      }
    }
  }

  if (!bestUserId) return null
  return { holderId: bestUserId, value: bestCount, metadata: {} }
}

async function calcBiggestDogLover() {
  const picks = await fetchAll(
    supabase
      .from('picks')
      .select('id, user_id, odds_at_pick')
      .eq('status', 'settled')
      .not('odds_at_pick', 'is', null)
      .order('id')
  )

  if (!picks.length) return null

  const stats = {}
  for (const p of picks) {
    if (!stats[p.user_id]) stats[p.user_id] = { total: 0, dogPicks: 0 }
    stats[p.user_id].total++
    if (p.odds_at_pick > 0) stats[p.user_id].dogPicks++
  }

  let bestUserId = null
  let bestPct = 0

  for (const [userId, s] of Object.entries(stats)) {
    if (s.total < 50) continue
    const pct = s.dogPicks / s.total
    if (pct > bestPct) {
      bestPct = pct
      bestUserId = userId
    }
  }

  if (!bestUserId) return null
  const s = stats[bestUserId]
  return {
    holderId: bestUserId,
    value: Math.round(bestPct * 10000) / 100,
    metadata: { dogPicks: s.dogPicks, total: s.total },
  }
}

async function calcGreatClimb() {
  // Get all snapshots sorted chronologically
  const snapshots = await fetchAll(
    supabase
      .from('leaderboard_rank_snapshots')
      .select('user_id, rank, snapshot_date')
      .eq('scope', 'global')
      .order('snapshot_date', { ascending: true })
  )

  if (!snapshots.length) return null

  // For each user, track the worst rank seen so far as we walk chronologically.
  // The climb is worst_rank_before - current_rank (must be upward movement).
  const userWorstSoFar = {} // user_id -> worst rank seen so far
  let bestUserId = null
  let bestClimb = 0
  let bestWorst = 0
  let bestBest = 0

  for (const s of snapshots) {
    if (!userWorstSoFar[s.user_id]) {
      userWorstSoFar[s.user_id] = s.rank
    } else {
      // Update worst seen so far (higher rank number = worse position)
      if (s.rank > userWorstSoFar[s.user_id]) {
        userWorstSoFar[s.user_id] = s.rank
      }
    }
    // Climb = worst position before now - current position
    const climb = userWorstSoFar[s.user_id] - s.rank
    if (climb > bestClimb) {
      bestClimb = climb
      bestUserId = s.user_id
      bestWorst = userWorstSoFar[s.user_id]
      bestBest = s.rank
    }
  }

  if (!bestUserId || bestClimb === 0) return null
  return {
    holderId: bestUserId,
    value: bestClimb,
    metadata: { worstRank: bestWorst, bestRank: bestBest },
  }
}

async function calcLongestCrownTenure() {
  const snapshots = await fetchAll(
    supabase
      .from('crown_snapshots')
      .select('user_id, snapshot_date')
      .eq('scope', 'global')
      .order('snapshot_date', { ascending: true })
  )

  if (!snapshots.length) return null

  let bestUserId = null
  let bestStreak = 0

  let currentUserId = null
  let currentStreak = 0
  let lastDate = null

  for (const snap of snapshots) {
    const prevDate = lastDate ? new Date(lastDate) : null
    const currDate = new Date(snap.snapshot_date)
    const diffDays = prevDate ? Math.round((currDate - prevDate) / (1000 * 60 * 60 * 24)) : 0

    if (snap.user_id === currentUserId && diffDays === 1) {
      currentStreak++
    } else {
      if (currentStreak > bestStreak) {
        bestStreak = currentStreak
        bestUserId = currentUserId
      }
      currentUserId = snap.user_id
      currentStreak = 1
    }
    lastDate = snap.snapshot_date
  }

  // Check final run
  if (currentStreak > bestStreak) {
    bestStreak = currentStreak
    bestUserId = currentUserId
  }

  if (!bestUserId || bestStreak === 0) return null
  return { holderId: bestUserId, value: bestStreak, metadata: { scope: 'global' } }
}

async function calcBestFuturesHit(sportKey) {
  let query = supabase
    .from('futures_picks')
    .select('id, user_id, odds_at_submission, futures_markets!inner(sport_key)')
    .eq('status', 'settled')
    .eq('is_correct', true)
    .gt('odds_at_submission', 0)
    .order('odds_at_submission', { ascending: false })
    .limit(1)

  if (sportKey) {
    query = query.eq('futures_markets.sport_key', sportKey)
  }

  const { data: pick, error } = await query.maybeSingle()
  if (error || !pick) return null
  return { holderId: pick.user_id, value: pick.odds_at_submission, metadata: { futuresPickId: pick.id } }
}

async function calcHighestOverallWinPct() {
  // Gather all settled items
  const [picksAll, parlaysAll, propsAll, futuresAll] = await Promise.all([
    fetchAll(supabase.from('picks').select('id, user_id, is_correct').eq('status', 'settled').not('is_correct', 'is', null).order('id')),
    fetchAll(supabase.from('parlays').select('id, user_id, is_correct').eq('status', 'settled').not('is_correct', 'is', null).order('id')),
    fetchAll(supabase.from('prop_picks').select('id, user_id, is_correct').eq('status', 'settled').not('is_correct', 'is', null).order('id')),
    // .not('is_correct', 'is', null) on this one too. The other three
    // already exclude pushes; futures did not, so a push there would have
    // counted toward total while never counting as correct — i.e. scored as
    // a loss. There are none today, which is why it has not shown up, but
    // the rule has to match or the record quietly measures two things.
    fetchAll(supabase.from('futures_picks').select('id, user_id, is_correct').eq('status', 'settled').not('is_correct', 'is', null).order('id')),
  ])

  const stats = {}
  for (const item of [...picksAll, ...parlaysAll, ...propsAll, ...futuresAll]) {
    if (!stats[item.user_id]) stats[item.user_id] = { total: 0, correct: 0 }
    stats[item.user_id].total++
    if (item.is_correct) stats[item.user_id].correct++
  }

  let bestUserId = null
  let bestPct = 0

  for (const [userId, s] of Object.entries(stats)) {
    if (s.total < 100) continue
    const pct = s.correct / s.total
    if (pct > bestPct) {
      bestPct = pct
      bestUserId = userId
    }
  }

  if (!bestUserId) return null
  const s = stats[bestUserId]
  return {
    holderId: bestUserId,
    value: Math.round(bestPct * 10000) / 100,
    metadata: { correct: s.correct, total: s.total },
  }
}

// ── Full Recalculation ──────────────────────────────────────────────────────

export async function recalculateAllRecords() {
  logger.info('Starting full record recalculation')

  // Get all sports for per-sport records
  const { data: sports } = await supabase.from('sports').select('key')
  const sportKeys = (sports || []).map((s) => s.key)

  const calculators = [
    { key: 'longest_win_streak', fn: () => calcLongestWinStreak(null) },
    { key: 'longest_parlay_streak', fn: calcLongestParlayStreak },
    { key: 'longest_prop_streak', fn: calcLongestPropStreak },
    { key: 'highest_prop_pct', fn: calcHighestPropPct },
    { key: 'biggest_underdog_hit', fn: calcBiggestUnderdogHit },
    { key: 'biggest_parlay', fn: calcBiggestParlay },
    { key: 'most_parlay_legs', fn: calcMostParlayLegs },
    { key: 'fewest_picks_to_baller', fn: () => calcFewestPicksToTier(100) },
    { key: 'fewest_picks_to_elite', fn: () => calcFewestPicksToTier(500) },
    { key: 'fewest_picks_to_hof', fn: () => calcFewestPicksToTier(1000) },
    { key: 'fewest_picks_to_goat', fn: () => calcFewestPicksToTier(3000) },
    { key: 'biggest_dog_lover', fn: calcBiggestDogLover },
    { key: 'great_climb', fn: calcGreatClimb },
    { key: 'longest_crown_tenure', fn: calcLongestCrownTenure },
    { key: 'best_futures_hit', fn: () => calcBestFuturesHit(null) },
    { key: 'highest_overall_win_pct', fn: calcHighestOverallWinPct },
    { key: 'longest_survivor_streak', fn: calcLongestSurvivorStreak },
  ]

  // Add per-sport calculators
  for (const sportKey of sportKeys) {
    calculators.push({
      key: `longest_win_streak_${sportKey}`,
      fn: () => calcLongestWinStreak(sportKey),
    })
    calculators.push({
      key: `best_futures_hit_${sportKey}`,
      fn: () => calcBestFuturesHit(sportKey),
    })
  }

  let updated = 0
  for (const { key, fn } of calculators) {
    try {
      const result = await fn()
      if (result) {
        // Force-set the correct value during full recalc
        await supabase
          .from('records')
          .update({
            record_holder_id: result.holderId,
            record_value: result.value,
            record_metadata: result.metadata,
            updated_at: new Date().toISOString(),
          })
          .eq('record_key', key)
        // Also refresh metadata on the most recent record_history row for
        // this same key + holder. Otherwise the modal (which reads from
        // record_history) will keep showing stale data even after recalc.
        const { data: latestHistory } = await supabase
          .from('record_history')
          .select('id')
          .eq('record_key', key)
          .eq('new_holder_id', result.holderId)
          .order('broken_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (latestHistory?.id) {
          await supabase
            .from('record_history')
            .update({ metadata: result.metadata })
            .eq('id', latestHistory.id)
        }
        updated++
      } else {
        // Clear records that no longer have a valid result
        await supabase
          .from('records')
          .update({
            record_holder_id: null,
            record_value: null,
            record_metadata: {},
            updated_at: new Date().toISOString(),
          })
          .eq('record_key', key)
      }
    } catch (err) {
      logger.error({ err, key }, 'Record calculator failed')
    }
  }

  logger.info({ updated, total: calculators.length }, 'Record recalculation complete')
  return { updated, total: calculators.length }
}

// ── Real-time Check After Settle ────────────────────────────────────────────

export async function checkRecordAfterSettle(userId, type, data = {}) {
  try {
    const checks = []

    if (type === 'pick') {
      const sportKey = data.sportKey
      checks.push({ key: 'longest_win_streak', fn: () => calcLongestWinStreak(null) })
      if (sportKey) {
        checks.push({ key: `longest_win_streak_${sportKey}`, fn: () => calcLongestWinStreak(sportKey) })
      }
      if (data.isCorrect && data.odds > 0) {
        checks.push({ key: 'biggest_underdog_hit', fn: calcBiggestUnderdogHit })
      }
      checks.push({ key: 'biggest_dog_lover', fn: calcBiggestDogLover })
      checks.push({ key: 'highest_overall_win_pct', fn: calcHighestOverallWinPct })
      checks.push({ key: 'fewest_picks_to_baller', fn: () => calcFewestPicksToTier(100) })
      checks.push({ key: 'fewest_picks_to_elite', fn: () => calcFewestPicksToTier(500) })
      checks.push({ key: 'fewest_picks_to_hof', fn: () => calcFewestPicksToTier(1000) })
      checks.push({ key: 'fewest_picks_to_goat', fn: () => calcFewestPicksToTier(3000) })
    }

    if (type === 'parlay') {
      if (data.isCorrect) {
        checks.push({ key: 'longest_parlay_streak', fn: calcLongestParlayStreak })
        checks.push({ key: 'biggest_parlay', fn: calcBiggestParlay })
        checks.push({ key: 'most_parlay_legs', fn: calcMostParlayLegs })
      }
      checks.push({ key: 'highest_overall_win_pct', fn: calcHighestOverallWinPct })
      checks.push({ key: 'fewest_picks_to_baller', fn: () => calcFewestPicksToTier(100) })
      checks.push({ key: 'fewest_picks_to_elite', fn: () => calcFewestPicksToTier(500) })
      checks.push({ key: 'fewest_picks_to_hof', fn: () => calcFewestPicksToTier(1000) })
      checks.push({ key: 'fewest_picks_to_goat', fn: () => calcFewestPicksToTier(3000) })
    }

    if (type === 'prop') {
      if (data.isCorrect) {
        checks.push({ key: 'longest_prop_streak', fn: calcLongestPropStreak })
      }
      checks.push({ key: 'highest_prop_pct', fn: calcHighestPropPct })
      checks.push({ key: 'highest_overall_win_pct', fn: calcHighestOverallWinPct })
      checks.push({ key: 'fewest_picks_to_baller', fn: () => calcFewestPicksToTier(100) })
      checks.push({ key: 'fewest_picks_to_elite', fn: () => calcFewestPicksToTier(500) })
      checks.push({ key: 'fewest_picks_to_hof', fn: () => calcFewestPicksToTier(1000) })
      checks.push({ key: 'fewest_picks_to_goat', fn: () => calcFewestPicksToTier(3000) })
    }

    if (type === 'survivor') {
      checks.push({ key: 'longest_survivor_streak', fn: calcLongestSurvivorStreak })
    }

    if (type === 'futures') {
      if (data.isCorrect && data.odds > 0) {
        checks.push({ key: 'best_futures_hit', fn: () => calcBestFuturesHit(null) })
        if (data.sportKey) {
          checks.push({ key: `best_futures_hit_${data.sportKey}`, fn: () => calcBestFuturesHit(data.sportKey) })
        }
      }
      checks.push({ key: 'highest_overall_win_pct', fn: calcHighestOverallWinPct })
      checks.push({ key: 'fewest_picks_to_baller', fn: () => calcFewestPicksToTier(100) })
      checks.push({ key: 'fewest_picks_to_elite', fn: () => calcFewestPicksToTier(500) })
      checks.push({ key: 'fewest_picks_to_hof', fn: () => calcFewestPicksToTier(1000) })
      checks.push({ key: 'fewest_picks_to_goat', fn: () => calcFewestPicksToTier(3000) })
    }

    for (const { key, fn } of checks) {
      try {
        const result = await fn()
        if (result) {
          await updateRecord(key, result.holderId, result.value, result.metadata)
        }
      } catch (err) {
        logger.error({ err, key }, 'Real-time record check failed')
      }
    }
  } catch (err) {
    // Never block scoring
    logger.error({ err, userId, type }, 'checkRecordAfterSettle failed')
  }
}

// ── Query functions for API ─────────────────────────────────────────────────

export async function getAllRecords() {
  const { data, error } = await supabase
    .from('records')
    .select('*, users:record_holder_id(id, username, display_name, avatar_url, avatar_emoji, tier, total_points)')
    .order('category')
    .order('record_key')

  if (error) throw error

  // Organize: top-level records with sub-records nested
  const topLevel = []
  const subRecordMap = {}

  for (const record of data || []) {
    if (record.parent_record_key) {
      if (!subRecordMap[record.parent_record_key]) subRecordMap[record.parent_record_key] = []
      subRecordMap[record.parent_record_key].push(record)
    } else {
      topLevel.push(record)
    }
  }

  return topLevel.map((r) => ({
    ...r,
    sub_records: subRecordMap[r.record_key] || [],
  }))
}

export async function getRecordHistory(limit = 50) {
  const { data, error } = await supabase
    .from('record_history')
    .select('*, records(display_name), previous_user:previous_holder_id(username, display_name), new_user:new_holder_id(username, display_name)')
    .order('broken_at', { ascending: false })
    .limit(limit)

  if (error) throw error
  return data || []
}

export async function getRoyaltyData() {
  // Get global #1
  const { data: globalTop } = await supabase
    .from('users')
    .select('id, username, display_name, avatar_url, avatar_emoji, tier, total_points, created_at, x_handle, instagram_handle, title_preference')
    .order('total_points', { ascending: false })
    .limit(1)
    .maybeSingle()


  // Get sport leaders.
  //
  // Preseason and regular season are separate `sports` rows, which is
  // right for scheduling and picks but wrong for the royal table — it
  // seated a second "NFL Preseason" king next to the NFL one. For crowns
  // they're one sport: points from both count toward a single NFL seat.
  // The merged seat carries the PRIMARY key/name, so it reads "NFL".
  const MERGED_SPORTS = { americanfootball_nfl_preseason: 'americanfootball_nfl' }

  const { data: sports } = await supabase.from('sports').select('id, key, name')
  const sportById = new Map((sports || []).map((s) => [s.id, s]))

  // Group sport ids by the key they crown under.
  const groups = new Map()
  for (const sport of sports || []) {
    const primaryKey = MERGED_SPORTS[sport.key] || sport.key
    if (!groups.has(primaryKey)) groups.set(primaryKey, [])
    groups.get(primaryKey).push(sport.id)
  }

  const sportCrowns = []
  for (const [primaryKey, sportIds] of groups) {
    // A merged group can't use .limit(1) — the winner is whoever has the
    // highest COMBINED total, which may be nobody's per-row max.
    const { data: statRows } = await supabase
      .from('user_sport_stats')
      .select('user_id, total_points, users(id, username, display_name, avatar_url, avatar_emoji, tier)')
      .in('sport_id', sportIds)
      .gt('total_points', 0)
      .order('total_points', { ascending: false })

    const totals = new Map()
    for (const row of statRows || []) {
      if (!row.users) continue
      const prev = totals.get(row.user_id)
      totals.set(row.user_id, {
        points: (prev?.points || 0) + (row.total_points || 0),
        users: prev?.users || row.users,
      })
    }

    let top = null
    for (const entry of totals.values()) {
      if (!top || entry.points > top.points) top = entry
    }
    if (!top) continue

    // Name the seat after the primary sport, not whichever row won.
    const primary = (sports || []).find((s) => s.key === primaryKey) || sportById.get(sportIds[0])
    sportCrowns.push({ scope: primary?.name, sportKey: primaryKey, holder: top.users, points: top.points })
  }

  // Props leader
  const { data: propPicks } = await supabase
    .from('prop_picks')
    .select('user_id, points_earned')
    .eq('status', 'settled')
    .not('points_earned', 'is', null)

  const propStats = {}
  for (const p of propPicks || []) {
    propStats[p.user_id] = (propStats[p.user_id] || 0) + p.points_earned
  }
  const propLeaderId = Object.entries(propStats).sort((a, b) => b[1] - a[1])[0]

  let propCrown = null
  if (propLeaderId) {
    const { data: propUser } = await supabase
      .from('users')
      .select('id, username, display_name, avatar_url, avatar_emoji, tier')
      .eq('id', propLeaderId[0])
      .single()
    if (propUser) {
      propCrown = { scope: 'Props', holder: propUser, points: propLeaderId[1] }
    }
  }

  // Parlays leader
  const { data: parlayPicks } = await supabase
    .from('parlays')
    .select('user_id, points_earned')
    .eq('status', 'settled')
    .not('points_earned', 'is', null)

  const parlayStats = {}
  for (const p of parlayPicks || []) {
    parlayStats[p.user_id] = (parlayStats[p.user_id] || 0) + p.points_earned
  }
  const parlayLeaderId = Object.entries(parlayStats).sort((a, b) => b[1] - a[1])[0]

  let parlayCrown = null
  if (parlayLeaderId) {
    const { data: parlayUser } = await supabase
      .from('users')
      .select('id, username, display_name, avatar_url, avatar_emoji, tier')
      .eq('id', parlayLeaderId[0])
      .single()
    if (parlayUser) {
      parlayCrown = { scope: 'Parlays', holder: parlayUser, points: parlayLeaderId[1] }
    }
  }

  return {
    globalCrown: globalTop ? { scope: 'I KNOW BALL', holder: globalTop, points: globalTop.total_points } : null,
    sportCrowns,
    propCrown,
    parlayCrown,
  }
}
