/** hasOneRealPlayer (GitHub issue #166): a game is never computer against computer. */
import { describe, expect, it } from '@jest/globals';
import { resolveBotStrength } from '../../../src/engine/strength.js';
import { BOT_PLAYER_ID, botPlayer, hasOneRealPlayer } from '../../../src/game/bot.js';
import type { BotSettings, Color, Game, Player } from '../../../src/game/types.js';

const LEVEL_1 = resolveBotStrength(
  { level: 1 },
  { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
);
const ALICE: Player = { playerId: '0b6c6f7e-1111-4c1e-9d1a-000000000001', name: 'alice' };
const BOB: Player = { playerId: '0b6c6f7e-2222-4c1e-9d1a-000000000002', name: 'bob' };
const BOT = botPlayer(LEVEL_1);
const botAs = (color: Color): BotSettings => ({
  color,
  strength: LEVEL_1,
  characterId: null,
  engine: null,
});

const seats = (white: Player | null, black: Player | null, bot: BotSettings | null = null) =>
  ({ white, black, bot }) as Pick<Game, 'white' | 'black' | 'bot'>;

describe('hasOneRealPlayer', () => {
  it('two people, or one waiting for an opponent → fine', () => {
    expect(hasOneRealPlayer(seats(ALICE, BOB))).toBe(true);
    expect(hasOneRealPlayer(seats(ALICE, null))).toBe(true);
    expect(hasOneRealPlayer(seats(null, BOB))).toBe(true);
  });

  it('a person against the computer, the computer on either side → fine', () => {
    expect(hasOneRealPlayer(seats(ALICE, BOT, botAs('black')))).toBe(true);
    expect(hasOneRealPlayer(seats(BOT, ALICE, botAs('white')))).toBe(true);
  });

  it('computer against computer → refused, with or without bot settings', () => {
    expect(hasOneRealPlayer(seats(BOT, BOT, botAs('white')))).toBe(false);
    expect(hasOneRealPlayer(seats(BOT, BOT, botAs('black')))).toBe(false);
    expect(hasOneRealPlayer(seats(BOT, BOT))).toBe(false);
  });

  it('the computer in the wrong seat, or a bot game without a person → refused', () => {
    expect(hasOneRealPlayer(seats(BOT, ALICE, botAs('black')))).toBe(false);
    expect(hasOneRealPlayer(seats(BOT, null, botAs('white')))).toBe(false);
  });

  it('bot settings without a computer seat, or a computer seat without bot settings → refused', () => {
    expect(hasOneRealPlayer(seats(ALICE, BOB, botAs('black')))).toBe(false);
    expect(hasOneRealPlayer(seats(ALICE, BOT))).toBe(false);
    expect(hasOneRealPlayer(seats({ playerId: BOT_PLAYER_ID, name: 'x' }, null))).toBe(false);
  });
});
