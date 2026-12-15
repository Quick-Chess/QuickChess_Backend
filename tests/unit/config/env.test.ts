import { describe, expect, it } from '@jest/globals';
import { parseEnv } from '../../../src/config/env.js';

/** Run parseEnv and return the thrown message (or fail if it didn't throw). */
function parseError(source: NodeJS.ProcessEnv): string {
  try {
    parseEnv(source);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected parseEnv to throw');
}

/** A complete, valid set; every test source starts from this. */
const VALID = {
  APP_ENV: 'development',
  PORT: '3000',
  MAX_LIVE_GAMES: '5',
  CORS_ORIGINS: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://user@localhost/db',
  JWT_SECRET: 'a-secret-of-at-least-thirty-two-characters',
  ACCESS_TOKEN_TTL: '15m',
  REFRESH_TOKEN_TTL: '7d',
};

describe('parseEnv', () => {
  it('reads a complete set, converting numbers and lists', () => {
    expect(parseEnv({ ...VALID })).toEqual({
      ...VALID,
      PORT: 3000,
      MAX_LIVE_GAMES: 5,
      CORS_ORIGINS: [VALID.CORS_ORIGINS],
    });
  });

  it.each(Object.keys(VALID))('%s missing or blank → refuses to start, naming it', (key) => {
    expect(parseError({ ...VALID, [key]: undefined })).toContain(key);
    expect(parseError({ ...VALID, [key]: '   ' })).toContain(key);
  });

  it('reports every invalid variable at once', () => {
    const message = parseError({ ...VALID, PORT: 'abc', ACCESS_TOKEN_TTL: '15' });

    expect(message).toContain('Invalid environment configuration');
    expect(message).toContain('PORT');
    expect(message).toContain('ACCESS_TOKEN_TTL');
  });

  it.each(['development', 'production'])('accepts APP_ENV=%s', (value) => {
    expect(parseEnv({ ...VALID, APP_ENV: value }).APP_ENV).toBe(value);
  });

  it.each(['dev', 'prod', 'test', 'Production'])('refuses APP_ENV=%s', (value) => {
    expect(parseError({ ...VALID, APP_ENV: value })).toContain('APP_ENV');
  });

  it('refuses a JWT_SECRET shorter than 32 characters', () => {
    expect(parseError({ ...VALID, JWT_SECRET: 'short' })).toContain('JWT_SECRET');
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(parseEnv({ ...VALID }))).toBe(true);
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
});
