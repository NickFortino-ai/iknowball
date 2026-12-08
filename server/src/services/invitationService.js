import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { createNotification } from './notificationService.js'
import { assertLeagueJoinable } from './leagueService.js'
import { fetchAll } from '../utils/fetchAll.js'

export async function sendInvitation(leagueId, senderId, username) {
  // Verify sender is commissioner
  const { data: league } = await supabase
    .from('leagues')
    .select('name, commissioner_id, status, max_members, settings')
    .eq('id', leagueId)
    .single()

  if (!league) {
    const err = new Error('League not found')
    err.status = 404
    throw err
  }

  if (league.commissioner_id !== senderId) {
    const err = new Error('Only the commissioner can invite players')
    err.status = 403
    throw err
  }

  if (league.status === 'completed') {
    const err = new Error('This league is no longer accepting members')
    err.status = 400
    throw err
  }

  // Look up recipient by username
  const { data: recipient } = await supabase
    .from('users')
    .select('id, username')
    .eq('username', username)
    .single()

  if (!recipient) {
    const err = new Error('User not found')
    err.status = 404
    throw err
  }

  if (recipient.id === senderId) {
    const err = new Error('You cannot invite yourself')
    err.status = 400
    throw err
  }

  // Check if already a member
  const { data: existingMember } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', leagueId)
    .eq('user_id', recipient.id)
    .single()

  if (existingMember) {
    const err = new Error('This user is already a member of the league')
    err.status = 400
    throw err
  }

  // Check if already invited (pending)
  const { data: existingInvite } = await supabase
    .from('league_invitations')
    .select('id, status')
    .eq('league_id', leagueId)
    .eq('invited_user_id', recipient.id)
    .single()

  if (existingInvite?.status === 'pending') {
    const err = new Error('This user already has a pending invitation')
    err.status = 400
    throw err
  }

  // Check max members
  if (league.max_members) {
    const { count } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', leagueId)

    if (count >= league.max_members) {
      const err = new Error('This league is full')
      err.status = 400
      throw err
    }
  }

  // Upsert invitation (handles re-inviting after decline)
  const { data: invitation, error } = await supabase
    .from('league_invitations')
    .upsert(
      {
        league_id: leagueId,
        invited_by: senderId,
        invited_user_id: recipient.id,
        status: 'pending',
        created_at: new Date().toISOString(),
      },
      { onConflict: 'league_id,invited_user_id' }
    )
    .select()
    .single()

  if (error) {
    logger.error({ error }, 'Failed to create invitation')
    throw error
  }

  // Notify the invited user
  try {
    const { data: sender } = await supabase
      .from('users')
      .select('username')
      .eq('id', senderId)
      .single()
    const senderName = sender?.username || 'Someone'
    await createNotification(recipient.id, 'league_invitation', `${senderName} invited you to join ${league.name}`, {
      actorId: senderId,
      leagueId,
      invitationId: invitation.id,
    })
  } catch (_) { /* notification is best-effort */ }

  return invitation
}

export async function getMyInvitations(userId) {
  const { data, error } = await supabase
    .from('league_invitations')
    .select(`
      id,
      status,
      created_at,
      leagues(id, name, format, sport),
      inviter:invited_by(username, display_name, avatar_url, avatar_emoji)
    `)
    .eq('invited_user_id', userId)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })

  if (error) throw error
  return data || []
}

export async function acceptInvitation(invitationId, userId) {
  const { data: invitation } = await supabase
    .from('league_invitations')
    .select('*, leagues(id, status, starts_at, max_members, settings, format, sport, joins_locked_at)')
    .eq('id', invitationId)
    .eq('invited_user_id', userId)
    .single()

  if (!invitation) {
    const err = new Error('Invitation not found')
    err.status = 404
    throw err
  }

  if (invitation.status !== 'pending') {
    const err = new Error('This invitation is no longer pending')
    err.status = 400
    throw err
  }

  await assertLeagueJoinable(invitation.leagues)

  // Check max members
  if (invitation.leagues.max_members) {
    const { count } = await supabase
      .from('league_members')
      .select('id', { count: 'exact', head: true })
      .eq('league_id', invitation.league_id)

    if (count >= invitation.leagues.max_members) {
      const err = new Error('This league is full')
      err.status = 400
      throw err
    }
  }

  // Check if already a member (edge case: joined via invite code while invitation was pending)
  const { data: existingMember } = await supabase
    .from('league_members')
    .select('id')
    .eq('league_id', invitation.league_id)
    .eq('user_id', userId)
    .single()

  if (existingMember) {
    // Already a member — just mark invitation as accepted
    await supabase
      .from('league_invitations')
      .update({ status: 'accepted' })
      .eq('id', invitationId)

    return { league_id: invitation.league_id }
  }

  // Add to league
  const { error: memberError } = await supabase.from('league_members').insert({
    league_id: invitation.league_id,
    user_id: userId,
    role: 'member',
    lives_remaining: invitation.leagues.settings?.lives || 1,
  })

  if (memberError) {
    logger.error({ error: memberError }, 'Failed to add member via invitation')
    throw memberError
  }

  // Mark invitation as accepted
  await supabase
    .from('league_invitations')
    .update({ status: 'accepted' })
    .eq('id', invitationId)

  return { league_id: invitation.league_id }
}

export async function declineInvitation(invitationId, userId) {
  const { data: invitation } = await supabase
    .from('league_invitations')
    .select('id, status')
    .eq('id', invitationId)
    .eq('invited_user_id', userId)
    .single()

  if (!invitation) {
    const err = new Error('Invitation not found')
    err.status = 404
    throw err
  }

  if (invitation.status !== 'pending') {
    const err = new Error('This invitation is no longer pending')
    err.status = 400
    throw err
  }

  const { error } = await supabase
    .from('league_invitations')
    .update({ status: 'declined' })
    .eq('id', invitationId)

  if (error) throw error
}

export async function getLeagueInvitations(leagueId, userId) {
  // Verify commissioner
  const { data: league } = await supabase
    .from('leagues')
    .select('commissioner_id')
    .eq('id', leagueId)
    .single()

  if (!league || league.commissioner_id !== userId) {
    const err = new Error('Only the commissioner can view invitations')
    err.status = 403
    throw err
  }

  const { data, error } = await supabase
    .from('league_invitations')
    .select(`
      id,
      status,
      created_at,
      user:invited_user_id(username, display_name, avatar_url, avatar_emoji)
    `)
    .eq('league_id', leagueId)
    .order('created_at', { ascending: false })

  if (error) throw error
  return data || []
}

/**
 * Platform-admin bulk invite: ask every IKB user to join one league.
 *
 * Gated on BOTH is_admin and being the league's own commissioner, so it is
 * not a way to blast invites into somebody else's league.
 *
 * "Everyone who has not already been asked" is the whole rule, and it is
 * deliberately generous about what counts as asked: ANY existing
 * league_invitations row is skipped regardless of status. Pending means the
 * invite is already sitting there, accepted means they are in, and declined
 * means they said no — re-asking someone who declined via a bulk button is
 * spam. (The one-at-a-time invite still upserts over a decline, so a
 * deliberate re-invite is still possible.)
 *
 * That makes the whole thing re-runnable. Press it again after new users
 * sign up and only the new ones get invited; press it twice in a row and
 * the second press invites nobody rather than duplicating anything.
 */
export async function inviteAllUsers(leagueId, senderId, { dryRun = false } = {}) {
  const { data: sender } = await supabase
    .from('users')
    .select('id, username, is_admin')
    .eq('id', senderId)
    .single()

  if (!sender?.is_admin) {
    const err = new Error('Only an admin can invite all of IKB')
    err.status = 403
    throw err
  }

  const { data: league } = await supabase
    .from('leagues')
    .select('id, name, commissioner_id, status, max_members')
    .eq('id', leagueId)
    .single()

  if (!league) {
    const err = new Error('League not found')
    err.status = 404
    throw err
  }

  // Admin rights do not extend to other people's leagues.
  if (league.commissioner_id !== senderId) {
    const err = new Error('You can only do this on a league you created')
    err.status = 403
    throw err
  }

  if (league.status === 'completed') {
    const err = new Error('This league is no longer accepting members')
    err.status = 400
    throw err
  }

  // All three paged. The users table is the one that grows without bound,
  // and a truncated read here would silently skip whoever fell off the end
  // — an invite that never arrives and no error to say so.
  const [users, members, invitations] = await Promise.all([
    fetchAll(supabase.from('users').select('id').order('id', { ascending: true })),
    fetchAll(
      supabase
        .from('league_members')
        .select('user_id')
        .eq('league_id', leagueId)
        .order('id', { ascending: true }),
    ),
    fetchAll(
      supabase
        .from('league_invitations')
        .select('invited_user_id, status')
        .eq('league_id', leagueId)
        .order('id', { ascending: true }),
    ),
  ])

  const memberIds = new Set((members || []).map((m) => m.user_id))
  const invitedIds = new Set((invitations || []).map((i) => i.invited_user_id))

  const eligible = (users || [])
    .map((u) => u.id)
    .filter((id) => id !== senderId && !memberIds.has(id) && !invitedIds.has(id))

  const summary = {
    leagueName: league.name,
    totalUsers: (users || []).length,
    alreadyMembers: memberIds.size,
    alreadyInvited: invitedIds.size,
    eligible: eligible.length,
    invited: 0,
  }

  // Preview mode backs the confirmation dialog, so the count the admin
  // approves is the count that actually gets invited.
  if (dryRun) return summary

  if (!eligible.length) return summary

  const nowIso = new Date().toISOString()
  const rows = eligible.map((uid) => ({
    league_id: leagueId,
    invited_by: senderId,
    invited_user_id: uid,
    status: 'pending',
    created_at: nowIso,
  }))

  // Chunked, with a per-row fallback. A single bad row rejects its whole
  // chunk, and without the fallback that silently drops everyone batched
  // alongside it.
  const CHUNK = 100
  const insertedIds = []
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK)
    const { data, error } = await supabase
      .from('league_invitations')
      .upsert(chunk, { onConflict: 'league_id,invited_user_id' })
      .select('id, invited_user_id')

    if (!error) {
      insertedIds.push(...(data || []))
      continue
    }

    logger.warn({ error, leagueId, chunkStart: i }, 'Bulk invite chunk failed — retrying row by row')
    for (const row of chunk) {
      const { data: one, error: oneErr } = await supabase
        .from('league_invitations')
        .upsert(row, { onConflict: 'league_id,invited_user_id' })
        .select('id, invited_user_id')
        .single()
      if (oneErr) {
        logger.error({ err: oneErr, leagueId, userId: row.invited_user_id }, 'Bulk invite row failed')
      } else if (one) {
        insertedIds.push(one)
      }
    }
  }

  summary.invited = insertedIds.length

  // Notifications fan out AFTER the response, deliberately.
  //
  // createNotification writes a row and then pushes to three transports
  // (web push, APNs, FCM). At 148 recipients that is ~450 outbound calls,
  // which would hold the request open long past any sane timeout. The
  // invitation rows are already committed above and are the source of
  // truth — they show up under the user's invitations whether or not the
  // push lands — so the fanout is allowed to be best-effort.
  //
  // Bounded concurrency plus jitter rather than Promise.all: a burst of
  // several hundred push calls has tripped per-second limits here before.
  const senderName = sender.username || 'An admin'
  const CONCURRENCY = 4
  queueMicrotask(async () => {
    let cursor = 0
    let sent = 0
    let failed = 0
    const worker = async () => {
      while (cursor < insertedIds.length) {
        const row = insertedIds[cursor++]
        try {
          await createNotification(
            row.invited_user_id,
            'league_invitation',
            `${senderName} invited you to join ${league.name}`,
            { actorId: senderId, leagueId, invitationId: row.id },
          )
          sent++
        } catch (err) {
          failed++
          logger.warn({ err: err.message, userId: row.invited_user_id }, 'Bulk invite notification failed')
        }
        await new Promise((r) => setTimeout(r, 40 + Math.random() * 60))
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    logger.info({ leagueId, sent, failed, invited: insertedIds.length }, 'Bulk invite notifications fanned out')
  })

  logger.info({ leagueId, ...summary }, 'Admin invited all of IKB to a league')
  return summary
}
