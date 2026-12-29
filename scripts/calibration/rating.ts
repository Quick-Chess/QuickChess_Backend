/**
 * Bot strength calibration (GitHub issue #148): from game results to each level's Elo.
 *
 * A pairing is a level against a Stockfish anchor at a known `UCI_Elo` ("L4-A1350") or against
 * another level ("L2-L3": levels 1–3 sit below Stockfish's lowest `UCI_Elo`, so they are measured
 * in a chain). Each pairing's score gives an Elo difference with a 95% margin; a level's Elo is
 * its opponent's Elo plus that difference, and the margins of a chain add up (in quadrature).
 *
 * Pure: summarize.ts reads the PGN files and prints the table.
 */

export type Opponent = { kind: 'anchor'; elo: number } | { kind: 'level'; level: number };

export interface Pairing {
  level: number;
  opponent: Opponent;
}

/** "L4-A1350" → level 4 against the 1350 anchor; "L2-L3" → level 2 against level 3. */
export function parsePairing(text: string): Pairing {
  const match = /^L([1-7])-(?:A(\d{4})|L([1-7]))$/.exec(text.trim());
  if (!match) {
    throw new Error(`"${text}" is not a pairing: use L<level>-A<anchor Elo> or L<level>-L<level>`);
  }
  const level = Number(match[1]);
  if (match[2] !== undefined) return { level, opponent: { kind: 'anchor', elo: Number(match[2]) } };
  const other = Number(match[3]);
  if (other === level) throw new Error(`"${text}" pairs a level with itself`);
  return { level, opponent: { kind: 'level', level: other } };
}

/** The pairing's name, as the workflow and the PGN folders use it. */
export function pairingName({ level, opponent }: Pairing): string {
  return opponent.kind === 'anchor' ? `L${level}-A${opponent.elo}` : `L${level}-L${opponent.level}`;
}

export interface Results {
  wins: number;
  draws: number;
  losses: number;
  /** Of the losses, those lost on time (fastchess "time forfeit"): should stay near 0. */
  timeLosses?: number;
}

/**
 * The results of `player` (its exact name in the [White]/[Black] tags) over every game of a PGN
 * file. Unfinished games ("*") are not counted.
 */
export function countResults(pgn: string, player: string): Results {
  const results: Required<Results> = { wins: 0, draws: 0, losses: 0, timeLosses: 0 };
  // Each game starts with its [Event] tag; the tags we need are within that game's header.
  for (const game of pgn.split(/(?=^\[Event )/m)) {
    const white = /^\[White "([^"]*)"\]/m.exec(game)?.[1];
    const black = /^\[Black "([^"]*)"\]/m.exec(game)?.[1];
    const result = /^\[Result "([^"]*)"\]/m.exec(game)?.[1];
    if (!result || (white !== player && black !== player)) continue;
    const lost = (result === '1-0' && black === player) || (result === '0-1' && white === player);
    if (result === '1/2-1/2') results.draws += 1;
    else if (lost) {
      results.losses += 1;
      if (/^\[Termination "time forfeit"\]/m.test(game)) results.timeLosses += 1;
    } else if (result === '1-0' || result === '0-1') results.wins += 1;
  }
  return results;
}

/** 95% two-sided. */
const Z95 = 1.959964;

const eloOfScore = (score: number): number => -400 * Math.log10(1 / score - 1);

export interface EloEstimate {
  /** The Elo difference (positive = the level is stronger than its opponent). */
  elo: number;
  /** Half the 95% interval, in Elo. */
  margin: number;
}

/**
 * The Elo difference a score shows, with its 95% margin (the per-game variance of the results,
 * as cutechess and fastchess report it). Undefined when there is no game or the score is 0% or
 * 100%: no finite estimate (play a closer anchor).
 */
export function eloDifference({ wins, draws, losses }: Results): EloEstimate | undefined {
  const games = wins + draws + losses;
  if (games === 0) return undefined;
  const score = (wins + draws / 2) / games;
  if (score <= 0 || score >= 1) return undefined;
  const variance =
    (wins * (1 - score) ** 2 + draws * (0.5 - score) ** 2 + losses * score ** 2) / games;
  const spread = Z95 * Math.sqrt(variance / games);
  const low = Math.max(score - spread, 1e-6);
  const high = Math.min(score + spread, 1 - 1e-6);
  return { elo: eloOfScore(score), margin: (eloOfScore(high) - eloOfScore(low)) / 2 };
}

export interface PairingResult {
  pairing: Pairing;
  results: Results;
}

export interface LevelRating {
  level: number;
  elo: number;
  margin: number;
  /** How it was measured, e.g. "L2-L3 → L3-A1320". */
  via: string;
}

/**
 * Each level's Elo from the pairings. A level with several pairings gets their inverse-variance
 * average. A chain is followed as far as it reaches an anchor; a level it never reaches (or whose
 * score was 0% or 100%) is left out.
 */
export function rateLevels(pairings: readonly PairingResult[]): LevelRating[] {
  const rated = new Map<number, LevelRating>();
  let progress = true;
  while (progress) {
    progress = false;
    for (let level = 1; level <= 7; level += 1) {
      if (rated.has(level)) continue;
      const estimates: { elo: number; margin: number; via: string }[] = [];
      for (const { pairing, results } of pairings) {
        if (pairing.level !== level) continue;
        const difference = eloDifference(results);
        if (!difference) continue;
        if (pairing.opponent.kind === 'anchor') {
          estimates.push({
            elo: pairing.opponent.elo + difference.elo,
            margin: difference.margin,
            via: pairingName(pairing),
          });
        } else {
          const base = rated.get(pairing.opponent.level);
          if (!base) continue;
          estimates.push({
            elo: base.elo + difference.elo,
            margin: Math.hypot(base.margin, difference.margin),
            via: `${pairingName(pairing)} → ${base.via}`,
          });
        }
      }
      // Wait for a chain's base: rate this level once every opponent level it has is rated.
      const waiting = pairings.some(
        ({ pairing }) =>
          pairing.level === level &&
          pairing.opponent.kind === 'level' &&
          !rated.has(pairing.opponent.level) &&
          canReachAnchor(pairing.opponent.level, pairings, new Set([level])),
      );
      if (estimates.length === 0 || waiting) continue;
      const weights = estimates.map(({ margin }) => 1 / margin ** 2);
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      rated.set(level, {
        level,
        elo: estimates.reduce((sum, { elo }, index) => sum + elo * weights[index]!, 0) / total,
        margin: 1 / Math.sqrt(total),
        via: estimates.map(({ via }) => via).join(' + '),
      });
      progress = true;
    }
  }
  return [...rated.values()].sort((a, b) => a.level - b.level);
}

function canReachAnchor(
  level: number,
  pairings: readonly PairingResult[],
  seen: Set<number>,
): boolean {
  if (seen.has(level)) return false;
  seen.add(level);
  return pairings.some(
    ({ pairing, results }) =>
      pairing.level === level &&
      eloDifference(results) !== undefined &&
      (pairing.opponent.kind === 'anchor' ||
        canReachAnchor(pairing.opponent.level, pairings, seen)),
  );
}

/** The markdown report: every pairing's score, then each level's Elo. */
export function report(pairings: readonly PairingResult[]): string {
  const lines = [
    '| Pairing | Games | W / D / L | Lost on time | Score | Elo difference |',
    '| ------- | ----: | --------- | -----------: | ----: | -------------- |',
  ];
  for (const { pairing, results } of pairings) {
    const games = results.wins + results.draws + results.losses;
    const score = games === 0 ? 0 : ((results.wins + results.draws / 2) / games) * 100;
    const difference = eloDifference(results);
    lines.push(
      `| ${pairingName(pairing)} | ${games} | ${results.wins} / ${results.draws} / ${results.losses} | ` +
        `${results.timeLosses ?? 0} | ` +
        `${score.toFixed(1)}% | ${difference ? `${signed(difference.elo)} ± ${Math.round(difference.margin)}` : 'no estimate'} |`,
    );
  }
  lines.push('', '| Level | Elo (95%) | Measured via |', '| ----: | --------- | ------------ |');
  for (const rating of rateLevels(pairings)) {
    lines.push(
      `| ${rating.level} | ${Math.round(rating.elo)} ± ${Math.round(rating.margin)} | ${rating.via} |`,
    );
  }
  return lines.join('\n');
}

const signed = (value: number): string => `${value >= 0 ? '+' : '−'}${Math.abs(Math.round(value))}`;
