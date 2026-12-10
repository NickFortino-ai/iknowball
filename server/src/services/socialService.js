import { supabase } from '../config/supabase.js'
import { createNotification } from './notificationService.js'
import { checkUserMuted, checkContent } from './contentFilterService.js'
import { fetchAll } from '../utils/fetchAll.js'

export async function assertConnected(actorId, ownerId) {
  // Allow self-interactions
  if (actorId === ownerId) return

  const user_id_1 = actorId < ownerId ? actorId : ownerId
  const user_id_2 = actorId < ownerId ? ownerId : actorId

  const { data } = await supabase
    .from('connections')
    .select('id')
    .eq('user_id_1', user_id_1)
    .eq('user_id_2', user_id_2)
    .eq('status', 'connected')
    .single()

  if (!data) {
    const err = new Error('You must be connected to this user')
    err.status = 403
    throw err
  }
}

// Friendly singular noun for reaction notifications. "Reacted to your X"
// reads better with "post" / "prediction" than the raw target_type string
// (which would yield "futures pick" etc.). For settled `pick` rows we
// fetch the row and match the same classification the feed uses, so the
// notification reflects what the actor actually saw — e.g. "reacted to
// your underdog hit" instead of "your prediction" when the feed item
// was an underdog-hit card.
async function reactionTargetLabel(targetType, targetId) {
  switch (targetType) {
    case 'hot_take':
      return 'post'
    case 'parlay': {
      try {
        const { data: parlay } = await supabase
          .from('parlays')
          .select('status, is_correct, leg_count, parlay_legs(status)')
          .eq('id', targetId)
          .single()
        if (!parlay) return 'parlay'
        // Match connectionService: bad beat = 1 lost leg, all others won, 6+ legs.
        // Raised from 5 on 2026-12-06. If you change it, change it there too —
        // a mismatch labels a notification "bad beat" for a parlay the feed
        // renders as an ordinary loss.
        const lostLegs = (parlay.parlay_legs || []).filter((l) => l.status === 'lost').length
        const wonLegs = (parlay.parlay_legs || []).filter((l) => l.status === 'won').length
        if (lostLegs === 1 && wonLegs === (parlay.leg_count || 0) - 1 && (parlay.leg_count || 0) >= 6) {
          return 'bad beat'
        }
        if (parlay.is_correct === true) return 'winning parlay'
        return 'parlay'
      } catch {
        return 'parlay'
      }
    }
    case 'prop':
    case 'futures_pick':
    case 'head_to_head':
      return 'prediction'
    case 'streak_event':
    case 'record_history':
      return 'achievement'
    case 'pick': {
      try {
        const { data: pick } = await supabase
          .from('picks')
          .select('status, is_correct, odds_at_pick, multiplier')
          .eq('id', targetId)
          .single()
        if (!pick) return 'pick'
        // Mirror connectionService.js feed-type logic: multiplier first,
        // then underdog. Use the stricter +250 threshold since reactions
        // can come from either squad or IKB-wide feed.
        if (pick.multiplier >= 3 && pick.is_correct) return 'big multiplier hit'
        if (pick.multiplier >= 3 && pick.is_correct === false) return 'multiplier miss'
        if (pick.is_correct && (pick.odds_at_pick || 0) >= 250) return 'underdog hit'
        if (pick.is_correct === true) return 'winning pick'
        if (pick.is_correct === false) return 'pick'
        return 'prediction' // pending / not yet settled
      } catch {
        return 'prediction'
      }
    }
    default:
      return 'post'
  }
}

// Maps a feed target onto the id keys the client's notification router reads
// to open a detail modal. Without an entry here a notification falls through
// to a generic /hub deep-link, which drops the user on the Hub instead of the
// thing they tapped.
//
// hot_take_reminder resolves to its PARENT hot take — a reminder card is a
// resurfaced post, and the client already opens HotTakeDetailModal off
// metadata.hotTakeId. Filling it in here means already-shipped builds start
// deep-linking correctly with no client change.
async function targetNotificationIds(targetType, targetId) {
  switch (targetType) {
    case 'pick': return { pickId: targetId }
    case 'parlay': return { parlayId: targetId }
    case 'prop': return { propPickId: targetId }
    case 'hot_take': return { hotTakeId: targetId }
    case 'hot_take_reminder': {
      const { data } = await supabase
        .from('hot_take_reminders')
        .select('hot_take_id')
        .eq('id', targetId)
        .maybeSingle()
      return data?.hot_take_id ? { hotTakeId: data.hot_take_id } : {}
    }
    default: return {}
  }
}

async function getTargetOwner(targetType, targetId) {
  const TABLE_MAP = {
    pick: 'picks',
    parlay: 'parlays',
    prop: 'prop_picks',
    streak_event: 'streak_events',
    record_history: 'record_history',
    hot_take: 'hot_takes',
    head_to_head: 'picks',
    hot_take_reminder: 'hot_take_reminders',
    futures_pick: 'futures_picks',
  }
  const OWNER_COL = {
    pick: 'user_id',
    parlay: 'user_id',
    prop: 'user_id',
    streak_event: 'user_id',
    record_history: 'new_holder_id',
    hot_take: 'user_id',
    head_to_head: 'user_id',
    hot_take_reminder: 'reminder_user_id',
    futures_pick: 'user_id',
  }

  // H2H items have composite IDs like "h2h-..." that aren't real DB UUIDs
  if (targetType === 'head_to_head' && typeof targetId === 'string' && targetId.startsWith('h2h-')) {
    return null
  }

  // A grouped futures card belongs to a MARKET, which has no single owner —
  // every correct caller shares it. Return null so the reaction records
  // normally but nobody gets a "someone reacted to your pick" notification
  // that would be wrong for all but one of them.
  if (targetType === 'futures_group') return null

  const table = TABLE_MAP[targetType]
  const ownerCol = OWNER_COL[targetType]
  if (!table) {
    const err = new Error(`Unknown target type: ${targetType}`)
    err.status = 400
    throw err
  }

  const { data } = await supabase
    .from(table)
    .select(ownerCol)
    .eq('id', targetId)
    .single()

  if (!data) {
    const err = new Error(`${targetType} not found`)
    err.status = 404
    throw err
  }
  return data[ownerCol]
}

const NOTIFICATION_LABELS = { pick: 'pick', parlay: 'parlay', prop: 'prop pick', streak_event: 'streak', record_history: 'record', hot_take: 'post', head_to_head: 'head-to-head', hot_take_reminder: 'post', futures_pick: 'futures pick' }

export async function toggleReaction(userId, pickId, reactionType) {
  // Unified: use feed_reactions with target_type='pick'
  return toggleFeedReaction(userId, 'pick', pickId, reactionType)
}

export async function getReactionsForPick(pickId) {
  const { data, error } = await supabase
    .from('feed_reactions')
    .select('reaction_type, user_id, users(username)')
    .eq('target_type', 'pick')
    .eq('target_id', pickId)

  if (error) throw error

  const grouped = {}
  for (const row of data || []) {
    if (!grouped[row.reaction_type]) {
      grouped[row.reaction_type] = { type: row.reaction_type, count: 0, users: [] }
    }
    grouped[row.reaction_type].count++
    grouped[row.reaction_type].users.push({
      userId: row.user_id,
      username: row.users.username,
    })
  }
  return Object.values(grouped)
}

// PostgREST puts .in() values in the QUERY STRING, so a long id list
// becomes a very long URL. At ~500 pick ids that URL hit 19,314 characters
// and undici rejected the request outright with UND_ERR_HEADERS_OVERFLOW
// ("HTTP headers exceeded server limits (typically 16KB)"), so the whole
// batch failed and no reactions rendered on the feed.
//
// The POST route above already solved this for the CLIENT -> server hop.
// This is the server -> PostgREST hop, which .in() rebuilds as a URL
// regardless of how the ids arrived. 100 uuids is ~3.7 KB of query string,
// comfortably inside the limit with room for the rest of the request.
const REACTION_ID_CHUNK = 100

export async function getReactionsForPicks(pickIds) {
  if (!pickIds.length) return {}

  // De-dupe BEFORE chunking. A single .in() collapses repeated ids in SQL,
  // but a duplicate split across two chunks returns the same reaction row
  // twice and double-counts it — verified turning a count of 1 into 2 with
  // the same user listed twice. Callers do pass repeats (the same pick can
  // appear more than once in a feed payload).
  const uniqueIds = [...new Set(pickIds)]

  const chunks = []
  for (let i = 0; i < uniqueIds.length; i += REACTION_ID_CHUNK) {
    chunks.push(uniqueIds.slice(i, i + REACTION_ID_CHUNK))
  }

  const responses = await Promise.all(chunks.map((chunk) =>
    supabase
      .from('feed_reactions')
      .select('target_id, reaction_type, user_id, users(username)')
      .eq('target_type', 'pick')
      .in('target_id', chunk)
  ))

  const data = []
  for (const res of responses) {
    if (res.error) throw res.error
    data.push(...(res.data || []))
  }

  const result = {}
  for (const row of data || []) {
    if (!result[row.target_id]) result[row.target_id] = {}
    if (!result[row.target_id][row.reaction_type]) {
      result[row.target_id][row.reaction_type] = { type: row.reaction_type, count: 0, users: [] }
    }
    result[row.target_id][row.reaction_type].count++
    result[row.target_id][row.reaction_type].users.push({
      userId: row.user_id,
      username: row.users.username,
    })
  }

  // Convert inner objects to arrays
  const mapped = {}
  for (const pickId of Object.keys(result)) {
    mapped[pickId] = Object.values(result[pickId])
  }
  return mapped
}

export async function addComment(userId, targetType, targetId, content, parentId = null) {
  // Check if user is muted
  if (await checkUserMuted(userId)) {
    const err = new Error('Your posting privileges have been suspended')
    err.status = 403
    throw err
  }

  // Check content against banned words
  const filterResult = await checkContent(content)
  if (filterResult.blocked) {
    const err = new Error('Your comment contains inappropriate language. Please revise and try again.')
    err.status = 400
    throw err
  }

  const ownerId = await getTargetOwner(targetType, targetId)

  const insertData = { target_type: targetType, target_id: targetId, user_id: userId, content }
  if (parentId) insertData.parent_id = parentId

  const { data, error } = await supabase
    .from('comments')
    .insert(insertData)
    .select('id, content, created_at, edited_at, user_id, parent_id, users(username, avatar_url, avatar_emoji)')
    .single()

  if (error) throw error

  // Determine who to notify
  let notifyUserId = ownerId
  if (parentId) {
    // Reply — notify the parent comment's author instead
    const { data: parentComment } = await supabase
      .from('comments')
      .select('user_id')
      .eq('id', parentId)
      .single()
    if (parentComment) notifyUserId = parentComment.user_id
  }

  if (notifyUserId && userId !== notifyUserId) {
    try {
      let label = NOTIFICATION_LABELS[targetType]
      // For hot_takes, use the actual post_type (post, prediction, poll)
      if (targetType === 'hot_take') {
        const { data: ht } = await supabase.from('hot_takes').select('post_type').eq('id', targetId).single()
        if (ht?.post_type === 'prediction') label = 'prediction'
        else if (ht?.post_type === 'poll') label = 'poll'
      }
      const username = data.users?.username || 'Someone'
      const metadata = {
        actorId: userId,
        targetType,
        targetId,
        ...(await targetNotificationIds(targetType, targetId)),
      }
      const message = parentId
        ? `${username} replied to your comment`
        : `${username} commented on your ${label}`
      await createNotification(notifyUserId, 'comment', message, metadata)
    } catch (_) { /* notification is best-effort */ }
  }

  // @mentions. Parsed from the text server-side rather than taking a list of
  // ids from the client, so it works on every client including native app
  // builds that predate the compose-time autocomplete.
  //
  // Before this, typing "@someone" in a comment was plain text: no highlight,
  // no autocomplete, and — the part that actually mattered — the person named
  // was never told. League threads have had mentions for a while, so the app
  // taught people the gesture works and then silently dropped it here.
  try {
    // The @ must start a word. Without the (^|\s) guard, "nick@example.com"
    // parses as a mention of "example" and notifies whoever holds that name.
    const names = [...new Set(
      [...content.matchAll(/(?:^|\s)@([A-Za-z0-9_]{2,30})/g)].map((m) => m[1].toLowerCase()),
    )].slice(0, 5) // cap: a comment naming 20 people is spam, not conversation

    if (names.length) {
      // Case-insensitive, one lookup per name. Usernames are stored with
      // their original casing and .in() would be case-sensitive.
      const found = []
      for (const name of names) {
        const { data: u } = await supabase
          .from('users')
          .select('id, username')
          .ilike('username', name)
          .maybeSingle()
        if (u) found.push(u)
      }

      const username = data.users?.username || 'Someone'
      const metadata = {
        actorId: userId,
        targetType,
        targetId,
        ...(await targetNotificationIds(targetType, targetId)),
      }
      for (const u of found) {
        // Don't notify yourself, and don't double-notify the person who
        // already got the comment/reply notification above.
        if (u.id === userId || u.id === notifyUserId) continue
        await createNotification(
          u.id,
          'comment_mention',
          `${username} mentioned you in a comment`,
          metadata,
        )
      }
    }
  } catch (_) { /* best-effort, same as above */ }

  return data
}

export async function getComments(targetType, targetId, requestingUserId = null) {
  // A hot take's thread also includes comments left on any reminder card
  // that resurfaced it. Those are stored under target_type
  // 'hot_take_reminder' keyed by the REMINDER's id, so matching the hot
  // take's id alone hid them — a user could get "X commented on your post",
  // open the post, and find no such comment.
  const targetTypes = [targetType]
  const targetIds = [targetId]
  if (targetType === 'hot_take') {
    const reminders = await fetchAll(
      supabase
        .from('hot_take_reminders')
        .select('id')
        .eq('hot_take_id', targetId)
        .order('id', { ascending: true })
    )
    if (reminders.length) {
      targetTypes.push('hot_take_reminder')
      for (const r of reminders) targetIds.push(r.id)
    }
  }

  // fetchAll: a viral post's comment thread can exceed 1000; without
  // this the tail silently disappears and the like-count fetch below
  // would also miss likes on comments past the cap.
  // The type/id pairs can't cross-match — every id here is a distinct UUID
  // from a different table, so no comment satisfies the wrong combination.
  const comments = await fetchAll(
    supabase
      .from('comments')
      .select('id, content, created_at, edited_at, user_id, target_type, target_id, parent_id, users(username, avatar_url, avatar_emoji)')
      .in('target_type', targetTypes)
      .in('target_id', targetIds)
      .order('created_at', { ascending: true })
  )
  if (!comments.length) return comments

  // Batch-fetch like counts. fetchAll same reasoning — viral thread's
  // aggregate likes across all comments can top 1000.
  const commentIds = comments.map((c) => c.id)
  const likeCounts = await fetchAll(
    supabase
      .from('comment_likes')
      .select('comment_id, id')
      .in('comment_id', commentIds)
      .order('id')
  )

  const likeCountMap = {}
  for (const row of likeCounts) {
    likeCountMap[row.comment_id] = (likeCountMap[row.comment_id] || 0) + 1
  }

  // Fetch user's own likes if requesting user provided.
  // fetchAll for the same reason as above — a mega-thread where the
  // user liked >1000 comments would truncate their like state.
  const userLikeSet = new Set()
  if (requestingUserId) {
    const userLikes = await fetchAll(
      supabase
        .from('comment_likes')
        .select('comment_id, id')
        .in('comment_id', commentIds)
        .eq('user_id', requestingUserId)
        .order('id')
    )
    for (const row of userLikes) {
      userLikeSet.add(row.comment_id)
    }
  }

  return comments.map((c) => ({
    ...c,
    like_count: likeCountMap[c.id] || 0,
    has_liked: userLikeSet.has(c.id),
  }))
}

export async function toggleCommentLike(userId, commentId) {
  const { data: existing } = await supabase
    .from('comment_likes')
    .select('id')
    .eq('comment_id', commentId)
    .eq('user_id', userId)
    .single()

  if (existing) {
    await supabase.from('comment_likes').delete().eq('id', existing.id)
    return { toggled: 'off' }
  }

  await supabase.from('comment_likes').insert({ comment_id: commentId, user_id: userId })
  return { toggled: 'on' }
}

export async function updateComment(userId, commentId, content) {
  const { data: comment } = await supabase
    .from('comments')
    .select('id, user_id, content')
    .eq('id', commentId)
    .single()

  if (!comment) {
    const err = new Error('Comment not found')
    err.status = 404
    throw err
  }

  // Authors only. Note this is deliberately stricter than moderation: an
  // admin can DELETE a reported comment (see admin.js) but nobody can
  // rewrite someone else's words.
  if (comment.user_id !== userId) {
    const err = new Error('You can only edit your own comments')
    err.status = 403
    throw err
  }

  const next = String(content ?? '').trim()
  if (!next) {
    const err = new Error('Comment cannot be empty')
    err.status = 400
    throw err
  }

  // Unchanged text is a no-op rather than an error — the Save button is
  // allowed to be pressed twice — and it must NOT stamp edited_at, or
  // opening the editor and saving would mark an unmodified comment edited.
  if (next === comment.content) return comment

  // Same filter the create path runs. Skipping it here would make editing a
  // way to get blocked language in: post something clean, then edit it.
  const filterResult = await checkContent(next)
  if (filterResult.blocked) {
    const err = new Error('Your comment contains inappropriate language. Please revise and try again.')
    err.status = 400
    throw err
  }

  const { data, error } = await supabase
    .from('comments')
    .update({ content: next, edited_at: new Date().toISOString() })
    .eq('id', commentId)
    // Re-assert ownership in the WHERE clause, not just the check above, so
    // the write itself cannot touch another user's row.
    .eq('user_id', userId)
    .select('id, content, created_at, edited_at, user_id, target_type, target_id, parent_id, users(username, avatar_url, avatar_emoji)')
    .single()

  if (error) throw error

  // No notification on purpose. The author is not performing a new action
  // toward anyone, and re-notifying on every edit would let someone ping a
  // thread repeatedly by editing.
  return data
}

export async function deleteComment(userId, commentId) {
  const { data: comment } = await supabase
    .from('comments')
    .select('id, user_id')
    .eq('id', commentId)
    .single()

  if (!comment) {
    const err = new Error('Comment not found')
    err.status = 404
    throw err
  }

  if (comment.user_id !== userId) {
    const err = new Error('You can only delete your own comments')
    err.status = 403
    throw err
  }

  const { error } = await supabase.from('comments').delete().eq('id', commentId)
  if (error) throw error
}

// --- Feed Reactions ---

export async function toggleFeedReaction(userId, targetType, targetId, reactionType) {
  const ownerId = await getTargetOwner(targetType, targetId)

  const { data: existing } = await supabase
    .from('feed_reactions')
    .select('id')
    .eq('target_type', targetType)
    .eq('target_id', targetId)
    .eq('user_id', userId)
    .eq('reaction_type', reactionType)
    .single()

  if (existing) {
    await supabase.from('feed_reactions').delete().eq('id', existing.id)
    return { toggled: 'off' }
  }

  // Check the error. This used to be fire-and-forget, so when the
  // target_type CHECK constraint rejected the row the reaction silently
  // never persisted — and the owner still got "X reacted to your post"
  // for a reaction that doesn't exist. Fail loudly instead.
  const { error: reactionErr } = await supabase.from('feed_reactions').insert({
    target_type: targetType,
    target_id: targetId,
    user_id: userId,
    reaction_type: reactionType,
  })
  if (reactionErr) throw reactionErr

  if (ownerId && userId !== ownerId) {
    try {
      const { data: actor } = await supabase
        .from('users')
        .select('username')
        .eq('id', userId)
        .single()
      const username = actor?.username || 'Someone'
      const label = await reactionTargetLabel(targetType, targetId)
      await createNotification(ownerId, 'reaction', `${username} reacted to your ${label}`, {
        actorId: userId,
        targetType,
        targetId,
        reactionType,
        ...(await targetNotificationIds(targetType, targetId)),
      })
    } catch (_) { /* notification is best-effort */ }
  }

  return { toggled: 'on' }
}

// --- Bookmarks ---

export async function toggleBookmark(userId, hotTakeId) {
  const { data: existing } = await supabase
    .from('hot_take_bookmarks')
    .select('id')
    .eq('user_id', userId)
    .eq('hot_take_id', hotTakeId)
    .single()

  if (existing) {
    await supabase.from('hot_take_bookmarks').delete().eq('id', existing.id)
    return { toggled: 'off' }
  }

  await supabase.from('hot_take_bookmarks').insert({ user_id: userId, hot_take_id: hotTakeId })
  return { toggled: 'on' }
}

export async function getBookmarkStatusBatch(userId, hotTakeIds) {
  if (!hotTakeIds?.length) return {}

  const { data } = await supabase
    .from('hot_take_bookmarks')
    .select('hot_take_id')
    .eq('user_id', userId)
    .in('hot_take_id', hotTakeIds)

  const result = {}
  for (const id of hotTakeIds) {
    result[id] = false
  }
  for (const row of data || []) {
    result[row.hot_take_id] = true
  }
  return result
}

export async function getBookmarkedHotTakes(userId, before = null) {
  let query = supabase
    .from('hot_take_bookmarks')
    .select('hot_take_id, created_at, hot_takes(id, user_id, content, team_tags, image_url, image_urls, video_url, post_type, user_tags, created_at)')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(20)

  if (before) {
    query = query.lt('created_at', before)
  }

  const { data, error } = await query
  if (error) throw error

  if (!data?.length) return { items: [], hasMore: false }

  // Get user info for all hot take authors
  const userIds = [...new Set(data.map((b) => b.hot_takes?.user_id).filter(Boolean))]
  const { data: users } = await supabase
    .from('users')
    .select('id, username, display_name, avatar_url, avatar_emoji')
    .in('id', userIds)

  const userMap = {}
  for (const u of users || []) {
    userMap[u.id] = u
  }

  // Get comment counts
  const hotTakeIds = data.map((b) => b.hot_takes?.id).filter(Boolean)
  const { data: commentCounts } = await supabase
    .from('comments')
    .select('target_id')
    .eq('target_type', 'hot_take')
    .in('target_id', hotTakeIds)

  const commentCountMap = {}
  for (const c of commentCounts || []) {
    commentCountMap[c.target_id] = (commentCountMap[c.target_id] || 0) + 1
  }

  const items = data.filter((b) => b.hot_takes).map((bookmark) => {
    const take = bookmark.hot_takes
    const user = userMap[take.user_id]
    return {
      type: 'hot_take',
      id: take.id,
      userId: take.user_id,
      username: user?.username,
      display_name: user?.display_name,
      avatar_url: user?.avatar_url,
      avatar_emoji: user?.avatar_emoji,
      timestamp: take.created_at,
      bookmarkedAt: bookmark.created_at,
      commentCount: commentCountMap[take.id] || 0,
      hot_take: {
        id: take.id,
        content: take.content,
        team_tags: take.team_tags,
        image_url: take.image_url,
        image_urls: take.image_urls || (take.image_url ? [take.image_url] : null),
        video_url: take.video_url,
        post_type: take.post_type || 'post',
        user_tags: take.user_tags,
      },
    }
  })

  return { items, hasMore: data.length === 20 }
}

export async function getFeedReactionsBatch(items) {
  if (!items?.length) return {}

  // Build OR filter for all target_type + target_id pairs
  const orFilter = items.map((i) => `and(target_type.eq.${i.target_type},target_id.eq.${i.target_id})`).join(',')

  const { data, error } = await supabase
    .from('feed_reactions')
    .select('target_type, target_id, reaction_type, user_id, users(username, display_name)')
    .or(orFilter)

  if (error) throw error

  const result = {}
  for (const row of data || []) {
    const key = `${row.target_type}-${row.target_id}`
    if (!result[key]) result[key] = {}
    if (!result[key][row.reaction_type]) {
      result[key][row.reaction_type] = { type: row.reaction_type, count: 0, users: [] }
    }
    result[key][row.reaction_type].count++
    result[key][row.reaction_type].users.push({
      userId: row.user_id,
      username: row.users?.username,
      displayName: row.users?.display_name,
    })
  }

  const mapped = {}
  for (const key of Object.keys(result)) {
    mapped[key] = Object.values(result[key])
  }
  return mapped
}
