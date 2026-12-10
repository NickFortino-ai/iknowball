import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { supabase } from '../config/supabase.js'
import {
  toggleReaction,
  getReactionsForPick,
  getReactionsForPicks,
  addComment,
  getComments,
  deleteComment,
  updateComment,
  toggleCommentLike,
  toggleFeedReaction,
  getFeedReactionsBatch,
} from '../services/socialService.js'
import { getPronouns } from '../utils/pronouns.js'
import { fetchAll } from '../utils/fetchAll.js'

const router = Router()

// A single non-UUID value in a batch (undefined pick id from a stale client
// cache, JSON-stringified as null, etc.) makes PostgREST reject the whole
// `.in()` query with 400. Filter defensively so one bad id never poisons
// the batch.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const filterUuids = (arr) => (Array.isArray(arr) ? arr.filter((v) => typeof v === 'string' && UUID_RE.test(v)) : [])

const reactionSchema = z.object({
  reaction_type: z.enum(['fire', 'clown', 'goat', 'dead', 'clap', 'ice']),
})

router.post('/picks/:pickId/reactions', requireAuth, validate(reactionSchema), async (req, res) => {
  const result = await toggleReaction(req.user.id, req.params.pickId, req.validated.reaction_type)
  res.json(result)
})

router.get('/picks/:pickId/reactions', requireAuth, async (req, res) => {
  const reactions = await getReactionsForPick(req.params.pickId)
  res.json(reactions)
})

router.get('/picks/reactions/batch', requireAuth, async (req, res) => {
  const pickIds = filterUuids(req.query.pickIds ? req.query.pickIds.split(',') : [])
  const reactions = await getReactionsForPicks(pickIds)
  res.json(reactions)
})

// POST variant — query strings choke once you have ~100 UUIDs (each 36
// chars + comma puts the URL well past most server / proxy limits).
router.post('/picks/reactions/batch', requireAuth, async (req, res) => {
  const pickIds = filterUuids(req.body?.pickIds)
  const reactions = await getReactionsForPicks(pickIds)
  res.json(reactions)
})

const commentSchema = z.object({
  content: z.string().min(1).max(280),
  parent_id: z.string().uuid().nullable().optional(),
})

// Pick comments
router.post('/picks/:pickId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'pick', req.params.pickId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/picks/:pickId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('pick', req.params.pickId, req.user.id)
  res.json(comments)
})

// Parlay comments
router.post('/parlays/:parlayId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'parlay', req.params.parlayId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/parlays/:parlayId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('parlay', req.params.parlayId, req.user.id)
  res.json(comments)
})

// Prop pick comments
router.post('/props/:propPickId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'prop', req.params.propPickId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/props/:propPickId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('prop', req.params.propPickId, req.user.id)
  res.json(comments)
})

// Streak event comments
router.post('/streak-events/:streakEventId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'streak_event', req.params.streakEventId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/streak-events/:streakEventId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('streak_event', req.params.streakEventId, req.user.id)
  res.json(comments)
})

// Record history comments
router.post('/records/:recordId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'record_history', req.params.recordId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/records/:recordId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('record_history', req.params.recordId, req.user.id)
  res.json(comments)
})

// Hot take comments
router.post('/hot-takes/:hotTakeId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'hot_take', req.params.hotTakeId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/hot-takes/:hotTakeId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('hot_take', req.params.hotTakeId, req.user.id)
  res.json(comments)
})

// Hot take reminder comments
router.post('/hot-take-reminders/:reminderId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'hot_take_reminder', req.params.reminderId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/hot-take-reminders/:reminderId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('hot_take_reminder', req.params.reminderId, req.user.id)
  res.json(comments)
})

// Futures pick comments
router.post('/futures/:pickId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'futures_pick', req.params.pickId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/futures/:pickId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('futures_pick', req.params.pickId, req.user.id)
  res.json(comments)
})

// Head-to-head comments
router.post('/head-to-head/:pickId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'head_to_head', req.params.pickId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/head-to-head/:pickId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('head_to_head', req.params.pickId, req.user.id)
  res.json(comments)
})

// League win comments — the trophy cards on the Hub feed celebrating
// a user winning a league / survivor pool / bracket.
router.post('/league-wins/:winId/comments', requireAuth, validate(commentSchema), async (req, res) => {
  const comment = await addComment(req.user.id, 'league_win', req.params.winId, req.validated.content, req.validated.parent_id)
  res.status(201).json(comment)
})

router.get('/league-wins/:winId/comments', requireAuth, async (req, res) => {
  const comments = await getComments('league_win', req.params.winId, req.user.id)
  res.json(comments)
})

// Delete comment (generic — works for any target type)
// Edit your own comment. Shares commentSchema's 1-280 char bound with the
// create path, minus parent_id — an edit cannot re-parent a comment, which
// would move it to a different thread.
const editCommentSchema = z.object({
  content: z.string().min(1).max(280),
})

router.patch('/comments/:commentId', requireAuth, validate(editCommentSchema), async (req, res) => {
  try {
    const comment = await updateComment(req.user.id, req.params.commentId, req.validated.content)
    res.json(comment)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  }
})

router.delete('/comments/:commentId', requireAuth, async (req, res) => {
  await deleteComment(req.user.id, req.params.commentId)
  res.status(204).end()
})

// Comment likes
router.post('/comments/:commentId/like', requireAuth, async (req, res) => {
  const result = await toggleCommentLike(req.user.id, req.params.commentId)
  res.json(result)
})

// Feed reactions
const feedReactionSchema = z.object({
  target_type: z.enum(['pick', 'parlay', 'streak_event', 'record_history', 'hot_take', 'hot_take_reminder', 'futures_pick', 'league_win']),
  target_id: z.string().uuid(),
  reaction_type: z.enum(['fire', 'clown', 'goat', 'clap']),
})

router.post('/feed/reactions', requireAuth, validate(feedReactionSchema), async (req, res) => {
  const { target_type, target_id, reaction_type } = req.validated
  const result = await toggleFeedReaction(req.user.id, target_type, target_id, reaction_type)
  res.json(result)
})

// Same defensive filter as picks/reactions/batch: drop items whose
// target_id isn't a well-formed UUID before they hit PostgREST.
const filterFeedItems = (arr) =>
  Array.isArray(arr)
    ? arr.filter(
        (i) =>
          i &&
          typeof i.target_type === 'string' &&
          i.target_type.length > 0 &&
          typeof i.target_id === 'string' &&
          UUID_RE.test(i.target_id)
      )
    : []

router.get('/feed/reactions/batch', requireAuth, async (req, res) => {
  let items = []
  try {
    items = JSON.parse(req.query.items || '[]')
  } catch (_) { /* ignore parse errors */ }
  const reactions = await getFeedReactionsBatch(filterFeedItems(items))
  res.json(reactions)
})

router.post('/feed/reactions/batch', requireAuth, async (req, res) => {
  const reactions = await getFeedReactionsBatch(filterFeedItems(req.body?.items))
  res.json(reactions)
})

// Streak detail
router.get('/streaks/:streakId', requireAuth, async (req, res) => {
  const { streakId } = req.params

  // 1. Fetch the streak event
  const { data: streakEvent, error } = await supabase
    .from('streak_events')
    .select('id, user_id, sport_id, streak_length, created_at, sports(key, name)')
    .eq('id', streakId)
    .single()

  if (error || !streakEvent) {
    return res.status(404).json({ error: 'Streak not found' })
  }

  // 2. Get current streak for this user+sport
  const { data: stats } = await supabase
    .from('user_sport_stats')
    .select('current_streak')
    .eq('user_id', streakEvent.user_id)
    .eq('sport_id', streakEvent.sport_id)
    .single()

  const currentStreak = stats?.current_streak || 0
  const isActive = currentStreak >= streakEvent.streak_length

  // 3. Reconstruct the streak from settled history.
  //    The current_streak counter on user_sport_stats is bumped by BOTH
  //    straight picks (scoringService) AND prop picks (propService), so a
  //    13-win NBA streak is typically a mix of picks + props. Walking the
  //    picks table alone could never find 13 in a row → empty modal.
  //    Now we merge both into a single timeline sorted by updated_at.
  let straightPicks = []
  let propPicks = []
  try {
    [straightPicks, propPicks] = await Promise.all([
      fetchAll(
        supabase
          .from('picks')
          .select('id, picked_team, is_correct, odds_at_pick, points_earned, updated_at, games!inner(home_team, away_team, starts_at, sport_id, sports(name))')
          .eq('user_id', streakEvent.user_id)
          .eq('status', 'settled')
          .eq('games.sport_id', streakEvent.sport_id)
          .order('updated_at', { ascending: false })
      ),
      fetchAll(
        supabase
          .from('prop_picks')
          .select('id, picked_side, is_correct, odds_at_submission, points_earned, chosen_line, updated_at, player_props!inner(player_name, market_key, line, sport_id)')
          .eq('user_id', streakEvent.user_id)
          .eq('status', 'settled')
          .eq('player_props.sport_id', streakEvent.sport_id)
          .order('updated_at', { ascending: false })
      ),
    ])
  } catch (err) {
    console.error('Failed to fetch streak history:', err)
  }

  const sportPicks = [
    ...straightPicks.map((p) => ({ ...p, type: 'pick' })),
    ...propPicks.map((p) => ({ ...p, type: 'prop' })),
  ].sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))

  // Find consecutive winning runs (pushes — is_correct === null — are skipped, not streak-breaking)
  let streakPicks = []
  if (isActive) {
    // Active streak: consecutive wins from the top (skip pushes)
    for (const p of sportPicks) {
      if (p.is_correct === true) streakPicks.push(p)
      else if (p.is_correct === false) break
      // is_correct === null (push) — skip without breaking
    }
  } else {
    // Inactive streak: skip any recent wins/losses until we find the run
    // that matches this streak's length. Walk through and collect winning runs.
    let currentRun = []
    for (const p of sportPicks) {
      if (p.is_correct === true) {
        currentRun.push(p)
      } else if (p.is_correct === false) {
        if (currentRun.length >= streakEvent.streak_length) {
          streakPicks = currentRun.slice(0, streakEvent.streak_length)
          break
        }
        currentRun = []
      }
      // is_correct === null (push) — skip without breaking
    }
    // Check the last run if we didn't break
    if (streakPicks.length === 0 && currentRun.length >= streakEvent.streak_length) {
      streakPicks = currentRun.slice(0, streakEvent.streak_length)
    }
    // LAST RESORT: the longest run we can actually find, even if it is
    // shorter than the recorded streak.
    //
    // A streak_event is a historical fact; this reconstruction reads the
    // CURRENT state of those picks, and the two drift. A result correction,
    // a pick pushed after the fact, a row deleted — any of them shortens
    // what is reconstructable. daluz's 18-win NFL streak could only be
    // walked back to 17, so every branch above missed and the modal opened
    // with a header and nothing under it.
    //
    // Showing 17 of 18 is honest and useful; showing none is neither. The
    // header still reports the recorded length, so nothing is overstated.
    if (streakPicks.length === 0) {
      let best = []
      let run = []
      for (const p of sportPicks) {
        if (p.is_correct === true) {
          run.push(p)
          if (run.length > best.length) best = [...run]
        } else if (p.is_correct === false) {
          run = []
        }
      }
      streakPicks = best.slice(0, streakEvent.streak_length)
    }
    // Fallback: if no exact match, take the first run >= streak_length
    if (streakPicks.length === 0) {
      currentRun = []
      for (const p of sportPicks) {
        if (p.is_correct === true) {
          currentRun.push(p)
          if (currentRun.length === streakEvent.streak_length) {
            streakPicks = currentRun
            break
          }
        } else if (p.is_correct === false) {
          currentRun = []
        }
        // is_correct === null (push) — skip without breaking
      }
    }
  }

  // Reverse so oldest pick is first (chronological order)
  const orderedPicks = streakPicks.reverse()

  res.json({
    streakEvent,
    currentStreak: isActive ? currentStreak : streakEvent.streak_length,
    isActive,
    picks: orderedPicks,
  })
})

// Head-to-head rivalry history
router.get('/head-to-head/:userAId/:userBId', requireAuth, async (req, res) => {
  const { userAId, userBId } = req.params

  // 1. Fetch both users' profiles
  const { data: users, error: usersError } = await supabase
    .from('users')
    .select('id, username, display_name, avatar_url, avatar_emoji, title_preference, total_points')
    .in('id', [userAId, userBId])

  if (usersError || !users || users.length < 2) {
    return res.status(404).json({ error: 'One or both users not found' })
  }

  const userA = users.find(u => u.id === userAId)
  const userB = users.find(u => u.id === userBId)

  // 2. Find shared game_ids — lightweight per-user queries to avoid row limits
  const [picksAResult, picksBResult] = await Promise.all([
    supabase.from('picks').select('game_id, picked_team').eq('user_id', userAId).eq('status', 'settled').limit(5000),
    supabase.from('picks').select('game_id, picked_team').eq('user_id', userBId).eq('status', 'settled').limit(5000),
  ])

  const picksAByGame = {}
  for (const p of picksAResult.data || []) {
    if (p.game_id) picksAByGame[p.game_id] = p.picked_team
  }

  // Find game_ids where both picked opposite sides
  const sharedGameIds = []
  for (const p of picksBResult.data || []) {
    if (p.game_id && picksAByGame[p.game_id] && picksAByGame[p.game_id] !== p.picked_team) {
      sharedGameIds.push(p.game_id)
    }
  }

  const games = []
  let userAWins = 0
  let userBWins = 0
  let ties = 0

  if (sharedGameIds.length > 0) {
    // 3. Fetch full pick details only for shared games
    const { data: sharedPicks } = await supabase
      .from('picks')
      .select('id, user_id, game_id, picked_team, is_correct, points_earned, risk_points, updated_at, games(home_team, away_team, starts_at, sports(name))')
      .in('user_id', [userAId, userBId])
      .in('game_id', sharedGameIds)
      .eq('status', 'settled')

    const picksByGame = {}
    for (const pick of sharedPicks || []) {
      if (!pick.game_id) continue
      if (!picksByGame[pick.game_id]) picksByGame[pick.game_id] = {}
      picksByGame[pick.game_id][pick.user_id] = pick
    }

    for (const [gameId, userPicks] of Object.entries(picksByGame)) {
      const pickA = userPicks[userAId]
      const pickB = userPicks[userBId]
      if (!pickA || !pickB) continue

      let winnerId = null
      if (pickA.is_correct && !pickB.is_correct) {
        userAWins++
        winnerId = userAId
      } else if (pickB.is_correct && !pickA.is_correct) {
        userBWins++
        winnerId = userBId
      } else {
        ties++
      }

      games.push({
        game_id: gameId,
        home_team: pickA.games?.home_team,
        away_team: pickA.games?.away_team,
        sport_name: pickA.games?.sports?.name,
        date: pickA.games?.starts_at,
        winner_id: winnerId,
        userA_team: pickA.picked_team === 'home' ? pickA.games?.home_team : pickA.games?.away_team,
        userB_team: pickB.picked_team === 'home' ? pickB.games?.home_team : pickB.games?.away_team,
        userA_correct: pickA.is_correct,
        userB_correct: pickB.is_correct,
      })
    }
  }

  // Sort most recent first
  games.sort((a, b) => new Date(b.date) - new Date(a.date))

  // 4. Generate rivalry narrative
  const narrative = generateRivalryNarrative(userA, userB, userAWins, userBWins, ties, games)

  res.json({
    userA: { id: userA.id, username: userA.username, display_name: userA.display_name, avatar_url: userA.avatar_url, avatar_emoji: userA.avatar_emoji },
    userB: { id: userB.id, username: userB.username, display_name: userB.display_name, avatar_url: userB.avatar_url, avatar_emoji: userB.avatar_emoji },
    userAWins,
    userBWins,
    ties,
    games,
    narrative,
  })
})

function generateRivalryNarrative(userA, userB, userAWins, userBWins, ties, games) {
  const total = userAWins + userBWins + ties
  if (total === 0) return 'No head-to-head history yet.'

  const nameA = userA.display_name || userA.username
  const nameB = userB.display_name || userB.username

  // Determine leader/trailer
  const aLeads = userAWins > userBWins
  const tied = userAWins === userBWins
  const leader = aLeads ? userA : userB
  const trailer = aLeads ? userB : userA
  const leaderName = leader.display_name || leader.username
  const trailerName = trailer.display_name || trailer.username
  const leaderWins = Math.max(userAWins, userBWins)
  const trailerWins = Math.min(userAWins, userBWins)
  const winPct = total > 0 ? leaderWins / total : 0
  const pronouns = getPronouns(leader.title_preference)

  // Compute streaks from most recent games
  let leaderStreak = 0
  let trailerStreak = 0
  const leaderId = aLeads ? userA.id : userB.id
  const trailerId = aLeads ? userB.id : userA.id
  for (const g of games) {
    if (g.winner_id === leaderId) {
      if (trailerStreak > 0) break
      leaderStreak++
    } else if (g.winner_id === trailerId) {
      if (leaderStreak > 0) break
      trailerStreak++
    } else {
      break
    }
  }

  // Leaderboard positions
  const leaderRank = leader.total_points || 0
  const trailerRank = trailer.total_points || 0

  // New rivalry
  if (total < 3) {
    const templates = [
      'This rivalry is just getting started.',
      `Only ${total} matchup${total > 1 ? 's' : ''} in, but this one's heating up.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Tied
  if (tied) {
    const templates = [
      `Dead even at ${userAWins}-${userBWins}.`,
      `This rivalry is as close as it gets — tied ${userAWins}-${userBWins}.`,
      `Neither one can pull away — locked at ${userAWins}-${userBWins}.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Dominant (70%+ win rate, 5+ games)
  if (winPct >= 0.7 && total >= 5) {
    const templates = [
      `${leaderName} owns this rivalry.`,
      `${leaderName} has ${pronouns.possessive} way with ${trailerName} at ${leaderWins}-${trailerWins}.`,
      `It's been all ${leaderName} — ${leaderWins}-${trailerWins} and counting.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Streak (3+ consecutive wins by either)
  if (leaderStreak >= 3) {
    const templates = [
      `${leaderName} has won the last ${leaderStreak} head-to-head matchups.`,
      `${leaderName} is on a tear — ${leaderStreak} straight over ${trailerName}.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Comeback (trailer won last 2+ while trailing overall)
  if (trailerStreak >= 2) {
    const templates = [
      `${trailerName} is closing the gap, winning the last ${trailerStreak}.`,
      `Momentum has shifted — ${trailerName} has taken the last ${trailerStreak}.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Leaderboard upset (h2h leader trails on leaderboard)
  if (leaderRank < trailerRank) {
    const templates = [
      `${leaderName} may sit lower on the leaderboard, but ${pronouns.subject} has ${trailerName}'s number.`,
      `Don't let the standings fool you — ${leaderName} leads this rivalry ${leaderWins}-${trailerWins}.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Close (1-game difference)
  if (leaderWins - trailerWins === 1) {
    const templates = [
      `Separated by a single game at ${leaderWins}-${trailerWins}.`,
      `${leaderName} holds the slimmest of edges at ${leaderWins}-${trailerWins}.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // Lots of history (15+ games)
  if (total >= 15) {
    const templates = [
      `These two have been at it — ${total} matchups and counting.`,
      `${total} games deep into this rivalry.`,
    ]
    return templates[Math.floor(Math.random() * templates.length)]
  }

  // General competitive
  const templates = [
    `${leaderName} leads ${leaderWins}-${trailerWins}, but ${trailerName} won't go away.`,
    `A competitive rivalry — ${leaderName} edges ${trailerName} ${leaderWins}-${trailerWins}.`,
  ]
  return templates[Math.floor(Math.random() * templates.length)]
}

export default router
