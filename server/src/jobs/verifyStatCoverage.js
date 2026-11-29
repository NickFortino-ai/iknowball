import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { sendAdminEmail } from '../services/emailService.js'
import { yesterdaySportsDay, todaySportsDay } from '../utils/sportsDay.js'
import { fetchCompletedGameStats as fetchMlbGameStats } from './scoreMLBDFS.js'
import { fetchCompletedGameStats as fetchNbaGameStats } from './scoreNBADFS.js'
import { isUnavailable } from '../utils/injuryStatus.js'

// Stat coverage verifier with value validation + auto-heal.
//
// Runs hourly during game windows. For each daily contest:
//   1. Re-fetch fresh box scores from ESPN for the date.
//   2. For every pick, look up the player's authoritative stat value
//      upstream and compare to the value our pick row carries.
//   3. If upstream is missing entirely (game wasn't scraped) — log as
//      unfixable and surface in the admin email.
//   4. If upstream differs from ours (we're stale) — auto-update
//      mlb_dfs_player_stats / nba_dfs_player_stats and the pick row.
//   5. Write a row to stat_coverage_log for trend analysis.
//   6. If any unfixable items remain, email all admins so they can
//      manually investigate before users notice.
//
// Picks where (espn_player_id, statKey) is missing from BOTH our DB
// and upstream are surfaced — these are the cases where ESPN itself
// dropped the player and we need eyes on it.

const CONTESTS = [
  {
    label: 'Strikeouts',
    picksTable: 'strikeouts_picks',
    pickStatColumn: 'strikeouts',
    statsTable: 'mlb_dfs_player_stats',
    salaryTable: 'mlb_dfs_salaries',
    upstreamStatKey: 'strikeouts',
    requiresPitcher: true,
    fetchUpstream: fetchMlbGameStats,
  },
  {
    label: 'HR Derby',
    picksTable: 'hr_derby_picks',
    pickStatColumn: 'home_runs',
    statsTable: 'mlb_dfs_player_stats',
    salaryTable: 'mlb_dfs_salaries',
    upstreamStatKey: 'home_runs',
    requiresPitcher: false,
    fetchUpstream: fetchMlbGameStats,
  },
  {
    label: 'NBA 3-Point',
    picksTable: 'three_point_picks',
    pickStatColumn: 'made_threes',
    statsTable: 'nba_dfs_player_stats',
    salaryTable: 'nba_dfs_salaries',
    upstreamStatKey: 'three_pointers_made',
    requiresPitcher: false,
    fetchUpstream: fetchNbaGameStats,
  },
]

async function verifyAndHealContest(contest, date) {
  const { data: picks } = await supabase
    .from(contest.picksTable)
    .select(`id, espn_player_id, player_name, team, ${contest.pickStatColumn}`)
    .eq('game_date', date)
  if (!picks?.length) return { picksCount: 0, healed: [], unfixable: [] }

  // Re-fetch upstream box scores for the date. Both MLB and NBA
  // helpers go straight to ESPN, so this is the current source of
  // truth. Skip the call entirely if we have no picks to verify.
  let upstream = []
  // Whether EVERY game on the date has finished. Both fetchers already
  // return this and it was being thrown away — which is what turned the
  // first night of the NBA season into an hourly false alarm: at 6am PT,
  // with the earliest tip at noon, all fifteen 3-Point picks reported "no
  // upstream stats row" because none of the three games had been played.
  // A pick with no box-score row is only evidence of a GAP once the game
  // it belongs to is over.
  let allFinal = true
  // Players ESPN listed for a finished game who logged no minutes. The
  // fetchers drop them from playerStats — correctly, there is nothing to
  // score — which left this job unable to tell "sat out" from "we never got
  // the data". Only the first is normal, and it was being emailed hourly.
  let dnpPlayerIds = new Set()
  // Team abbreviations whose box score we actually read. ESPN leaves a player
  // who is not on the active game roster out of the box score ENTIRELY — no
  // DNP line — so dnpPlayerIds cannot see a late scratch. Tyler Herro was
  // ruled out an hour before MIL-OKC on 2026-11-28 while ESPN's roster feed
  // still carried him Day-To-Day, so he passed both filters below and emailed
  // as a coverage gap for a pick that was already scored correctly at 0.
  let coveredTeams = new Set()
  // espn ids we already know were unavailable — see the inactive check below.
  const inactiveIds = new Set()
  if (contest.salaryTable) {
    const { data: salaryRows } = await supabase
      .from(contest.salaryTable)
      .select('espn_player_id, injury_status')
      .eq('game_date', date)
    for (const r of salaryRows || []) {
      if (r.espn_player_id && isUnavailable(r.injury_status)) inactiveIds.add(String(r.espn_player_id))
    }
  }
  try {
    const result = await contest.fetchUpstream(date)
    upstream = result.playerStats || []
    allFinal = result.allFinal !== false
    dnpPlayerIds = result.dnpPlayerIds || new Set()
    coveredTeams = result.coveredTeams || new Set()
  } catch (err) {
    logger.error({ err: err.message, contest: contest.label, date }, 'Upstream fetch failed during verify')
    return { picksCount: picks.length, healed: [], unfixable: [], error: err.message }
  }

  // Build espn_player_id → upstream stat value lookup. Honors the
  // pitcher/batter distinction for MLB (Strikeouts wants pitcher rows,
  // HR Derby wants batter rows).
  const upstreamByEspnId = {}
  for (const row of upstream) {
    if (contest.requiresPitcher && !row.stats?.is_pitcher) continue
    if (contest.requiresPitcher === false && row.stats?.is_pitcher === true) continue
    const v = row.stats?.[contest.upstreamStatKey]
    if (v == null) continue
    upstreamByEspnId[row.espnPlayerId] = Number(v) || 0
  }

  const healed = []
  const unfixable = []
  // Picks skipped because their slate is still in progress. Logged, not
  // emailed — it is the normal state of an evening, not a fault.
  let pendingGames = 0
  // Picks on players who were listed but did not play. Logged, never emailed.
  let dnpCount = 0
  // Picks on players absent from a box score we DID read. Logged, never
  // emailed — see coveredTeams.
  let scratchCount = 0
  // Dedup picks by espn_player_id so we don't fix the same player N
  // times — the stats table is keyed once per player per date.
  const seenStatsFix = new Set()

  for (const pick of picks) {
    if (!pick.espn_player_id) continue
    const upstreamVal = upstreamByEspnId[pick.espn_player_id]
    const ourVal = Number(pick[contest.pickStatColumn]) || 0

    if (upstreamVal == null) {
      // A player ESPN listed but who did not play. His real stat line IS
      // zero, so the pick is already right and there is nothing to heal or
      // report — the only bug was calling it a gap. Counted so the log still
      // accounts for every pick.
      if (dnpPlayerIds.has(String(pick.espn_player_id))) {
        dnpCount++
        continue
      }
      // Ruled OUT before the game, so ESPN never listed him at all — the DNP
      // set above only catches players who dressed and logged no minutes.
      // Anthony Edwards is out for months; every Minnesota game produced an
      // "Anthony Edwards — no upstream stats row" email for a fact we had
      // already recorded ourselves in the salary table.
      if (inactiveIds.has(String(pick.espn_player_id))) {
        dnpCount++
        continue
      }
      // His team's box score was parsed and he is not in it. Whatever the
      // feed says about his status, he did not play, so his real line is zero
      // and the pick is already right. This is the only check that holds once
      // ESPN drops a player from the game roster outright.
      if (coveredTeams.has(String(pick.team || '').toUpperCase())) {
        scratchCount++
        continue
      }
      // Healing still runs below for players whose games DID finish — this
      // only withholds the alarm. On a mixed slate a genuine gap waits for
      // the last game to end and is caught on the next hourly pass, which
      // is a far better trade than emailing every hour about games that
      // have not tipped off.
      if (allFinal) {
        unfixable.push({
          player: pick.player_name,
          espn_player_id: pick.espn_player_id,
          reason: 'no upstream stats row',
        })
      } else {
        pendingGames++
      }
      continue
    }

    if (ourVal === upstreamVal) continue // already correct

    // Mismatch: upstream is authoritative. Update both the stats row
    // (so future scoring runs pull the right value) and this pick.
    if (!seenStatsFix.has(pick.espn_player_id)) {
      try {
        const { error: statsErr } = await supabase
          .from(contest.statsTable)
          .update({ [contest.upstreamStatKey]: upstreamVal, updated_at: new Date().toISOString() })
          .eq('espn_player_id', pick.espn_player_id)
          .eq('game_date', date)
        if (statsErr) {
          logger.warn({ err: statsErr, contest: contest.label, espnId: pick.espn_player_id }, 'Stats row update failed during heal')
        }
        seenStatsFix.add(pick.espn_player_id)
      } catch (err) {
        logger.warn({ err: err.message }, 'Stats update threw during heal')
      }
    }

    const { error: pickErr } = await supabase
      .from(contest.picksTable)
      .update({ [contest.pickStatColumn]: upstreamVal })
      .eq('id', pick.id)
    if (pickErr) {
      unfixable.push({
        player: pick.player_name,
        espn_player_id: pick.espn_player_id,
        reason: `pick update failed: ${pickErr.message}`,
      })
      continue
    }
    healed.push({
      player: pick.player_name,
      espn_player_id: pick.espn_player_id,
      from: ourVal,
      to: upstreamVal,
    })
  }

  if (pendingGames) {
    logger.info({ contest: contest.label, date, pendingGames },
      'Stat coverage: slate still in progress, holding gap report until every game is final')
  }

  if (dnpCount) {
    logger.info({ contest: contest.label, date, dnpCount },
      'Stat coverage: picks on players who did not play; already scored zero, not a gap')
  }

  if (scratchCount) {
    logger.info({ contest: contest.label, date, scratchCount },
      'Stat coverage: picks on players missing from a box score we did read; scratched, not a gap')
  }

  return { picksCount: picks.length, healed, unfixable, pendingGames, dnpCount, scratchCount }
}

export async function verifyStatCoverage() {
  // Check yesterday (full slate done) and today (catches issues during
  // active games before they linger). Both pass through the same
  // verify-and-heal pipeline.
  const dates = [yesterdaySportsDay(), todaySportsDay()]

  const summary = []
  for (const date of dates) {
    for (const contest of CONTESTS) {
      let result
      try {
        result = await verifyAndHealContest(contest, date)
      } catch (err) {
        logger.error({ err: err.message, contest: contest.label, date }, 'Verify/heal threw')
        continue
      }
      if (result.picksCount === 0) continue

      // Log every check, even clean ones — lets us see trends.
      await supabase.from('stat_coverage_log').insert({
        check_date: date,
        contest: contest.label,
        picks_count: result.picksCount,
        healed_count: result.healed.length,
        unfixable_count: result.unfixable.length,
        details: {
          healed: result.healed,
          unfixable: result.unfixable,
          scratched: result.scratchCount || 0,
          error: result.error || null,
        },
      })

      if (result.healed.length || result.unfixable.length) {
        summary.push({ date, contest: contest.label, ...result })
      }
    }
  }

  if (!summary.length) {
    logger.info('Stat coverage verification — no issues')
    return
  }

  // Send email digest. Only includes contests with non-zero healed or
  // unfixable counts. Clean checks are silent.
  const lines = []
  for (const s of summary) {
    lines.push(`[${s.date}] ${s.contest} — picks: ${s.picksCount}`)
    if (s.healed.length) {
      lines.push(`  AUTO-HEALED ${s.healed.length}:`)
      for (const h of s.healed) lines.push(`    ${h.player}: ${h.from} → ${h.to}`)
    }
    if (s.unfixable.length) {
      lines.push(`  UNFIXABLE ${s.unfixable.length}:`)
      for (const u of s.unfixable) lines.push(`    ${u.player} (${u.espn_player_id}) — ${u.reason}`)
    }
    lines.push('')
  }

  const hasUnfixable = summary.some((s) => s.unfixable.length > 0)
  const subject = hasUnfixable
    ? `Stat coverage gap — ${summary.reduce((sum, s) => sum + s.unfixable.length, 0)} unfixable`
    : `Stat coverage auto-healed (${summary.reduce((sum, s) => sum + s.healed.length, 0)} fixed)`

  try {
    await sendAdminEmail(subject, lines.join('\n'))
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to send stat coverage admin email')
  }

  logger.warn({
    summary: summary.map((s) => ({
      date: s.date,
      contest: s.contest,
      healed: s.healed.length,
      unfixable: s.unfixable.length,
    })),
  }, 'Stat coverage verifier — issues detected')
}
