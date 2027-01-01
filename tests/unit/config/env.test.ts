import { describe, expect, it } from '@jest/globals';
import { parseEnv } from '../../../src/config/env.js';
import { TEST_DB_CONNECTION_URL } from '../../../src/db/test_db.config.js';

/** Run parseEnv and return the thrown message (or fail if it didn't throw). */
function parseError(source: NodeJS.ProcessEnv): string {
  try {
    parseEnv(source);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected parseEnv to throw');
}

/** Every required variable, valid. */
const REQUIRED = {
  PORT: '3000',
  TRUST_PROXY_HOPS: '1',
  MAX_LIVE_GAMES: '5',
  CORS_ORIGINS: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://user@localhost/db',
  BETTER_AUTH_SECRET: 'another-secret-of-at-least-32-characters',
  BETTER_AUTH_URL: 'http://localhost:3000',
  ADMIN_USERNAME: 'admin',
  ADMIN_EMAIL: 'admin@example.com',
  ADMIN_PASSWORD: 'an admin password',
};

/** The WebSocket limits (optional), set to values other than their defaults. */
const WS_LIMITS = {
  WS_MESSAGES_PER_SECOND: '5',
  WS_MESSAGE_BURST: '8',
  WS_STRIKES_BEFORE_CLOSE: '2',
  WS_MAX_CONNECTIONS_PER_PLAYER: '4',
};

/** A complete, valid set; every test source starts from this. */
const VALID = { ...REQUIRED, ...WS_LIMITS };

describe('parseEnv', () => {
  it('reads a complete set, converting numbers and lists', () => {
    const { DATABASE_URL, ...rest } = VALID;
    expect(parseEnv({ ...VALID })).toEqual({
      ...rest,
      PORT: 3000,
      TRUST_PROXY_HOPS: 1,
      MAX_LIVE_GAMES: 5,
      WS_MESSAGES_PER_SECOND: 5,
      WS_MESSAGE_BURST: 8,
      WS_STRIKES_BEFORE_CLOSE: 2,
      WS_MAX_CONNECTIONS_PER_PLAYER: 4,
      MAX_SPECTATORS_PER_GAME: 50,
      RATE_LIMIT_SIGN_IN: 10,
      RATE_LIMIT_SIGN_UP: 5,
      RATE_LIMIT_VERIFY_EMAIL: 3,
      CORS_ORIGINS: [VALID.CORS_ORIGINS],
      ANDROID_DOWNLOAD_URL:
        'https://github.com/Quick-Chess/QuickChess_Frontend/releases/latest/download/quickchess.apk',
      BOT_ENGINE: 'stockfish',
      BOT_ENGINE_POOL_SIZE: 1,
      BOT_ENGINE_HASH_MB: 16,
      BOT_QUEUE_TIMEOUT_MS: 3000,
      BOT_MAX_MOVETIME_MS: 1500,
      BOT_HINT_MOVETIME_MS: 300,
      BOT_GAMES_ENABLED: false,
      MAX_BOT_GAMES: 3,
      BOT_ABANDON_TIMEOUT_MS: 300_000,
      PLAY_SEARCH_TIMEOUT_MS: 300_000,
      BOT_FAKE_LINE: [],
      databaseUrl: DATABASE_URL,
      databaseTarget: 'configured',
    });
  });

  it('MIN_ANDROID_VERSION: optional; must look like 1.4.0 (GitHub issue #100)', () => {
    expect(parseEnv({ ...VALID }).MIN_ANDROID_VERSION).toBeUndefined();
    expect(parseEnv({ ...VALID, MIN_ANDROID_VERSION: '1.4.0' }).MIN_ANDROID_VERSION).toBe('1.4.0');
    expect(parseError({ ...VALID, MIN_ANDROID_VERSION: '1.4' })).toContain('MIN_ANDROID_VERSION');
  });

  it.each(Object.keys(REQUIRED))('%s missing or blank → refuses to start, naming it', (key) => {
    expect(parseError({ ...VALID, [key]: undefined })).toContain(key);
    expect(parseError({ ...VALID, [key]: '   ' })).toContain(key);
  });

  it('the WebSocket limits missing or blank → their defaults (10, 20, 3, 10)', () => {
    const defaults = {
      WS_MESSAGES_PER_SECOND: 10,
      WS_MESSAGE_BURST: 20,
      WS_STRIKES_BEFORE_CLOSE: 3,
      WS_MAX_CONNECTIONS_PER_PLAYER: 10,
    };
    const blank = Object.fromEntries(Object.keys(WS_LIMITS).map((key) => [key, '  ']));

    expect(parseEnv({ ...REQUIRED })).toMatchObject(defaults);
    expect(parseEnv({ ...REQUIRED, ...blank })).toMatchObject(defaults);
  });

  it('MAX_SPECTATORS_PER_GAME (#201): optional, 50; a set value must be a whole number from 1', () => {
    expect(parseEnv({ ...REQUIRED })).toMatchObject({ MAX_SPECTATORS_PER_GAME: 50 });
    expect(parseEnv({ ...REQUIRED, MAX_SPECTATORS_PER_GAME: '200' })).toMatchObject({
      MAX_SPECTATORS_PER_GAME: 200,
    });
    for (const bad of ['0', '-1', '2.5', 'many']) {
      expect(parseError({ ...VALID, MAX_SPECTATORS_PER_GAME: bad })).toContain(
        'MAX_SPECTATORS_PER_GAME',
      );
    }
  });

  it('a WebSocket limit set to a bad value → refuses to start, naming it', () => {
    expect(parseError({ ...VALID, WS_MESSAGE_BURST: '0' })).toContain('WS_MESSAGE_BURST');
    expect(parseError({ ...VALID, WS_MESSAGES_PER_SECOND: 'fast' })).toContain(
      'WS_MESSAGES_PER_SECOND',
    );
  });

  it('TRUST_PROXY_HOPS (#6): 0 is allowed; negative, fractional or text → refuses, naming it', () => {
    expect(parseEnv({ ...VALID, TRUST_PROXY_HOPS: '0' }).TRUST_PROXY_HOPS).toBe(0);
    for (const bad of ['-1', '1.5', 'one', 'true']) {
      expect(parseError({ ...VALID, TRUST_PROXY_HOPS: bad })).toContain('TRUST_PROXY_HOPS');
    }
  });

  it('the sign-in limits (#5, #18): optional (10, 5, 3); a set value must be a whole number from 1', () => {
    const keys = ['RATE_LIMIT_SIGN_IN', 'RATE_LIMIT_SIGN_UP', 'RATE_LIMIT_VERIFY_EMAIL'];
    expect(parseEnv({ ...VALID, RATE_LIMIT_SIGN_IN: ' ' })).toMatchObject({
      RATE_LIMIT_SIGN_IN: 10,
      RATE_LIMIT_SIGN_UP: 5,
      RATE_LIMIT_VERIFY_EMAIL: 3,
    });
    const high = Object.fromEntries(keys.map((key) => [key, '1000']));
    expect(parseEnv({ ...VALID, ...high })).toMatchObject(
      Object.fromEntries(keys.map((key) => [key, 1000])),
    );
    for (const key of keys) {
      for (const bad of ['0', '-1', '2.5', 'many']) {
        expect(parseError({ ...VALID, [key]: bad })).toContain(key);
      }
    }
  });

  it('reports every invalid variable at once', () => {
    const message = parseError({ ...VALID, PORT: 'abc', BETTER_AUTH_SECRET: 'short' });

    expect(message).toContain('Invalid environment configuration');
    expect(message).toContain('PORT');
    expect(message).toContain('BETTER_AUTH_SECRET');
  });

  it('the default admin (#133): the username trimmed, the password kept exactly as given', () => {
    const env = parseEnv({ ...VALID, ADMIN_USERNAME: ' boss ', ADMIN_PASSWORD: ' pass word ' });
    expect(env.ADMIN_USERNAME).toBe('boss');
    expect(env.ADMIN_PASSWORD).toBe(' pass word ');
  });

  it('better-auth: a secret of 32+ characters and the backend address as an origin (GitHub issue #130)', () => {
    expect(parseError({ ...VALID, BETTER_AUTH_SECRET: 'short' })).toContain('BETTER_AUTH_SECRET');
    expect(parseError({ ...VALID, BETTER_AUTH_URL: 'http://localhost:3000/' })).toContain(
      'BETTER_AUTH_URL',
    );
    expect(parseError({ ...VALID, BETTER_AUTH_URL: 'not a url' })).toContain('BETTER_AUTH_URL');
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(parseEnv({ ...VALID }))).toBe(true);
  });

  describe('TEST_VERIFICATION_CODE (GitHub issue #18)', () => {
    const { DATABASE_URL, ...withoutDatabase } = VALID;
    void DATABASE_URL;
    const WITH_TEST_DATABASE = { ...withoutDatabase, USE_TEST_DATABASE: 'true' };

    it('optional; 6 digits, a leading zero kept', () => {
      expect(parseEnv(WITH_TEST_DATABASE).TEST_VERIFICATION_CODE).toBeUndefined();
      expect(
        parseEnv({ ...WITH_TEST_DATABASE, TEST_VERIFICATION_CODE: '012345' })
          .TEST_VERIFICATION_CODE,
      ).toBe('012345');
      for (const bad of ['12345', '1234567', 'abcdef']) {
        expect(parseError({ ...WITH_TEST_DATABASE, TEST_VERIFICATION_CODE: bad })).toContain(
          'TEST_VERIFICATION_CODE',
        );
      }
    });

    it('only with the test database: never on a server with real players', () => {
      expect(parseError({ ...VALID, TEST_VERIFICATION_CODE: '123456' })).toContain(
        'TEST_VERIFICATION_CODE is allowed only with USE_TEST_DATABASE=true',
      );
    });
  });

  describe('the bot engine (GitHub issue #59)', () => {
    it('defaults: stockfish, no path, 1 process, 16 MB hash, 3 s queue, 1.5 s think time', () => {
      const env = parseEnv(VALID);
      expect(env).toMatchObject({
        BOT_ENGINE: 'stockfish',
        BOT_ENGINE_POOL_SIZE: 1,
        BOT_ENGINE_HASH_MB: 16,
        BOT_QUEUE_TIMEOUT_MS: 3000,
        BOT_MAX_MOVETIME_MS: 1500,
      });
      expect(env.STOCKFISH_PATH).toBeUndefined();
    });

    it('reads every setting', () => {
      const env = parseEnv({
        ...VALID,
        STOCKFISH_PATH: '/usr/local/bin/stockfish',
        BOT_ENGINE_POOL_SIZE: '2',
        BOT_ENGINE_HASH_MB: '64',
        BOT_QUEUE_TIMEOUT_MS: '5000',
        BOT_MAX_MOVETIME_MS: '2000',
        BOT_HINT_MOVETIME_MS: '500',
      });
      expect(env).toMatchObject({
        STOCKFISH_PATH: '/usr/local/bin/stockfish',
        BOT_ENGINE_POOL_SIZE: 2,
        BOT_ENGINE_HASH_MB: 64,
        BOT_QUEUE_TIMEOUT_MS: 5000,
        BOT_MAX_MOVETIME_MS: 2000,
        BOT_HINT_MOVETIME_MS: 500,
      });
    });

    it.each([
      ['BOT_ENGINE', 'leela'],
      ['BOT_ENGINE_POOL_SIZE', '0'],
      ['BOT_ENGINE_POOL_SIZE', '17'],
      ['BOT_ENGINE_HASH_MB', '0'],
      ['BOT_ENGINE_HASH_MB', '2048'],
      ['BOT_QUEUE_TIMEOUT_MS', '99'],
      ['BOT_MAX_MOVETIME_MS', '20000'],
      ['BOT_MAX_MOVETIME_MS', 'fast'],
      ['BOT_HINT_MOVETIME_MS', '10'],
      ['BOT_HINT_MOVETIME_MS', '6000'],
      ['BOT_ABANDON_TIMEOUT_MS', '999'],
      ['BOT_GAMES_ENABLED', 'yes'],
      ['MAX_BOT_GAMES', '0'],
      ['MAX_BOT_GAMES', 'many'],
      ['BOT_ABANDON_TIMEOUT_MS', '3600001'],
    ])('%s=%s → refuses to start, naming it', (name, value) => {
      expect(parseError({ ...VALID, [name]: value })).toContain(name);
    });

    it('BOT_GAMES_ENABLED: off unless "true"; MAX_BOT_GAMES: 3 by default (#62)', () => {
      expect(parseEnv(VALID)).toMatchObject({ BOT_GAMES_ENABLED: false, MAX_BOT_GAMES: 3 });
      expect(parseEnv({ ...VALID, BOT_GAMES_ENABLED: 'true', MAX_BOT_GAMES: '8' })).toMatchObject({
        BOT_GAMES_ENABLED: true,
        MAX_BOT_GAMES: 8,
      });
      expect(parseEnv({ ...VALID, BOT_GAMES_ENABLED: 'false' }).BOT_GAMES_ENABLED).toBe(false);
    });

    it('BOT_ABANDON_TIMEOUT_MS: the away limit in bot games, 5 minutes by default (#61)', () => {
      expect(parseEnv(VALID).BOT_ABANDON_TIMEOUT_MS).toBe(300_000);
      expect(parseEnv({ ...VALID, BOT_ABANDON_TIMEOUT_MS: '120000' }).BOT_ABANDON_TIMEOUT_MS).toBe(
        120_000,
      );
    });

    it('BOT_ENGINE=fake only with the test database: never on a server with real players', () => {
      const { DATABASE_URL, ...withoutDatabase } = VALID;
      void DATABASE_URL;
      expect(
        parseEnv({ ...withoutDatabase, USE_TEST_DATABASE: 'true', BOT_ENGINE: 'fake' }).BOT_ENGINE,
      ).toBe('fake');
      expect(parseError({ ...VALID, BOT_ENGINE: 'fake' })).toContain(
        'BOT_ENGINE=fake is allowed only with USE_TEST_DATABASE=true',
      );
    });

    describe('BOT_FAKE_LINE (end-to-end tests, #60)', () => {
      const { DATABASE_URL, ...withoutDatabase } = VALID;
      void DATABASE_URL;
      const FAKE = { ...withoutDatabase, USE_TEST_DATABASE: 'true', BOT_ENGINE: 'fake' };

      it('empty by default', () => {
        expect(parseEnv(VALID).BOT_FAKE_LINE).toEqual([]);
      });

      it('a comma-separated list of UCI moves, trimmed', () => {
        expect(parseEnv({ ...FAKE, BOT_FAKE_LINE: ' e7e5, d8h4 ,,e7e8q' }).BOT_FAKE_LINE).toEqual([
          'e7e5',
          'd8h4',
          'e7e8q',
        ]);
      });

      it.each(['e5', 'e7e5,Qh4', 'e7e5;d8h4', 'e7e8k'])('refuses %j', (value) => {
        expect(parseError({ ...FAKE, BOT_FAKE_LINE: value })).toContain('BOT_FAKE_LINE');
      });

      it('only with the fake engine', () => {
        expect(parseError({ ...VALID, BOT_FAKE_LINE: 'e7e5' })).toContain(
          'BOT_FAKE_LINE needs BOT_ENGINE=fake',
        );
      });
    });
  });

  describe('CORS_ORIGINS', () => {
    it('splits a comma-separated list and trims whitespace', () => {
      expect(
        parseEnv({ ...VALID, CORS_ORIGINS: ' http://a.com , https://b.com:8443,, ' }).CORS_ORIGINS,
      ).toEqual(['http://a.com', 'https://b.com:8443']);
    });

    it.each(['*', 'a.com', 'http://a.com/', 'http://a.com/path', 'http://a.com,*', ' , '])(
      'refuses %j',
      (value) => {
        expect(parseError({ ...VALID, CORS_ORIGINS: value })).toContain('CORS_ORIGINS');
      },
    );
  });

  describe('the database: exactly one of USE_TEST_DATABASE=true or DATABASE_URL', () => {
    const { DATABASE_URL, ...withoutDatabase } = VALID;

    it('USE_TEST_DATABASE=true alone → the shared test database', () => {
      const env = parseEnv({ ...withoutDatabase, USE_TEST_DATABASE: 'true' });

      expect(env.databaseUrl).toBe(TEST_DB_CONNECTION_URL);
      expect(env.databaseTarget).toBe('test');
    });

    it.each([undefined, 'false', ' false ', ''])(
      'DATABASE_URL alone (USE_TEST_DATABASE=%j) → that database',
      (useTest) => {
        const env = parseEnv({ ...VALID, USE_TEST_DATABASE: useTest });

        expect(env.databaseUrl).toBe(DATABASE_URL);
        expect(env.databaseTarget).toBe('configured');
      },
    );

    it('neither variable exposes the raw sources on env', () => {
      const env = parseEnv({ ...withoutDatabase, USE_TEST_DATABASE: 'true' });

      expect(env).not.toHaveProperty('DATABASE_URL');
      expect(env).not.toHaveProperty('USE_TEST_DATABASE');
    });

    it('both set → refuses to start, naming both', () => {
      const message = parseError({ ...VALID, USE_TEST_DATABASE: 'true' });

      expect(message).toContain('both set');
      expect(message).toContain('USE_TEST_DATABASE');
      expect(message).toContain('DATABASE_URL');
    });

    it.each([
      ['neither set', {}],
      ['USE_TEST_DATABASE=false and no DATABASE_URL', { USE_TEST_DATABASE: 'false' }],
      ['blank DATABASE_URL', { DATABASE_URL: '  ' }],
    ])('%s → refuses to start, saying what to set', (_case, extra) => {
      const message = parseError({ ...withoutDatabase, ...extra });

      expect(message).toContain('No database');
      expect(message).toContain('USE_TEST_DATABASE=true');
      expect(message).toContain('DATABASE_URL');
    });

    it.each(['yes', '1', 'TRUE', 'on'])('USE_TEST_DATABASE=%j → refuses to start', (value) => {
      const message = parseError({ ...withoutDatabase, USE_TEST_DATABASE: value });

      expect(message).toContain('USE_TEST_DATABASE');
      expect(message).toContain('Must be true or false');
    });

    it('the test database URL uses the restricted role, the pooler and full TLS checks', () => {
      const url = new URL(TEST_DB_CONNECTION_URL);

      expect(url.username).toBe('user_dev');
      expect(url.hostname).toContain('-pooler');
      expect(url.searchParams.get('sslmode')).toBe('verify-full');
    });
  });
});
