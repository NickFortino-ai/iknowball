// Cross-sport player-lookup / gamelog / DFS-salary router.
// Originally named nbaDfs.js when only NBA DFS lived here; endpoints
// have since grown to cover NBA / WNBA / MLB / NFL. Mounted at
// /api/nba-dfs (kept for backwards compat with client + mobile hooks).
// Rename the URL prefix only via an intentional migration — many
// client hooks reference /nba-dfs/... paths.
import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { supabase } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import {
  getNBAPlayerPool,
  getNBADFSRoster,
  saveNBADFSRoster,
  getNBADFSStandings,
  getNBANightlyResults,
  calculateNBAFantasyPoints,
} from '../services/nbaDfsService.js'
import { calculateWNBAFantasyPoints } from '../services/wnbaDfsService.js'
import { mlbBatterGameFpts, mlbPitcherGameFpts } from '../services/mlbDfsService.js'
import { leagueEndSportsDay, leagueStartSportsDay } from '../utils/sportsDay.js'
import { getFantasySettings } from '../services/fantasyService.js'
import { espnSeasonYear } from '../utils/nbaSeason.js'

const router = Router()
router.use(requireAuth)

// ESPN's gamelog opponent.abbreviation is the source of truth, but for MLB
// (and occasionally NFL relocations) it's intermittently missing or returns
// the full team name. Canonical abbreviations match ESPN's own scoreboard
// codes so they stay aligned with the rest of the app.
const MLB_NAME_TO_ABBREV = {
  'arizona diamondbacks': 'ARI', 'diamondbacks': 'ARI', 'arizona': 'ARI', 'd-backs': 'ARI',
  'atlanta braves': 'ATL', 'braves': 'ATL', 'atlanta': 'ATL',
  'baltimore orioles': 'BAL', 'orioles': 'BAL', 'baltimore': 'BAL',
  'boston red sox': 'BOS', 'red sox': 'BOS', 'boston': 'BOS',
  'chicago cubs': 'CHC', 'cubs': 'CHC',
  'chicago white sox': 'CHW', 'white sox': 'CHW',
  'cincinnati reds': 'CIN', 'reds': 'CIN', 'cincinnati': 'CIN',
  'cleveland guardians': 'CLE', 'guardians': 'CLE', 'cleveland': 'CLE',
  'colorado rockies': 'COL', 'rockies': 'COL', 'colorado': 'COL',
  'detroit tigers': 'DET', 'tigers': 'DET', 'detroit': 'DET',
  'houston astros': 'HOU', 'astros': 'HOU', 'houston': 'HOU',
  'kansas city royals': 'KC', 'royals': 'KC', 'kansas city': 'KC',
  'los angeles angels': 'LAA', 'angels': 'LAA', 'la angels': 'LAA',
  'los angeles dodgers': 'LAD', 'dodgers': 'LAD', 'la dodgers': 'LAD',
  'miami marlins': 'MIA', 'marlins': 'MIA', 'miami': 'MIA',
  'milwaukee brewers': 'MIL', 'brewers': 'MIL', 'milwaukee': 'MIL',
  'minnesota twins': 'MIN', 'twins': 'MIN', 'minnesota': 'MIN',
  'new york mets': 'NYM', 'mets': 'NYM', 'ny mets': 'NYM',
  'new york yankees': 'NYY', 'yankees': 'NYY', 'ny yankees': 'NYY',
  'athletics': 'ATH', 'oakland athletics': 'ATH', 'oakland': 'ATH',
  'philadelphia phillies': 'PHI', 'phillies': 'PHI', 'philadelphia': 'PHI',
  'pittsburgh pirates': 'PIT', 'pirates': 'PIT', 'pittsburgh': 'PIT',
  'san diego padres': 'SD', 'padres': 'SD', 'san diego': 'SD',
  'san francisco giants': 'SF', 'giants': 'SF', 'san francisco': 'SF',
  'seattle mariners': 'SEA', 'mariners': 'SEA', 'seattle': 'SEA',
  'st. louis cardinals': 'STL', 'st louis cardinals': 'STL', 'cardinals': 'STL', 'st. louis': 'STL', 'st louis': 'STL',
  'tampa bay rays': 'TB', 'rays': 'TB', 'tampa bay': 'TB',
  'texas rangers': 'TEX', 'rangers': 'TEX', 'texas': 'TEX',
  'toronto blue jays': 'TOR', 'blue jays': 'TOR', 'toronto': 'TOR',
  'washington nationals': 'WSH', 'nationals': 'WSH', 'washington': 'WSH',
}
const NFL_NAME_TO_ABBREV = {
  'arizona cardinals': 'ARI', 'arizona': 'ARI',
  'atlanta falcons': 'ATL', 'falcons': 'ATL', 'atlanta': 'ATL',
  'baltimore ravens': 'BAL', 'ravens': 'BAL', 'baltimore': 'BAL',
  'buffalo bills': 'BUF', 'bills': 'BUF', 'buffalo': 'BUF',
  'carolina panthers': 'CAR', 'panthers': 'CAR', 'carolina': 'CAR',
  'chicago bears': 'CHI', 'bears': 'CHI', 'chicago': 'CHI',
  'cincinnati bengals': 'CIN', 'bengals': 'CIN', 'cincinnati': 'CIN',
  'cleveland browns': 'CLE', 'browns': 'CLE', 'cleveland': 'CLE',
  'dallas cowboys': 'DAL', 'cowboys': 'DAL', 'dallas': 'DAL',
  'denver broncos': 'DEN', 'broncos': 'DEN', 'denver': 'DEN',
  'detroit lions': 'DET', 'lions': 'DET', 'detroit': 'DET',
  'green bay packers': 'GB', 'packers': 'GB', 'green bay': 'GB',
  'houston texans': 'HOU', 'texans': 'HOU', 'houston': 'HOU',
  'indianapolis colts': 'IND', 'colts': 'IND', 'indianapolis': 'IND',
  'jacksonville jaguars': 'JAX', 'jaguars': 'JAX', 'jacksonville': 'JAX',
  'kansas city chiefs': 'KC', 'chiefs': 'KC', 'kansas city': 'KC',
  'los angeles chargers': 'LAC', 'chargers': 'LAC',
  'los angeles rams': 'LAR', 'rams': 'LAR',
  'las vegas raiders': 'LV', 'raiders': 'LV', 'las vegas': 'LV',
  'miami dolphins': 'MIA', 'dolphins': 'MIA', 'miami': 'MIA',
  'minnesota vikings': 'MIN', 'vikings': 'MIN', 'minnesota': 'MIN',
  'new england patriots': 'NE', 'patriots': 'NE', 'new england': 'NE',
  'new orleans saints': 'NO', 'saints': 'NO', 'new orleans': 'NO',
  'new york giants': 'NYG',
  'new york jets': 'NYJ', 'jets': 'NYJ',
  'philadelphia eagles': 'PHI', 'eagles': 'PHI', 'philadelphia': 'PHI',
  'pittsburgh steelers': 'PIT', 'steelers': 'PIT', 'pittsburgh': 'PIT',
  'san francisco 49ers': 'SF', '49ers': 'SF', 'san francisco': 'SF',
  'seattle seahawks': 'SEA', 'seahawks': 'SEA', 'seattle': 'SEA',
  'tampa bay buccaneers': 'TB', 'buccaneers': 'TB', 'tampa bay': 'TB',
  'tennessee titans': 'TEN', 'titans': 'TEN', 'tennessee': 'TEN',
  'washington commanders': 'WSH', 'commanders': 'WSH', 'washington': 'WSH',
}
// NYG and "Cardinals" are intentionally not in NFL aliases — both would
// be ambiguous (Giants vs Mets shorthand "giants"; Cardinals shared with
// MLB STL) so we lean on the full displayName key for those.
const NBA_NAME_TO_ABBREV = {
  'atlanta hawks': 'ATL', 'hawks': 'ATL', 'atlanta': 'ATL',
  'boston celtics': 'BOS', 'celtics': 'BOS', 'boston': 'BOS',
  'brooklyn nets': 'BKN', 'nets': 'BKN', 'brooklyn': 'BKN',
  'charlotte hornets': 'CHA', 'hornets': 'CHA', 'charlotte': 'CHA',
  'chicago bulls': 'CHI', 'bulls': 'CHI',
  'cleveland cavaliers': 'CLE', 'cavaliers': 'CLE', 'cavs': 'CLE', 'cleveland': 'CLE',
  'dallas mavericks': 'DAL', 'mavericks': 'DAL', 'mavs': 'DAL', 'dallas': 'DAL',
  'denver nuggets': 'DEN', 'nuggets': 'DEN', 'denver': 'DEN',
  'detroit pistons': 'DET', 'pistons': 'DET', 'detroit': 'DET',
  'golden state warriors': 'GSW', 'warriors': 'GSW', 'golden state': 'GSW',
  'houston rockets': 'HOU', 'rockets': 'HOU', 'houston': 'HOU',
  'indiana pacers': 'IND', 'pacers': 'IND', 'indiana': 'IND',
  'la clippers': 'LAC', 'los angeles clippers': 'LAC', 'clippers': 'LAC',
  'los angeles lakers': 'LAL', 'la lakers': 'LAL', 'lakers': 'LAL',
  'memphis grizzlies': 'MEM', 'grizzlies': 'MEM', 'memphis': 'MEM',
  'miami heat': 'MIA', 'heat': 'MIA',
  'milwaukee bucks': 'MIL', 'bucks': 'MIL',
  'minnesota timberwolves': 'MIN', 'timberwolves': 'MIN', 'wolves': 'MIN',
  'new orleans pelicans': 'NOP', 'pelicans': 'NOP', 'new orleans': 'NOP',
  'new york knicks': 'NYK', 'knicks': 'NYK',
  'oklahoma city thunder': 'OKC', 'thunder': 'OKC', 'oklahoma city': 'OKC',
  'orlando magic': 'ORL', 'magic': 'ORL', 'orlando': 'ORL',
  'philadelphia 76ers': 'PHI', '76ers': 'PHI', 'sixers': 'PHI', 'philadelphia': 'PHI',
  'phoenix suns': 'PHX', 'suns': 'PHX', 'phoenix': 'PHX',
  'portland trail blazers': 'POR', 'trail blazers': 'POR', 'blazers': 'POR', 'portland': 'POR',
  'sacramento kings': 'SAC', 'kings': 'SAC', 'sacramento': 'SAC',
  'san antonio spurs': 'SAS', 'spurs': 'SAS', 'san antonio': 'SAS',
  'toronto raptors': 'TOR', 'raptors': 'TOR',
  'utah jazz': 'UTA', 'jazz': 'UTA',
  'washington wizards': 'WAS', 'wizards': 'WAS',
}
const WNBA_NAME_TO_ABBREV = {
  'atlanta dream': 'ATL', 'dream': 'ATL',
  'chicago sky': 'CHI', 'sky': 'CHI',
  'connecticut sun': 'CONN', 'sun': 'CONN', 'connecticut': 'CONN',
  'dallas wings': 'DAL', 'wings': 'DAL',
  'golden state valkyries': 'GSV', 'valkyries': 'GSV',
  'indiana fever': 'IND', 'fever': 'IND',
  'las vegas aces': 'LV', 'aces': 'LV', 'las vegas': 'LV',
  'los angeles sparks': 'LA', 'sparks': 'LA',
  'minnesota lynx': 'MIN', 'lynx': 'MIN',
  'new york liberty': 'NY', 'liberty': 'NY',
  'phoenix mercury': 'PHX', 'mercury': 'PHX',
  'portland fire': 'POR', 'fire': 'POR',
  'seattle storm': 'SEA', 'storm': 'SEA', 'seattle': 'SEA',
  'toronto tempo': 'TOR', 'tempo': 'TOR',
  'washington mystics': 'WAS', 'mystics': 'WAS',
}

function resolveOpponentAbbrev(opponent, sport) {
  if (!opponent) return '?'
  // Trust ESPN's field only when it's already in canonical form: 2-4
  // ASCII letters with no periods, spaces, etc. ESPN occasionally
  // serves abbreviated short forms like "S." / "C." / "L.A." that pass
  // a naive length check but render uselessly. If the abbreviation
  // fails the canonical regex, fall through to the name map.
  const directAbbr = (opponent.abbreviation || opponent.team?.abbreviation || '').trim()
  if (/^[A-Za-z]{2,4}$/.test(directAbbr)) return directAbbr.toUpperCase()
  const map = sport === 'baseball_mlb' ? MLB_NAME_TO_ABBREV
    : sport === 'americanfootball_nfl' ? NFL_NAME_TO_ABBREV
    : sport === 'basketball_nba' ? NBA_NAME_TO_ABBREV
    : sport === 'basketball_wnba' ? WNBA_NAME_TO_ABBREV
    : null
  if (map) {
    const raw = [
      opponent.displayName, opponent.shortDisplayName, opponent.name,
      opponent.team?.displayName, opponent.team?.shortDisplayName, opponent.team?.name,
    ].filter(Boolean)
    for (const c of raw) {
      // Strip "@" / "vs" / "vs." prefixes plus any internal periods
      // (so "S. Antonio Spurs" matches the "san antonio spurs" key).
      const normalized = c.toLowerCase().trim()
        .replace(/^(@|vs\.?)\s*/i, '')
        .replace(/\./g, '')
        .replace(/\s+/g, ' ')
        .trim()
      const hit = map[normalized]
      if (hit) return hit
      // ESPN sometimes returns city-abbreviated forms like "Chi. Cubs"
      // or "L.A. Angels" without a clean `name`/`shortDisplayName`. The
      // full normalized string ("chi cubs") isn't in the map, but the
      // mascot suffix ("cubs") is. Slide a window from each subsequent
      // word and return the first map hit — longer phrases first so a
      // multi-word mascot like "white sox" still wins over the lone
      // ambiguous "sox" (which isn't in the map by design).
      const words = normalized.split(/\s+/).filter(Boolean)
      for (let start = 1; start < words.length; start++) {
        const sub = words.slice(start).join(' ')
        const subHit = map[sub]
        if (subHit) return subHit
      }
    }
  }
  return opponent.shortDisplayName || opponent.displayName || '?'
}

// Get player pool with salaries for tonight
router.get('/players', async (req, res) => {
  const { date } = req.query
  if (!date) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' })
  const data = await getNBAPlayerPool(date)
  res.json(data)
})

// Get my roster for tonight
router.get('/roster', async (req, res) => {
  const { league_id, date, season } = req.query
  if (!league_id || !date) return res.status(400).json({ error: 'league_id and date required' })
  const data = await getNBADFSRoster(league_id, req.user.id, date, parseInt(season || '2026'))
  res.json(data)
})

// Save/update roster
router.post('/roster', async (req, res) => {
  const { league_id, date, season, slots } = req.body
  if (!league_id || !date) return res.status(400).json({ error: 'league_id and date required' })

  // Gate roster submission to the league's PT-anchored window. Without the
  // end-date gate, the roster builder accepted submissions after the league
  // had closed — see WNBA 3pt incident 2026-06-19.
  const { data: league } = await supabase
    .from('leagues')
    .select('starts_at, ends_at')
    .eq('id', league_id)
    .single()

  const leagueStart = leagueStartSportsDay(league?.starts_at)
  if (leagueStart && date < leagueStart) {
    return res.status(400).json({ error: 'Cannot submit a roster before the league start date' })
  }
  const leagueEnd = leagueEndSportsDay(league?.ends_at)
  if (leagueEnd && date > leagueEnd) {
    return res.status(400).json({ error: 'This league has ended' })
  }

  // Per-player locking: only allow changes to slots where the player's game hasn't started
  // Get game start times for all players being submitted
  const now = new Date()
  const espnIds = (slots || []).map((s) => s.espn_player_id).filter(Boolean)

  // Check existing roster for locked players that can't be removed
  const existingRoster = await getNBADFSRoster(league_id, req.user.id, date, parseInt(season || '2026'))
  if (existingRoster?.nba_dfs_roster_slots?.length) {
    // Get game times for existing rostered players
    const existingIds = existingRoster.nba_dfs_roster_slots.map((s) => s.espn_player_id).filter(Boolean)
    const { data: existingSalaries } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, game_starts_at')
      .eq('game_date', date)
      .in('espn_player_id', existingIds)

    const gameTimeMap = {}
    for (const s of existingSalaries || []) {
      gameTimeMap[s.espn_player_id] = s.game_starts_at
    }

    // Verify locked players aren't being removed
    for (const existingSlot of existingRoster.nba_dfs_roster_slots) {
      const gameTime = gameTimeMap[existingSlot.espn_player_id]
      if (gameTime && new Date(gameTime) <= now) {
        // This player is locked — must still be in the new roster at the same slot
        const matchingNew = (slots || []).find((s) => s.roster_slot === existingSlot.roster_slot)
        if (!matchingNew || matchingNew.espn_player_id !== existingSlot.espn_player_id) {
          return res.status(400).json({ error: `${existingSlot.player_name}'s game has started — cannot swap` })
        }
      }
    }
  }

  // Verify new players being added don't have games already started
  if (espnIds.length) {
    const { data: newSalaries } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, player_name, game_starts_at')
      .eq('game_date', date)
      .in('espn_player_id', espnIds)

    for (const sal of newSalaries || []) {
      if (sal.game_starts_at && new Date(sal.game_starts_at) <= now) {
        // Only block if this player wasn't already on the roster at this slot
        const wasExisting = existingRoster?.nba_dfs_roster_slots?.some(
          (s) => s.espn_player_id === sal.espn_player_id
        )
        if (!wasExisting) {
          return res.status(400).json({ error: `${sal.player_name}'s game has already started` })
        }
      }
    }
  }

  const settings = await getFantasySettings(league_id)
  const salaryCap = settings.salary_cap || 60000

  const data = await saveNBADFSRoster(league_id, req.user.id, date, season || 2026, slots || [], salaryCap)
  res.json(data)
})

// Get standings
router.get('/standings', async (req, res) => {
  const { league_id } = req.query
  if (!league_id) return res.status(400).json({ error: 'league_id required' })
  const data = await getNBADFSStandings(league_id)
  res.json(data)
})

// Get nightly results
router.get('/nightly-results', async (req, res) => {
  const { league_id, date } = req.query
  if (!league_id || !date) return res.status(400).json({ error: 'league_id and date required' })
  const data = await getNBANightlyResults(league_id, date)
  res.json(data)
})

// Live scoring — all members' rosters with game states, points, and visibility masking
router.get('/live', async (req, res) => {
  const { league_id, date, season } = req.query
  if (!league_id || !date) return res.status(400).json({ error: 'league_id and date required' })
  const s = parseInt(season || '2026')
  const now = new Date()

  // Get all members
  const { data: members } = await supabase
    .from('league_members')
    .select('user_id, users(id, username, display_name, avatar_url, avatar_emoji)')
    .eq('league_id', league_id)

  if (!members?.length) return res.json([])

  // Get all rosters for this date
  const { data: rosters } = await supabase
    .from('nba_dfs_rosters')
    .select('id, user_id, total_points, nba_dfs_roster_slots(roster_slot, player_name, espn_player_id, salary, points_earned)')
    .eq('league_id', league_id)
    .eq('game_date', date)
    .eq('season', s)

  const rosterMap = {}
  for (const r of rosters || []) {
    rosterMap[r.user_id] = r
  }

  // Get game times and statuses for all rostered players
  const allEspnIds = []
  for (const r of rosters || []) {
    for (const slot of r.nba_dfs_roster_slots || []) {
      if (slot.espn_player_id) allEspnIds.push(slot.espn_player_id)
    }
  }

  const gameStateMap = {} // espn_player_id -> { gameStartsAt, status }
  if (allEspnIds.length) {
    const { data: salaries } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, game_starts_at, headshot_url, team, opponent, position')
      .eq('game_date', date)
      .in('espn_player_id', [...new Set(allEspnIds)])

    for (const sal of salaries || []) {
      const startTime = sal.game_starts_at ? new Date(sal.game_starts_at) : null
      let status = 'upcoming'
      if (startTime && startTime <= now) status = 'live'
      // Derive matchup abbrevs so pre-game roster rows can render
      // "LAL @ BOS" before tipoff. Games-table match below overrides
      // with authoritative live/final data.
      const oppRaw = sal.opponent || ''
      const isHome = oppRaw.startsWith('vs')
      const oppAbbrev = oppRaw.replace(/^(vs|@)\s*/, '').trim()
      const teamAbbrev = (sal.team || '').toUpperCase()
      gameStateMap[sal.espn_player_id] = {
        gameStartsAt: sal.game_starts_at, status,
        headshot_url: sal.headshot_url, team: sal.team, opponent: sal.opponent,
        position: sal.position,
        homeAbbrev: teamAbbrev && oppAbbrev ? (isHome ? teamAbbrev : oppAbbrev) : null,
        awayAbbrev: teamAbbrev && oppAbbrev ? (isHome ? oppAbbrev : teamAbbrev) : null,
      }
    }
  }

  // Fetch live game period/clock by matching game_starts_at
  const { data: sportRow } = await supabase.from('sports').select('id').eq('key', 'basketball_nba').single()
  if (sportRow) {
    // Only match games from today (±1 day buffer for late-night games)
    const todayStart = new Date(date + 'T00:00:00-05:00')
    const todayEnd = new Date(todayStart.getTime() + 36 * 60 * 60 * 1000)
    const { data: liveGames } = await supabase
      .from('games')
      .select('starts_at, period, clock, status, home_team, away_team, live_home_score, live_away_score, home_score, away_score')
      .eq('sport_id', sportRow.id)
      .in('status', ['live', 'final'])
      .gte('starts_at', todayStart.toISOString())
      .lte('starts_at', todayEnd.toISOString())

    // Build abbreviation lookup from ESPN scoreboard for accurate matchups
    const teamAbbrevsInGames = {} // full team name → abbreviation
    const abbrevToGame = {} // team abbreviation → game data
    for (const game of liveGames || []) {
      // Extract abbreviations by matching against all known teams
      for (const [abbrev, nickname] of Object.entries({
        ATL: 'Hawks', BOS: 'Celtics', BKN: 'Nets', CHA: 'Hornets', CHI: 'Bulls',
        CLE: 'Cavaliers', DAL: 'Mavericks', DEN: 'Nuggets', DET: 'Pistons', GSW: 'Warriors',
        HOU: 'Rockets', IND: 'Pacers', LAC: 'Clippers', LAL: 'Lakers',
        MEM: 'Grizzlies', MIA: 'Heat', MIL: 'Bucks', MIN: 'Timberwolves', NOP: 'Pelicans',
        NYK: 'Knicks', OKC: 'Thunder', ORL: 'Magic', PHI: '76ers', PHX: 'Suns',
        POR: 'Trail Blazers', SAC: 'Kings', SAS: 'Spurs', TOR: 'Raptors', UTA: 'Jazz', WAS: 'Wizards',
      })) {
        if (game.home_team?.includes(nickname)) {
          abbrevToGame[abbrev] = { ...game, homeAbbrev: abbrev }
        }
        if (game.away_team?.includes(nickname)) {
          abbrevToGame[abbrev] = { ...game, awayAbbrev: abbrev }
        }
      }
    }

    // Also handle GS vs GSW, NO vs NOP, NY vs NYK, SA vs SAS
    const ABBREV_ALIASES = { GS: 'GSW', NO: 'NOP', NY: 'NYK', SA: 'SAS', WSH: 'WAS' }

    for (const [espnId, gs] of Object.entries(gameStateMap)) {
      if (gs.team) {
        const normalizedTeam = ABBREV_ALIASES[gs.team.toUpperCase()] || gs.team.toUpperCase()
        const match = abbrevToGame[normalizedTeam]
        if (match) {
          gs.status = match.status
          gs.period = match.period
          gs.clock = match.clock
          gs.homeScore = match.live_home_score ?? match.home_score ?? 0
          gs.awayScore = match.live_away_score ?? match.away_score ?? 0
          // Store abbreviations directly — parse from opponent field
          const oppRaw = gs.opponent || ''
          const isHome = oppRaw.startsWith('vs')
          const oppAbbrev = oppRaw.replace(/^(vs|@)\s*/, '').trim()
          gs.homeAbbrev = isHome ? normalizedTeam : oppAbbrev
          gs.awayAbbrev = isHome ? oppAbbrev : normalizedTeam
        }
      }
    }
  }

  // Fetch player stats for today (used for game status detection + stat breakdowns)
  const playerStatsMap = {}
  if (allEspnIds.length) {
    const { data: stats } = await supabase
      .from('nba_dfs_player_stats')
      .select('espn_player_id, fantasy_points, minutes_played, points, rebounds, assists, steals, blocks, turnovers, three_pointers_made')
      .eq('game_date', date)
      .eq('season', s)
      .in('espn_player_id', [...new Set(allEspnIds)])

    for (const stat of stats || []) {
      playerStatsMap[stat.espn_player_id] = {
        pts: stat.points || 0,
        reb: stat.rebounds || 0,
        ast: stat.assists || 0,
        stl: stat.steals || 0,
        blk: stat.blocks || 0,
        to: stat.turnovers || 0,
        threes: stat.three_pointers_made || 0,
        min: stat.minutes_played || 0,
        fpts: Number(stat.fantasy_points) || 0,
      }
      if (gameStateMap[stat.espn_player_id]) {
        gameStateMap[stat.espn_player_id].hasStats = true
      }
    }
  }

  // Fetch scoreboard to get actual live/final status
  const dateStr = date.replace(/-/g, '')
  let gameStatuses = {} // team abbreviation -> 'pre' | 'in' | 'post'
  try {
    const espnRes = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${dateStr}`)
    if (espnRes.ok) {
      const espnData = await espnRes.json()
      for (const event of espnData.events || []) {
        const comp = event.competitions?.[0]
        if (!comp) continue
        const statusType = comp.status?.type?.name || event.status?.type?.name
        let state = 'pre'
        if (['STATUS_IN_PROGRESS', 'STATUS_END_PERIOD', 'STATUS_HALFTIME', 'STATUS_OVERTIME'].includes(statusType)) state = 'in'
        else if (['STATUS_FINAL', 'STATUS_FULL_TIME'].includes(statusType)) state = 'post'

        for (const c of comp.competitors || []) {
          const abbrev = c.team?.abbreviation
          if (abbrev) gameStatuses[abbrev] = state
        }
      }
    }
  } catch { /* ignore */ }

  // Map team abbreviations to player game states
  // Get player teams from salaries
  if (allEspnIds.length) {
    const { data: playerTeams } = await supabase
      .from('nba_dfs_salaries')
      .select('espn_player_id, team')
      .eq('game_date', date)
      .in('espn_player_id', [...new Set(allEspnIds)])

    for (const pt of playerTeams || []) {
      const teamState = gameStatuses[pt.team]
      if (teamState && gameStateMap[pt.espn_player_id]) {
        gameStateMap[pt.espn_player_id].status = teamState === 'in' ? 'live' : teamState === 'post' ? 'final' : 'upcoming'
      }
    }
  }

  // Check if all games today are final
  const allTeamStates = Object.values(gameStatuses)
  const anyLive = allTeamStates.some((s) => s === 'in')
  const allFinal = allTeamStates.length > 0 && allTeamStates.every((s) => s === 'post')

  // Get first tip-off time today
  const { data: firstTipoff } = await supabase
    .from('nba_dfs_salaries')
    .select('game_starts_at')
    .eq('game_date', date)
    .not('game_starts_at', 'is', null)
    .order('game_starts_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  // NBA game duration ~150 minutes
  const GAME_DURATION_MIN = 150

  // Fetch current injury statuses for all rostered players
  const injuryMap = {}
  if (allEspnIds.length) {
    try {
      const pool = await getNBAPlayerPool(date)
      for (const p of pool || []) {
        if (p.espn_player_id) injuryMap[p.espn_player_id] = p.injury_status || null
      }
    } catch { /* ignore */ }
  }

  // Canonical slot order so the live roster matches the roster tab
  const SLOT_ORDER = ['PG1', 'PG2', 'SG1', 'SG2', 'SF1', 'SF2', 'PF1', 'PF2', 'C']
  const slotOrderIdx = (s) => {
    const idx = SLOT_ORDER.indexOf(s)
    return idx === -1 ? 99 : idx
  }

  // Build response
  const result = members.map((m) => {
    const roster = rosterMap[m.user_id]
    const isMe = m.user_id === req.user.id
    let minutesRemaining = 0

    const slots = (roster?.nba_dfs_roster_slots || []).slice().sort((a, b) => slotOrderIdx(a.roster_slot) - slotOrderIdx(b.roster_slot)).map((slot) => {
      const gs = gameStateMap[slot.espn_player_id] || { status: 'upcoming' }
      const visible = isMe || allFinal || gs.status === 'live' || gs.status === 'final'

      // Estimate minutes remaining for this player
      if (gs.status === 'upcoming') {
        minutesRemaining += GAME_DURATION_MIN
      } else if (gs.status === 'live' && gs.gameStartsAt) {
        const elapsed = (now - new Date(gs.gameStartsAt)) / 60000
        minutesRemaining += Math.max(0, GAME_DURATION_MIN - elapsed)
      }
      // final = 0 remaining

      const hasGameStats = (gs.status === 'live' || gs.status === 'final') && visible
      return {
        roster_slot: slot.roster_slot,
        player_name: visible ? slot.player_name : '????',
        espn_player_id: visible ? slot.espn_player_id : null,
        headshot_url: visible ? (gs.headshot_url || null) : null,
        // Carried so the live view can open the player modal straight from a
        // roster row. It reads team for the header colour and position for the
        // subtitle; espn_player_id above is the lookup key. Gated on `visible`
        // like everything else — a hidden slot must not leak who is in it.
        team: visible ? (gs.team || null) : null,
        position: visible ? (gs.position || null) : null,
        salary: visible ? slot.salary : null,
        points_earned: gs.status === 'live' || gs.status === 'final' ? Number(slot.points_earned) || 0 : 0,
        game_status: gs.status,
        game_period: gs.period || null,
        game_clock: gs.clock || null,
        team: visible ? (gs.team || null) : null,
        opponent: visible ? (gs.opponent || null) : null,
        home_team: gs.homeAbbrev || null,
        away_team: gs.awayAbbrev || null,
        home_score: gs.homeScore ?? null,
        away_score: gs.awayScore ?? null,
        stats: hasGameStats ? (playerStatsMap[slot.espn_player_id] || null) : null,
        injury_status: visible ? (injuryMap[slot.espn_player_id] || null) : null,
      }
    })

    const totalPoints = slots.reduce((sum, s) => sum + (s.points_earned || 0), 0)
    const hasLive = slots.some((s) => s.game_status === 'live')
    const allDone = slots.length > 0 && slots.every((s) => s.game_status === 'final')
    const userStatus = allDone ? 'final' : hasLive ? 'live' : 'upcoming'

    return {
      user: m.users,
      user_id: m.user_id,
      total_points: totalPoints,
      status: userStatus,
      has_roster: !!roster,
      minutes_remaining: Math.round(minutesRemaining),
      slots,
    }
  })

  // Sort by total points descending
  result.sort((a, b) => b.total_points - a.total_points)

  res.json({
    members: result,
    any_live: anyLive,
    all_final: allFinal,
    first_tipoff: firstTipoff?.game_starts_at || null,
  })
})

// Look up ESPN player ID by name (for connecting props to game logs)
router.get('/player/lookup', async (req, res) => {
  const { name, sport } = req.query
  if (!name) return res.status(400).json({ error: 'name required' })

  // Names come in two shapes across our data pipelines:
  //   "J.T. Ginn"   — most tables (ESPN roster feed uses initials-with-dots)
  //   "JT Ginn"     — some prop sources strip the dots
  // Build a small set of variants so an ilike search covers either shape:
  //   original name, dots-stripped, and dots-inserted between run-together
  //   leading capitals. Dedup to avoid pointless duplicate queries.
  const normalized = name.replace(/\./g, '') // "J.T. Ginn" → "JT Ginn"
  // Insert dots between leading run of capitals: "JT Ginn" → "J.T. Ginn"
  const dotified = name.replace(/^([A-Z]{2,4})(\s)/, (_, caps, ws) =>
    caps.split('').join('.') + '.' + ws
  )
  // Generational suffixes. The odds feed writes "Kenneth Walker III" and
  // "Travis Etienne Jr." where nfl_players has the bare surname, so the ilike
  // matched nothing, the lookup returned no player, and tapping the headshot
  // on those prop cards did nothing at all — the modal renders only when a
  // lookup resolves, so the failure was completely silent.
  //
  // 21 of the 467 NFL prop names differ from our roster by a suffix alone.
  // Stripped LAST in the variant list so an exact match still wins: there are
  // real players whose stored name keeps the suffix.
  const SUFFIX_RE = /\s+(?:jr|sr|ii|iii|iv|v)\.?$/i
  const desuffixed = name.replace(SUFFIX_RE, '').trim()
  // Apostrophes. The odds feed writes "Tre Harris" where nfl_players stores
  // "Tre' Harris", so an ilike on the feed's spelling matched nothing and his
  // prop headshot simply did nothing when tapped — the modal only renders
  // once a lookup resolves, so the failure is silent. Both directions are
  // covered: strip ours to match theirs, and search ours with a wildcard
  // where the apostrophe would sit.
  const deapostrophed = name.replace(/['\u2019]/g, '').trim()
  const nameVariants = [...new Set([name, normalized, dotified, desuffixed, deapostrophed].filter(Boolean))]

  // NFL players live in nfl_players, not a DFS salaries table. When the
  // request is for NFL, look there first so the prop modal gets a real
  // espn_player_id and the recent-games gamelog can fire.
  if (sport === 'americanfootball_nfl') {
    let data = null
    for (const variant of nameVariants) {
      const r = await supabase
        .from('nfl_players')
        .select('id, espn_id, full_name, headshot_url, team, position')
        .ilike('full_name', `%${variant}%`)
        .not('team', 'is', null)
        .limit(1)
        .maybeSingle()
      if (r.data) { data = r.data; break }
      // Apostrophe the other way round: the feed's "Tre Harris" has to find
      // our "Tre' Harris". A wildcard between every character would be far
      // too loose, so this only tries it where a space sits in the feed name.
      if (variant.includes(' ')) {
        const loose = variant.replace(/ /g, '% ')
        const r2 = await supabase
          .from('nfl_players')
          .select('id, espn_id, full_name, headshot_url, team, position')
          .ilike('full_name', `%${loose}%`)
          .not('team', 'is', null)
          .limit(1)
          .maybeSingle()
        if (r2.data) { data = r2.data; break }
      }
    }

    if (data) {
      return res.json({
        espn_player_id: data.espn_id,
        // The SLEEPER id, which this did not return — and without it the
        // modal had nothing to ask for a gamelog with whenever espn_id was
        // null. That is 1,624 of 2,192 rostered players (74%), so three
        // quarters of NFL prop modals opened on "No games available" despite
        // us holding the player's team, schedule and stats all along.
        //
        // The gamelog route already understands a Sleeper id: it resolves
        // espn_id where one exists, refuses to fetch ESPN with a Sleeper id
        // where one doesn't (blank beats wrong), and still renders the
        // schedule and our own stats either way.
        sleeper_player_id: data.id,
        player_name: data.full_name,
        headshot_url: data.headshot_url,
        team: data.team,
        position: data.position,
      })
    }
  }

  // Try the salaries table that matches the sport first, then fall back to
  // the other two. WNBA was previously missing here, so WNBA prop modals
  // fell through to the headshot-only branch and never got an espn_player_id
  // — breaking the recent-games gamelog fetch.
  const TABLE_BY_SPORT = {
    basketball_nba: 'nba_dfs_salaries',
    basketball_wnba: 'wnba_dfs_salaries',
    baseball_mlb: 'mlb_dfs_salaries',
  }
  const primaryTable = TABLE_BY_SPORT[sport]
  const allTables = ['nba_dfs_salaries', 'wnba_dfs_salaries', 'mlb_dfs_salaries']
  const tableOrder = primaryTable
    ? [primaryTable, ...allTables.filter((t) => t !== primaryTable)]
    : allTables

  for (const table of tableOrder) {
    let data = null
    for (const variant of nameVariants) {
      const r = await supabase
        .from(table)
        .select('espn_player_id, player_name, headshot_url, team, position')
        .ilike('player_name', `%${variant}%`)
        .order('game_date', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (r.data) { data = r.data; break }
    }

    if (data) return res.json(data)
  }

  // Fallback: look up headshot from ESPN cache for other sports
  const sportPath = ESPN_SPORT_PATHS[sport] || 'basketball/nba'
  const { refreshPlayerHeadshotCache, getPlayerHeadshotUrl } = await import('../services/espnService.js')
  await refreshPlayerHeadshotCache(sportPath)
  const headshot = getPlayerHeadshotUrl(name, sportPath)

  if (headshot) {
    return res.json({ player_name: name, headshot_url: headshot, team: null, position: null, espn_player_id: null })
  }

  return res.status(404).json({ error: 'Player not found' })
})

// ESPN sport paths for game logs
const ESPN_SPORT_PATHS = {
  basketball_nba: 'basketball/nba',
  basketball_wnba: 'basketball/wnba',
  // College basketball parses on the NBA fallback already — ESPN's labels
  // are byte-identical (MIN FG FG% 3PT 3P% FT FT% REB AST BLK STL PF TO
  // PTS), so unlike college football this needed no parser fork.
  basketball_ncaab: 'basketball/mens-college-basketball',
  baseball_mlb: 'baseball/mlb',
  americanfootball_nfl: 'football/nfl',
  americanfootball_ncaaf: 'football/college-football',
  icehockey_nhl: 'hockey/nhl',
}

// NBA stat columns for game log
const NBA_GAME_COLS = (statMap) => ({
  pts: parseInt(statMap.PTS) || 0,
  reb: parseInt(statMap.REB) || 0,
  ast: parseInt(statMap.AST) || 0,
  stl: parseInt(statMap.STL) || 0,
  blk: parseInt(statMap.BLK) || 0,
  to: parseInt(statMap.TO) || 0,
  min: parseInt(statMap.MIN) || 0,
  threes: statMap['3PT'] || '0',
  fg: statMap.FG || '0',
})

// MLB stat columns for game log
const MLB_GAME_COLS = (statMap) => ({
  ab: parseInt(statMap.AB) || 0,
  h: parseInt(statMap.H) || 0,
  r: parseInt(statMap.R) || 0,
  hr: parseInt(statMap.HR) || 0,
  rbi: parseInt(statMap.RBI) || 0,
  bb: parseInt(statMap.BB) || 0,
  so: parseInt(statMap.SO) || 0,
  sb: parseInt(statMap.SB) || 0,
  avg: statMap.AVG || '.000',
})

// Separate parser for MLB pitcher game logs — ESPN returns different
// columns (IP, ER, K, etc.) for pitchers than for hitters. We don't
// pull `result` here on purpose — the outer mapper already sets it
// from `detail.gameResult` (the team's W/L). Pitcher decision is
// often blank for no-decision starts; falling back to team result
// keeps the left column populated.
const MLB_PITCHER_GAME_COLS = (statMap) => ({
  ip: statMap.IP || '0.0',
  h: parseInt(statMap.H) || 0,
  r: parseInt(statMap.R) || 0,
  er: parseInt(statMap.ER) || 0,
  bb: parseInt(statMap.BB) || 0,
  k: parseInt(statMap.K || statMap.SO) || 0,
  hr: parseInt(statMap.HR) || 0,
  era: statMap.ERA || '0.00',
})

// NFL stat columns for game log
const NFL_GAME_COLS = (statMap) => ({
  // Offense
  // Section-qualified keys first (see the statMap builder) — ESPN sends bare
  // YDS/TD inside each group, so `rush.YDS` and `rec.YDS` are the only way to
  // tell 41 rushing yards from 24 receiving yards. The RYDS / Rec YDS spellings
  // are kept as fallbacks; they appear in some older payload shapes.
  pass_yds: parseInt(statMap['pass.YDS'] ?? statMap['PYDS'] ?? statMap['Pass YDS']) || 0,
  pass_td: parseInt(statMap['pass.TD'] ?? statMap['PTD'] ?? statMap['Pass TD']) || 0,
  int: parseInt(statMap['INT']) || 0,
  // Carries. The client's RB game log has had a CAR column since 071ebd99,
  // but this mapper never produced the key, so every row rendered a dash —
  // only the our-stats fallback below (which runs just when ESPN returns
  // nothing) was supplying it. ESPN labels rushing attempts 'CAR'
  // (names: 'rushingAttempts'), and CAR appears once per row, so the flat key
  // is safe — the statMap builder lists it among the unambiguous ones it
  // deliberately keeps unqualified.
  rush_att: parseInt(statMap['CAR'] ?? statMap['rush.CAR'] ?? statMap['ATT']) || 0,
  rush_yds: parseInt(statMap['rush.YDS'] ?? statMap['RYDS'] ?? statMap['Rush YDS']) || 0,
  rush_td: parseInt(statMap['rush.TD'] ?? statMap['RTD'] ?? statMap['Rush TD']) || 0,
  rec: parseInt(statMap['REC']) || 0,
  rec_yds: parseInt(statMap['rec.YDS'] ?? statMap['RECYDS'] ?? statMap['Rec YDS']) || 0,
  rec_td: parseInt(statMap['rec.TD'] ?? statMap['RECTD'] ?? statMap['Rec TD']) || 0,
  // Defense (IDP). ESPN's gamelog labels use TOT/SOLO/AST for tackles, SACK
  // for sacks, and INT/PD/FF/FR for turnovers.
  //
  // def_int is emitted even though `int` above already carries the same
  // ESPN column. The old comment said the offense `int` key could be reused
  // because "the client branches by position group" — but the client's IDP
  // column config asks for def_int, which this payload never contained, so
  // the INT column rendered BLANK for every defender including ones with
  // interceptions. The sibling gamelog builder further down already emits
  // def_int; these two disagreed.
  //
  // Added ALONGSIDE `int` rather than renaming it: the server redeploys in
  // seconds while shipped app bundles keep asking for whichever key they
  // were built against, so both have to keep working.
  def_int: parseInt(statMap['INT']) || 0,
  def_tackles_solo: parseInt(statMap['SOLO']) || 0,
  def_tackles_ast: parseInt(statMap['AST']) || 0,
  def_sack: parseFloat(statMap['SACK']) || 0,
  // ESPN currently labels tackles-for-loss as 'STF' (Stuffs) in their
  // gamelog schema, but accept 'TFL' too in case they normalize to the
  // more common NFL-official label (used everywhere else in the industry).
  def_tfl: parseFloat(statMap['TFL'] ?? statMap['STF']) || 0,
  def_pass_def: parseInt(statMap['PD']) || 0,
  def_ff: parseInt(statMap['FF']) || 0,
  def_fum_rec: parseInt(statMap['FR']) || 0,
})

// Columns we can serve a game log from WITHOUT ESPN, straight out of
// nfl_player_stats. Shared by both no-ESPN paths below.
const NFL_OUR_STATS_SELECT =
  'week, pass_yd, pass_td, pass_int, rush_att, rush_yd, rush_td, rec, rec_yd, rec_td, fum_lost, ' +
  'def_sack, def_int, def_fum_rec, def_td, def_safety, def_pts_allowed, fgm, fgm_50_plus, ' +
  'fgmiss_0_39, fgmiss_40_49, fgmiss_50_plus, xpm'

function nflStatRowToGameCols(r) {
  return {
    pass_yds: Number(r.pass_yd) || 0,
    pass_td: r.pass_td || 0,
    int: r.pass_int || 0,
    rush_att: r.rush_att || 0,
    rush_yds: Number(r.rush_yd) || 0,
    rush_td: r.rush_td || 0,
    rec: r.rec || 0,
    rec_yds: Number(r.rec_yd) || 0,
    rec_td: r.rec_td || 0,
    fum: r.fum_lost || 0,
    def_sack: Number(r.def_sack) || 0,
    def_int: r.def_int || 0,
    def_fum_rec: r.def_fum_rec || 0,
    def_td: r.def_td || 0,
    def_safety: r.def_safety || 0,
    def_pts_allowed: r.def_pts_allowed ?? null,
    fgm: r.fgm || 0,
    fgm_50_plus: r.fgm_50_plus || 0,
    fgmiss: (r.fgmiss_0_39 || 0) + (r.fgmiss_40_49 || 0) + (r.fgmiss_50_plus || 0),
    xpm: r.xpm || 0,
  }
}

/**
 * Merge our own weekly stats onto schedule rows. Weeks we have no stats for
 * are returned untouched, so future games still render as empty schedule rows.
 *
 * Returns { rows, matchedWeeks } — callers that need "only the weeks he has
 * actually played" filter on matchedWeeks rather than sniffing for the
 * presence of a stat field, which would misread a legitimate zero.
 */
async function attachOurNflStats(scheduleRows, playerId, seasonYear) {
  const rows = scheduleRows || []
  if (!playerId || !rows.length) return { rows, matchedWeeks: new Set() }
  const { data: ourStats } = await supabase
    .from('nfl_player_stats')
    .select(NFL_OUR_STATS_SELECT)
    .eq('player_id', playerId)
    .eq('season', seasonYear)
  if (!ourStats?.length) return { rows, matchedWeeks: new Set() }
  const byWeek = new Map(ourStats.map((r) => [r.week, r]))
  const matchedWeeks = new Set()
  const merged = rows.map((row) => {
    const r = byWeek.get(row.week)
    if (!r) return row
    matchedWeeks.add(row.week)
    return { ...row, ...nflStatRowToGameCols(r) }
  })
  return { rows: merged, matchedWeeks }
}

// Player game log — last 10 games (supports NBA, MLB, and NFL)
router.get('/player/:espnId/gamelog', async (req, res) => {
  const { espnId: rawId } = req.params
  const sport = req.query.sport || 'basketball_nba'
  const espnPath = ESPN_SPORT_PATHS[sport] || 'basketball/nba'

  // For NFL the path param may be a Sleeper id (single-stat contests like
  // Sacks/Ints/Tackles/Receptions key on sleeper_player_id). nfl_players
  // stores the ESPN equivalent in `espn_id`, so resolve it here. The
  // blurb lookup below still keys on the original path param because
  // admin blurbs for NFL are stored under the Sleeper id.
  let espnId = rawId
  let blurbLookupId = rawId
  let nflPlayerTeam = null
  let nflPlayerByeWeek = null
  if (sport === 'americanfootball_nfl') {
    // Sleeper ids and ESPN athlete ids are BOTH numeric strings with no
    // shared structure, so an id alone is ambiguous. Callers that hold an
    // ESPN id (the scoreboard stat-leaders rows) pass id_type=espn.
    //
    // Without this the route matched nfl_players.id === <espn id> and
    // silently picked up a different player: ESPN 12483 is Matthew Stafford,
    // but Sleeper 12483 is Jack Bech, so Stafford's modal rendered the
    // RAIDERS' schedule and found no blurb (NFL blurbs key on Sleeper id).
    const byEspnId = req.query.id_type === 'espn'
    let { data: nflRow } = await supabase
      .from('nfl_players')
      .select('id, espn_id, team, bye_week')
      .eq(byEspnId ? 'espn_id' : 'id', rawId)
      .maybeSingle()

    // Only 47% of nfl_players rows have espn_id set (1,998 ACTIVE players
    // don't), so an ESPN-id lookup misses more often than it hits — James
    // Cook is in the table with espn_id NULL. Fall back to the name the
    // caller already has, narrowed by team when supplied so common names
    // don't collide. Read-only; the null espn_id columns are left alone.
    if (byEspnId && !nflRow && req.query.name) {
      // ESPN and Sleeper disagree on generational suffixes — ESPN says
      // "James Cook III", nfl_players says "James Cook" — so an exact match
      // misses. Strip the suffix and match on the base name.
      const baseName = String(req.query.name)
        .replace(/\s+(Jr\.?|Sr\.?|I{2,3}|IV|V)$/i, '')
        .trim()
      let q = supabase
        .from('nfl_players')
        .select('id, espn_id, team, bye_week')
        .ilike('full_name', baseName)
      if (req.query.team) q = q.eq('team', req.query.team)
      const { data: byName } = await q.limit(2)
      // Ambiguous match (same name, no team given) is worse than none —
      // showing the wrong player's schedule is the bug we're fixing.
      if (byName?.length === 1) nflRow = byName[0]
    }

    if (byEspnId) {
      // rawId already IS the ESPN id; the row only supplies team/bye and the
      // Sleeper id that blurbs are stored under.
      if (nflRow?.id) blurbLookupId = nflRow.id
    } else if (nflRow?.espn_id) {
      espnId = nflRow.espn_id
    } else {
      // Sleeper id in, no espn_id on file. Falling through left espnId as
      // the SLEEPER id and fetched ESPN's gamelog with it — which does not
      // fail, it silently returns a DIFFERENT PLAYER. Sleeper 8329 is Devin
      // Lloyd; ESPN 8329 is Brett Pierce, retired, so Lloyd's modal showed
      // an empty week 1 and would have shown Pierce's stats had he any.
      //
      // enrichEspnIds now covers ~96% of active players (was 26%), but the
      // tail is real: newly signed players exist here before the next
      // enrichment run. Blank beats wrong, so refuse the lookup instead of
      // guessing. The schedule/bye portion of the modal still renders off
      // nflRow below.
      logger.warn(
        { sleeperId: rawId, team: nflRow?.team },
        'NFL gamelog skipped — player has no espn_id, refusing to fetch with a Sleeper id',
      )
      espnId = null
    }
    if (nflRow?.team) nflPlayerTeam = nflRow.team
    if (nflRow?.bye_week) nflPlayerByeWeek = nflRow.bye_week
  } else if (sport === 'baseball_mlb') {
    // Two-way players (Ohtani) have a -P suffix on the pitcher row so it
    // doesn't collide with the hitter row in mlb_dfs_salaries. ESPN's
    // gamelog API uses the real athlete ID with no suffix — strip it.
    espnId = rawId.replace(/-P$/, '')
  }

  // Helper — fetch one season's gamelog from ESPN. Returns parsed JSON
  // or null. Pulled out so we can backfill from prior season when the
  // current season is sparse (returning-from-IL players, early career,
  // offseason snapshots).
  async function fetchGamelogJson(year) {
    const param = year ? `?season=${year}` : ''
    try {
      const r = await fetch(`https://site.api.espn.com/apis/common/v3/sports/${espnPath}/athletes/${espnId}/gamelog${param}`)
      if (!r.ok) return null
      return await r.json()
    } catch {
      return null
    }
  }

  // `skipPreseason` exists for the NBA. On opening day a player's current
  // season holds nothing BUT exhibition games — Devin Vassell had 4 — and
  // counting those as "this season has games" would both suppress the
  // prior-season backfill and mix October exhibitions into a log people read
  // to price props. ESPN marks them only in the season type's displayName
  // ("2026-27 Preseason"); there is no type id to key off.
  function eventsFromGamelog(data, { skipPreseason = false } = {}) {
    const out = []
    for (const seasonType of data?.seasonTypes || []) {
      if (skipPreseason && /preseason/i.test(seasonType.displayName || '')) continue
      for (const cat of seasonType.categories || []) {
        for (const ev of cat.events || []) out.push(ev)
      }
    }
    return out
  }

  try {
    const isNBA = sport === 'basketball_nba'
    // ESPN labels an NBA season by the year it ENDS, so the calendar year is
    // the PREVIOUS season from October onward. See utils/nbaSeason.js.
    const seasonYear = espnSeasonYear(sport)
    // The season param is ALWAYS sent now.
    //
    // The NBA used to send none, on the belief that ESPN's gamelog "returns
    // the current season by default". It does not: on 2026-10-20, opening day
    // of the 2026-27 season, the default still served all 95 games of 2025-26
    // including the playoffs. Left alone, every NBA player modal would have
    // shown last season's log deep into the new one, with nothing on screen
    // to tell a user which season they were reading.
    // Which season we ENDED UP showing — the backfill below can move it. The
    // season averages must be fetched for the same one, or the modal pairs a
    // log from one season with a GP from another.
    let effectiveSeason = seasonYear
    const response = await fetch(`https://site.api.espn.com/apis/common/v3/sports/${espnPath}/athletes/${espnId}/gamelog?season=${seasonYear}`)
    if (!response.ok) {
      // This is the branch that silently produces "No games available" for
      // every non-NFL sport, and it was the one path with no logging at all
      // — so an ESPN outage, a rate-limit, or a bad id all looked identical
      // to a player simply having no games. Log the status.
      logger.warn({ rawId, espnId, sport, status: response.status, url: response.url }, 'ESPN gamelog fetch not OK')
      // Instead of bailing straight to empty, still
      // synthesize NFL upcoming-week rows from nfl_schedule so the
      // modal at least shows the player's remaining schedule (matches
      // the FF modal's behavior for players ESPN hasn't logged yet).
      const blurbSport = ({
        basketball_nba: 'nba',
        basketball_wnba: 'wnba',
        baseball_mlb: 'mlb',
        americanfootball_nfl: 'nfl',
      })[sport] || null
      let blurbs = []
      if (blurbSport) {
        try {
          const { getPublishedBlurbsForPlayer } = await import('../services/playerBlurbService.js')
          blurbs = await getPublishedBlurbsForPlayer(blurbLookupId, 10, blurbSport)
        } catch { /* blurbs are best-effort */ }
      }
      let fallbackGames = []
      if (sport === 'americanfootball_nfl' && nflPlayerTeam) {
        const { data: schedRows } = await supabase
          .from('nfl_schedule')
          .select('week, game_date, home_team, away_team')
          .eq('season', seasonYear)
        const mine = (schedRows || []).filter((r) => r.home_team === nflPlayerTeam || r.away_team === nflPlayerTeam)
        fallbackGames = mine.map((r) => {
          const isHome = r.home_team === nflPlayerTeam
          return { week: r.week, date: r.game_date, opponent: isHome ? r.away_team : r.home_team, is_home: isHome, result: null, fantasy_pts: null }
        })
        if (nflPlayerByeWeek && !fallbackGames.some((g) => g.week === nflPlayerByeWeek)) {
          fallbackGames.push({ week: nflPlayerByeWeek, date: null, opponent: null, is_home: null, on_bye: true, result: null, fantasy_pts: null })
        }
        fallbackGames.sort((a, b) => (a.week ?? 999) - (b.week ?? 999))

        // Attach the stats we already hold. This branch used to return the
        // schedule and nothing else, and it is the ONLY branch a team defense
        // can reach: a D/ST has no espn_id (nfl_players keys it by team
        // abbreviation), so the ESPN athlete fetch above is always for
        // /athletes/null/ and never succeeds. The nfl_player_stats fallback
        // written for exactly this case sits ~180 lines below, after this
        // early return, so no defense ever reached it — every D/ST modal
        // showed a full schedule with a dash in every stat column.
        //
        // It also helps any offensive player ESPN 404s or rate-limits on,
        // which previously degraded to a bare schedule for the same reason.
        fallbackGames = (await attachOurNflStats(fallbackGames, blurbLookupId, seasonYear)).rows
      }
      return res.json({ games: fallbackGames, averages: null, sport, isPitcher: false, blurbs, blurb: blurbs[0] || null })
    }
    const data = await response.json()

    const labels = data.labels || []
    const eventsMap = { ...(data.events || {}) }
    // Pull games from EVERY season type — regular season, playoffs,
    // play-in, whatever ESPN exposes. The sort-by-date-desc below then
    // surfaces the actual most recent games to the top.
    const allGames = eventsFromGamelog(data, { skipPreseason: isNBA })

    const isMLB = sport === 'baseball_mlb'
    const isNFL = sport === 'americanfootball_nfl'
    // Backfill from prior season ONLY when the current season is empty
    // (offseason, just-called-up rookie, returning-from-IL with no games
    // back yet). Previous threshold of <10 misled users mid-season — e.g.
    // an early-WNBA player with 5 GP this year showed 5 current + 5
    // prior-season games mashed together with no separator, contradicting
    // the "5 GP" in Season Averages.
    //
    // NFL is intentionally excluded — this endpoint feeds the single-stat
    // contest modals (Sacks, Ints, Tackles, Receptions, etc.) where prior-
    // season leakage is misleading during preseason. FF draft still gets
    // last year's stats through a different route by design.
    //
    // This is the branch that carries an NBA player through opening week: the
    // new season is empty (or preseason-only), so we show last season's log
    // until real games exist — and stop the moment they do.
    if (allGames.length === 0 && !isNFL) {
      const prior = await fetchGamelogJson(seasonYear - 1)
      if (prior) {
        const priorGames = eventsFromGamelog(prior, { skipPreseason: isNBA })
        if (priorGames.length) {
          Object.assign(eventsMap, prior.events || {})
          allGames.push(...priorGames)
          effectiveSeason = seasonYear - 1
        }
      }
    }
    // Detect MLB pitchers by the presence of IP (innings pitched) in the
    // gamelog labels — ESPN uses pitching columns for pitchers, batting for
    // everyone else.
    const isPitcher = isMLB && labels.includes('IP')
    // College football parses with the SAME columns as the NFL — ESPN's
    // labels are near-identical (CMP ATT YDS CMP% TD INT LNG SACK RTG QBR
    // CAR YDS AVG TD LNG; college merely omits passing AVG), and the
    // section-anchor logic below keys off CMP/ATT/CAR, which both carry.
    //
    // Without this an NCAAF player fell through to NBA_GAME_COLS and his
    // passing yards were read as points — the modal would have opened and
    // rendered confidently wrong basketball stats, which is worse than not
    // opening at all.
    const isFootball = isNFL || sport === 'americanfootball_ncaaf'
    const colParser = isPitcher
      ? MLB_PITCHER_GAME_COLS
      : isMLB ? MLB_GAME_COLS
      : isFootball ? NFL_GAME_COLS
      : NBA_GAME_COLS

    // Sort by date descending so traded players show most recent games first
    allGames.sort((a, b) => {
      const dateA = eventsMap[a.eventId]?.gameDate || ''
      const dateB = eventsMap[b.eventId]?.gameDate || ''
      return dateB.localeCompare(dateA)
    })

    // Football plays a short season — 17 regular + 4 postseason in the NFL,
    // 12 + a conference championship + bowl or playoff games in college — so
    // cap at 25 and surface all of it. Other sports run 60-160 games, where
    // the last 10 is the useful window.
    //
    // College was in the 10 bucket with basketball and baseball, which cut
    // Nate Sheppard's season off at week 3 of 13 on a modal whose whole job
    // is the season. The modal body already scrolls (max-h-[85vh]
    // overflow-y-auto), so the extra rows need nothing from the client.
    const gameCap = isFootball ? 25 : 10
    // Per-game DFS fantasy points for sports we score. Non-fantasy
    // contest surfaces ignore the field; DFS modals render it.
    let fptsFn = null
    if (sport === 'basketball_nba') fptsFn = calculateNBAFantasyPoints
    else if (sport === 'basketball_wnba') fptsFn = calculateWNBAFantasyPoints
    else if (sport === 'baseball_mlb') fptsFn = isPitcher ? mlbPitcherGameFpts : mlbBatterGameFpts

    // For NFL, build a game-date → week map so we can label each row
    // "W1", "W2", etc. matching the fantasy football modal. Only pulls
    // the current season's schedule; games outside that window fall
    // back to null week (rare — e.g. Hall of Fame preseason).
    //
    // ALSO collect this player's team schedule (home_team/away_team ==
    // their team) so we can synthesize upcoming-week rows for weeks
    // ESPN hasn't published gamelog entries for yet — matches how the
    // FF modal shows future opponents pre-kickoff.
    let nflDateToWeek = null
    let nflUpcoming = []
    if (isNFL) {
      const { data: schedRows } = await supabase
        .from('nfl_schedule')
        .select('week, game_date, home_team, away_team')
        .eq('season', seasonYear)
      nflDateToWeek = new Map()
      for (const r of schedRows || []) nflDateToWeek.set(r.game_date, r.week)
      if (nflPlayerTeam) {
        const myGames = (schedRows || []).filter((r) => r.home_team === nflPlayerTeam || r.away_team === nflPlayerTeam)
        nflUpcoming = myGames.map((r) => {
          const isHome = r.home_team === nflPlayerTeam
          return {
            week: r.week,
            date: r.game_date,
            opponent: isHome ? r.away_team : r.home_team,
            is_home: isHome,
            result: null,
            fantasy_pts: null,
          }
        })
      }
    }

    const games = allGames.slice(0, gameCap).map((ev) => {
      const detail = eventsMap[ev.eventId] || {}
      // ESPN's NFL gamelog repeats labels across stat groups — a running
      // back's row is CAR,YDS,AVG,TD,LNG then REC,TGTS,YDS,AVG,TD,LNG. Writing
      // them into a flat map let receiving YDS overwrite rushing YDS and
      // receiving TD overwrite rushing TD, so every RB and WR reported 0
      // rushing yards and 0 touchdowns.
      //
      // Duplicates are therefore ALSO written under a section-qualified key
      // (`rush.YDS`, `rec.YDS`), with the section tracked from the anchor
      // label that opens each group. The flat keys stay for everything that
      // is unambiguous — SOLO, SACK, REC, CAR and the MLB/NBA parsers, none
      // of which repeat.
      const statMap = {}
      let section = null
      const SECTION_ANCHORS = { CMP: 'pass', 'C/ATT': 'pass', ATT: 'pass', CAR: 'rush', REC: 'rec', FUM: 'misc' }
      labels.forEach((l, i) => {
        const v = ev.stats?.[i]
        if (SECTION_ANCHORS[l]) section = SECTION_ANCHORS[l]
        if (!(l in statMap)) statMap[l] = v
        if (section) statMap[`${section}.${l}`] = v
      })
      const parsed = colParser(statMap)
      // Basketball needs TRANSLATING, not just passing along.
      //
      // NBA_GAME_COLS emits short keys (pts/reb/ast/stl/blk/to) because that
      // is what the table renders. calculate{NBA,WNBA}FantasyPoints read long
      // ones (points/rebounds/assists/...). Not a single name matched, so
      // every lookup fell through to `|| 0` and the function dutifully summed
      // nothing — FPTS was 0.0 on every basketball row ever rendered,
      // regardless of the line beside it. An 8/3/3 night scores 16.1.
      //
      // `threes` is ESPN's made-attempted string ("4-9"), so the made half
      // has to be split out; handing the whole string to a multiplication
      // would have produced NaN rather than a wrong number, which at least
      // would have been noticed.
      //
      // MLB is untouched: it passes the raw statMap, whose ESPN labels are
      // what the MLB scorers already read.
      const toFptsInput = (parsedRow) => ({
        points: parsedRow.pts || 0,
        rebounds: parsedRow.reb || 0,
        assists: parsedRow.ast || 0,
        steals: parsedRow.stl || 0,
        blocks: parsedRow.blk || 0,
        turnovers: parsedRow.to || 0,
        three_pointers_made: parseInt(String(parsedRow.threes ?? '0').split('-')[0], 10) || 0,
      })
      const isBasketball = sport === 'basketball_nba' || sport === 'basketball_wnba'
      const fptsArg = sport === 'baseball_mlb' ? statMap : isBasketball ? toFptsInput(parsed) : parsed
      const fpts = fptsFn ? fptsFn(fptsArg) : null
      let week = null
      if (detail.week != null && Number.isFinite(Number(detail.week))) {
        // ESPN states the week outright. Prefer it: it needs no date math and
        // therefore cannot fall into the trap below.
        week = Number(detail.week)
      } else if (nflDateToWeek && detail.gameDate) {
        // gameDate is a UTC instant; nfl_schedule.game_date is an ET CALENDAR
        // date. Slicing the ISO string took the UTC day, so every kickoff
        // after 8 PM ET — the whole Thursday / Sunday / Monday night slate —
        // looked like the NEXT day and matched no week at all. The row then
        // carried week null and never merged into the table, so a player
        // whose only game was the Thursday opener showed an empty line for
        // every week while a 1 PM Sunday player looked fine.
        const day = detail.gameDate.length <= 10
          ? detail.gameDate
          : new Date(detail.gameDate).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
        week = nflDateToWeek.get(day) || null
      }

      // ESPN gamelog events carry the home/away signal in a few
      // different places depending on sport/response version. atVs is
      // usually "vs" or "@"; homeAway when present is "home"/"away";
      // opponent.homeAway is another shape entirely. Check them all.
      const atVs = String(detail.atVs || '').toLowerCase()
      const isHome = detail.homeAway === 'home'
        || detail.opponent?.homeAway === 'home'
        || atVs === 'vs'
        || (atVs && atVs !== '@' ? true : null)

      return {
        date: detail.gameDate || null,
        week,
        opponent: resolveOpponentAbbrev(detail.opponent, sport),
        is_home: typeof isHome === 'boolean' ? isHome : null,
        result: detail.gameResult || null,
        fantasy_pts: fpts != null ? Number(fpts.toFixed(1)) : null,
        ...parsed,
      }
    })

    // For NFL, merge in upcoming weeks from nfl_schedule that ESPN's
    // gamelog didn't cover (weeks with no played gamelog entry yet)
    // plus a dedicated BYE row so the full season's calendar shows
    // continuously — mirrors the FF modal.
    // ESPN is not the only place these numbers live. When its gamelog comes
    // back empty for an NFL player we already hold the same stats in
    // nfl_player_stats — it is what scoring runs on — so fall back to them
    // rather than rendering a column of dashes.
    //
    // Observed 2026-09-29: Emeka Egbuka's modal showed weeks 1-4 with correct
    // opponents and no stats at all, while ESPN's gamelog (checked directly)
    // had all three games. The opponents came from nfl_schedule, so a failed
    // ESPN call is indistinguishable from a player who has not played —
    // which is exactly how it looked. We call ESPN every five minutes for
    // injuries and got per-host blocked once already (2026-08-26), so a read
    // path for data we own should not depend on them answering.
    // Same merge the not-OK branch above performs, via the shared helper —
    // this used to be a second, hand-maintained copy of the field mapping.
    // Only the weeks we actually hold stats for are kept here, since the
    // remaining schedule is re-attached as `upcomingUnplayed` just below.
    let gamesFromOurStats = []
    if (isNFL && games.length === 0 && blurbLookupId) {
      const { rows: merged, matchedWeeks } = await attachOurNflStats(nflUpcoming, blurbLookupId, seasonYear)
      gamesFromOurStats = merged.filter((g) => matchedWeeks.has(g.week))
      if (gamesFromOurStats.length) {
        logger.info(
          { espnId, week_rows: gamesFromOurStats.length },
          'ESPN gamelog empty for NFL player — served stats from nfl_player_stats'
        )
      }
    }

    let finalGames = gamesFromOurStats.length ? gamesFromOurStats : games
    if (isNFL && (nflUpcoming.length || nflPlayerByeWeek)) {
      const playedWeeks = new Set(finalGames.map((g) => g.week).filter((w) => w != null))
      const upcomingUnplayed = nflUpcoming.filter((u) => !playedWeeks.has(u.week))
      const rows = [...finalGames, ...upcomingUnplayed]
      const knownWeeks = new Set(rows.map((r) => r.week).filter((w) => w != null))
      if (nflPlayerByeWeek && !knownWeeks.has(nflPlayerByeWeek)) {
        rows.push({
          week: nflPlayerByeWeek,
          date: null,
          opponent: null,
          is_home: null,
          on_bye: true,
          result: null,
          fantasy_pts: null,
        })
      }
      finalGames = rows.sort((a, b) => {
        // Prefer week ordering; fall back to date desc for pre-season
        // exhibitions that don't map to a week number.
        if (a.week != null && b.week != null) return a.week - b.week
        if (a.week != null) return -1
        if (b.week != null) return 1
        return (b.date || '').localeCompare(a.date || '')
      })
    }

    // Season averages — for the SAME season the log above ended up showing,
    // so an NBA player on opening night doesn't pair last season's games with
    // this season's empty averages.
    const seasonParam = `?season=${effectiveSeason}`
    const statsRes = await fetch(`https://site.api.espn.com/apis/common/v3/sports/${espnPath}/athletes/${espnId}/stats${seasonParam}`)
    let averages = null
    if (statsRes.ok) {
      const statsData = await statsRes.json()
      // Offense NFL players + NBA + MLB expose an 'averages' category. Defensive
      // NFL players use a 'defensive' category (totals + rate columns). Fall
      // back to it when the offense-style averages block isn't present.
      const avgs = statsData.categories?.find((c) => c.name === 'averages')
        || (isNFL ? statsData.categories?.find((c) => c.name === 'defensive') : null)
      if (avgs?.labels && avgs?.statistics?.length) {
        const sLabels = avgs.labels
        const latest = avgs.statistics[avgs.statistics.length - 1]
        const vals = latest.stats || []
        const get = (label) => { const idx = sLabels.indexOf(label); return idx >= 0 ? vals[idx] : '0' }

        if (isPitcher) {
          // Pull pitcher-specific season averages
          averages = {
            era: get('ERA'), whip: get('WHIP'),
            k: get('K') || get('SO'),
            ip: get('IP'),
            w: get('W'), l: get('L'),
            gs: get('GS') || get('GP'),
          }
        } else if (isMLB) {
          averages = {
            avg: get('AVG'), hr: get('HR'), rbi: get('RBI'),
            r: get('R'), sb: get('SB'), obp: get('OBP'),
            ops: get('OPS'), gp: get('GP'),
          }
        } else if (isNFL) {
          averages = {
            // Offense
            pass_yds: get('PYDS'), pass_td: get('PTD'), int: get('INT'),
            rush_yds: get('RYDS'), rush_td: get('RTD'),
            rec: get('REC'), rec_yds: get('RECYDS'), rec_td: get('RECTD'),
            // Defense (IDP). ESPN currently labels tackles-for-loss as 'STF'
            // (Stuffs) — try 'TFL' first in case they normalize to the more
            // common label, fall back to 'STF' for what's live today.
            def_tackles_solo: get('SOLO'), def_tackles_ast: get('AST'),
            def_sack: get('SACK'),
            def_tfl: sLabels.includes('TFL') ? get('TFL') : get('STF'),
            def_pass_def: get('PD'), def_ff: get('FF'), def_fum_rec: get('FR'),
            def_int: get('INT'),
            gp: get('GP'),
          }
        } else {
          averages = {
            ppg: get('PTS'), rpg: get('REB'), apg: get('AST'),
            spg: get('STL'), bpg: get('BLK'), tpg: get('TO'),
            mpg: get('MIN'), gp: get('GP'),
          }
        }
      }
    }

    // Attach published blurbs scoped to this sport so the universal
    // PlayerDetailModal can render admin-written analysis alongside the
    // gamelog.
    const blurbSport = ({
      basketball_nba: 'nba',
      basketball_wnba: 'wnba',
      baseball_mlb: 'mlb',
      americanfootball_nfl: 'nfl',
    })[sport] || null
    let blurbs = []
    if (blurbSport) {
      try {
        const { getPublishedBlurbsForPlayer } = await import('../services/playerBlurbService.js')
        // Blurbs are keyed on the original path param (Sleeper id for NFL,
        // ESPN id for everyone else) to match how admin writes them.
        blurbs = await getPublishedBlurbsForPlayer(blurbLookupId, 10, blurbSport)
      } catch {}
    }

    // An empty game log and a thrown error look identical to the user —
    // the modal renders "No games available" for both, since it only
    // checks !data?.games?.length. Log the empty case with enough context
    // to tell which id we actually asked ESPN about, because the leading
    // theory is that some callers pass an internal UUID instead of an
    // espn_player_id and ESPN 404s.
    if (!finalGames.length) {
      logger.warn({ rawId, espnId, sport, espnPath, seasonYear }, 'Player gamelog returned zero games')
    }
    res.json({ games: finalGames, averages, sport, isPitcher, blurbs, blurb: blurbs[0] || null })
  } catch (err) {
    // Was a bare 500 with no logging, so a throw here was invisible on the
    // server AND indistinguishable from "no games" on the client.
    logger.error({ err: err.message, stack: err.stack, rawId, espnId, sport }, 'Player gamelog threw')
    res.status(500).json({ error: 'Failed to fetch game log' })
  }
})

export default router
