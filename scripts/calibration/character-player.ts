/**
 * Bot strength calibration (GitHub issue #148): one bot level as a UCI engine, so fastchess can
 * play it against Stockfish anchors. It moves exactly as the game server's bot does
 * (services/bot-player.service.ts): the level's search limits within its clock budget
 * (searchLimitsFor), MultiPV for a styled character, then chooseStyledMove. So the measured Elo
 * is each character's real strength, styles included.
 *
 * Only what fastchess sends is understood: uci, isready, ucinewgame, setoption (ignored: the
 * level fixes the settings), position, go (with wtime/btime/winc/binc), stop (ignored: every
 * search ends by its think time), quit. The human pace (the 400 ms wait) is left out: it only
 * changes when a move is shown, not which move.
 *
 * The I/O lives in character-uci.ts; this class only turns a command into answer lines, so the
 * tests drive it with the fake engine.
 */
// Straight from the modules, not engine/index.ts: that one loads the server's settings (env.ts).
import { characterOfLevel, type BotCharacter } from '../../src/engine/characters.js';
import {
  resolveBotStrength,
  searchLimitsFor,
  type BotStrength,
} from '../../src/engine/strength.js';
import { chooseBotMove, hashSeed, isStyled, STYLE_MULTI_PV } from '../../src/engine/style.js';
import type { Engine, EngineLine } from '../../src/engine/types.js';
import { describeUciMoves, legalUciMoves } from '../../src/game/chess-rules.js';
import { STARTING_FEN } from '../../src/game/types.js';

export interface CharacterPlayerOptions {
  /** 1–7 (level 8 is full strength and is not calibrated). */
  level: number;
  /** The real engine (character-uci.ts) or the fake one (tests). */
  engine: Pick<Engine, 'bestMove' | 'warmUp'>;
  /** BOT_MAX_MOVETIME_MS, as on the server (default 1500). */
  maxMovetimeMs: number;
  /** Mixed into each game's seed, so two copies of the same level play different games. */
  seedPrefix: string;
}

export class CharacterPlayer {
  readonly character: BotCharacter;
  private strength: BotStrength | undefined;
  private fen = STARTING_FEN;
  private moves: string[] = [];
  private gameNumber = 0;
  private quitting = false;

  constructor(private readonly options: CharacterPlayerOptions) {
    const character = characterOfLevel(options.level);
    if (!character || options.level > 7) {
      throw new Error(`level must be a whole number from 1 to 7 (got ${options.level})`);
    }
    this.character = character;
  }

  /** The UCI name, e.g. "L4 Ferris" (the workflow names it "L4" in fastchess and the PGN). */
  get name(): string {
    return `L${this.options.level} ${this.character.name}`;
  }

  /** Set once `quit` was received: the caller stops the engine and exits. */
  get done(): boolean {
    return this.quitting;
  }

  /** One command line in, the answer lines out (none for most commands). */
  async handle(line: string): Promise<string[]> {
    const [command = '', ...args] = line.trim().split(/\s+/);
    switch (command) {
      case 'uci':
        return [`id name ${this.name}`, 'id author QuickChess calibration (#148)', 'uciok'];
      case 'isready':
        await this.ensureStrength();
        return ['readyok'];
      case 'ucinewgame':
        this.gameNumber += 1;
        this.fen = STARTING_FEN;
        this.moves = [];
        return [];
      case 'position':
        this.setPosition(args);
        return [];
      case 'go':
        return this.go(args);
      case 'quit':
        this.quitting = true;
        return [];
      default:
        // setoption, stop, debug, register, and anything unknown: nothing to do.
        return [];
    }
  }

  /** The game id the engine and the style seed see: a new one per `ucinewgame`. */
  private get gameId(): string {
    return `${this.options.seedPrefix}:L${this.options.level}:${this.gameNumber}`;
  }

  private async ensureStrength(): Promise<BotStrength> {
    if (!this.strength) {
      const info = await this.options.engine.warmUp();
      this.strength = resolveBotStrength(
        { level: this.options.level },
        { eloRange: info.elo, maxMovetimeMs: this.options.maxMovetimeMs },
      );
    }
    return this.strength;
  }

  /** `position startpos [moves …]` or `position fen <6 fields> [moves …]`. */
  private setPosition(args: string[]): void {
    const movesAt = args.indexOf('moves');
    const head = movesAt === -1 ? args : args.slice(0, movesAt);
    this.moves = movesAt === -1 ? [] : args.slice(movesAt + 1);
    if (head[0] === 'fen') {
      this.fen = head.slice(1).join(' ');
    } else {
      this.fen = STARTING_FEN;
    }
  }

  private async go(args: string[]): Promise<string[]> {
    const strength = await this.ensureStrength();
    const clock = clockFor(args, this.sideToMove());
    const limits = searchLimitsFor(strength, clock, this.options.maxMovetimeMs);
    const styled = isStyled(this.character) ? this.character : undefined;
    const result = await this.options.engine.bestMove({
      fen: this.fen,
      moves: this.moves,
      ...limits,
      ...(styled && { multiPv: STYLE_MULTI_PV }),
      priority: 'move',
      gameId: this.gameId,
    });
    const move = chooseBotMove({
      anchor: result.uciMove,
      lines: result.lines,
      styled,
      mistakeChance: strength.mistakeChance,
      describe: (candidates) => describeUciMoves(this.fen, this.moves, candidates),
      legalMoves: () => legalUciMoves(this.fen, this.moves),
      seed: hashSeed(`${this.gameId}:${this.moves.length}`),
    });
    // The played move's own score, for fastchess's adjudication. A deliberate mistake (levels 1–3)
    // has no line and so no score: none is reported rather than the engine's best move's.
    const line = result.lines.find((candidate) => candidate.uciMove === move);
    return [...(line ? [infoLine(line, move)] : []), `bestmove ${move}`];
  }

  private sideToMove(): 'w' | 'b' {
    const fenSide = this.fen.split(' ')[1] === 'b' ? 'b' : 'w';
    if (this.moves.length % 2 === 0) return fenSide;
    return fenSide === 'w' ? 'b' : 'w';
  }
}

/** The bot's clock from `go wtime … btime … winc … binc …`; no clock = plenty of time. */
export function clockFor(
  args: readonly string[],
  side: 'w' | 'b',
): { remainingMs: number; incrementMs: number } {
  const value = (name: string): number | undefined => {
    const at = args.indexOf(name);
    if (at === -1) return undefined;
    const number = Number(args[at + 1]);
    return Number.isFinite(number) ? number : undefined;
  };
  return {
    remainingMs: value(side === 'w' ? 'wtime' : 'btime') ?? 3_600_000,
    incrementMs: value(side === 'w' ? 'winc' : 'binc') ?? 0,
  };
}

/** The score fastchess reads for adjudication: the played move's line. */
function infoLine(line: EngineLine, move: string): string {
  const score = line.mateIn !== undefined ? `mate ${line.mateIn}` : `cp ${line.evalCp ?? 0}`;
  const pv = line.uciMove === move ? line.pv.join(' ') : move;
  return `info depth ${line.depth} score ${score} pv ${pv || move}`;
}
