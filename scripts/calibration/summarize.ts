/**
 * Bot strength calibration (GitHub issue #148): prints the markdown report of a run.
 *
 *   npx tsx scripts/calibration/summarize.ts <folder>
 *
 * <folder> holds one subfolder per pairing, named like the pairing ("L4-A1350", "L2-L3"), with
 * the .pgn files fastchess wrote: one per shard (the workflow splits a pairing's games over
 * several jobs), all counted together. The level's name in the PGN is "L<level>" (the
 * workflow's fastchess name=). How the Elo is worked out: rating.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { countResults, parsePairing, report, type PairingResult } from './rating.js';

const folder = process.argv[2];
if (!folder) {
  process.stderr.write('usage: summarize.ts <folder with one subfolder per pairing>\n');
  process.exit(2);
}

const pairings: PairingResult[] = [];
for (const name of readdirSync(folder).sort()) {
  const pairingFolder = join(folder, name);
  if (!statSync(pairingFolder).isDirectory()) continue;
  const pgn = readdirSync(pairingFolder)
    .filter((file) => file.endsWith('.pgn'))
    .sort()
    .map((file) => readFileSync(join(pairingFolder, file), 'utf8'))
    .join('\n');
  if (pgn === '') continue;
  const pairing = parsePairing(name);
  pairings.push({ pairing, results: countResults(pgn, `L${pairing.level}`) });
}

process.stdout.write(`${report(pairings)}\n`);
