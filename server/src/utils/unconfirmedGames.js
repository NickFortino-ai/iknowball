/**
 * Hide playoff games whose matchup isn't decided yet.
 *
 * The odds feed publishes CONDITIONAL games. When a bye seed's opponent is
 * still undecided it lists every possible pairing, each at the identical
 * kickoff, and lets reality delete the losers. The 2026 College Football
 * Playoff quarterfinals arrived as eight rows for four games: Georgia
 * against both BYU and Indiana at 1:00 PM on Jan 1, Notre Dame against both
 * Tennessee and Iowa, Wake Forest against both Texas and Boise State, Utah
 * against both Miami and Texas Tech.
 *
 * That isn't a prediction, it's the feed refusing to guess — but on the
 * Picks board it reads as a schedule, and users could pick a game that will
 * never be played.
 *
 * THE RULE: within one sport and one exact kickoff, if the same team appears
 * on the same side of two or more games against DIFFERENT opponents, its
 * matchup is undecided. Every game involving that team in that slot is
 * hidden — including the one that will eventually be played, because there
 * is no way to know which that is.
 *
 * Nothing is deleted. This filters a read, so once the feeder game settles
 * and the feed drops the losing branch, the real game reappears by itself.
 *
 * Four deliberate narrowings, each of which a looser rule got wrong when
 * checked against live data:
 *
 *  - SAME SIDE, not merely "appears twice". NFL week 16 has a real
 *    ARI @ NO alongside a stale, never-pruned DEN @ ARI at the same
 *    kickoff. Arizona appears twice, so an "appears twice" rule hid the
 *    real game too. In a genuine conditional pairing the known team is
 *    fixed on one side and only the opponent varies.
 *  - DIFFERENT opponents. Two rows for the same fixture are a duplicate,
 *    not an undecided matchup — MLB has an exact-duplicate Dodgers @ Blue
 *    Jays pair. Duplicates are a separate problem with separate handling.
 *  - PER SPORT. Men's and women's college teams share school names, and
 *    Princeton @ Yale has genuinely been played in NCAAB and WNCAAB at the
 *    same minute. Without grouping by sport those cancel each other out.
 *  - EXACT timestamp equality, no tolerance window. A window would catch
 *    MLB doubleheaders, which are legitimately the same two teams twice in
 *    one day a few hours apart. Conditional games share a kickoff exactly,
 *    because they are competing for the same slot.
 *
 * Only 'upcoming' games are ever hidden: a live or final game demonstrably
 * happened, whatever shares its slot.
 */
export function dropUnconfirmedGames(games) {
  if (!Array.isArray(games) || games.length < 2) return games || []

  // Group by sport + exact kickoff.
  const slots = new Map()
  for (const g of games) {
    if (!g?.starts_at) continue
    const key = `${g.sport_id ?? ''}|${g.starts_at}`
    if (!slots.has(key)) slots.set(key, [])
    slots.get(key).push(g)
  }

  const drop = new Set()
  for (const slot of slots.values()) {
    if (slot.length < 2) continue

    // For each side, map team -> set of distinct opponents in this slot.
    const homeOpponents = new Map()
    const awayOpponents = new Map()
    const add = (map, team, opponent) => {
      if (!team || !opponent) return
      if (!map.has(team)) map.set(team, new Set())
      map.get(team).add(opponent)
    }
    for (const g of slot) {
      add(homeOpponents, g.home_team, g.away_team)
      add(awayOpponents, g.away_team, g.home_team)
    }

    const undecided = (team, map) => (map.get(team)?.size ?? 0) > 1

    for (const g of slot) {
      if (g.status !== 'upcoming') continue
      if (undecided(g.home_team, homeOpponents) || undecided(g.away_team, awayOpponents)) {
        drop.add(g)
      }
    }
  }

  if (!drop.size) return games
  return games.filter((g) => !drop.has(g))
}
