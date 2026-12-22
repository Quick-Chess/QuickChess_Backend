/**
 * A stand-in UCI engine, run as a REAL child process by the engine integration tests (#59), so
 * CI needs no Stockfish. Speaks just enough UCI:
 *
 *   uci        → id name FakeFish 1, the UCI_Elo option, uciok
 *   isready    → readyok
 *   position   → remembers how many moves were played
 *   go …       → after 20 ms: one info line and bestmove (e2e4 for white, e7e5 for black)
 *   go … depth 42 → plays dead: ignores everything from then on, quit included (to test kills)
 *   stop       → answers at once if a search is running
 *   quit       → exits
 */
import { createInterface } from 'node:readline';

let moveCount = 0;
let pending;
let stuck = false;

const send = (...lines) => process.stdout.write(lines.map((line) => `${line}\n`).join(''));
const answer = () => {
  clearTimeout(pending);
  pending = undefined;
  const move = moveCount % 2 === 0 ? 'e2e4' : 'e7e5';
  send(`info depth 1 multipv 1 score cp 12 nodes 20 pv ${move}`, `bestmove ${move}`);
};

createInterface({ input: process.stdin }).on('line', (line) => {
  if (stuck) return;
  if (line === 'uci') {
    send(
      'id name FakeFish 1',
      'option name UCI_Elo type spin default 1320 min 1320 max 3190',
      'uciok',
    );
  } else if (line === 'isready') {
    send('readyok');
  } else if (line.startsWith('position ')) {
    const moves = line.split(' moves ')[1];
    moveCount = moves ? moves.trim().split(/\s+/).length : 0;
  } else if (line.startsWith('go ')) {
    if (/\bdepth 42\b/.test(line)) {
      stuck = true;
      return;
    }
    pending = setTimeout(answer, 20);
  } else if (line === 'stop') {
    if (pending) answer();
  } else if (line === 'quit') {
    process.exit(0);
  }
});
