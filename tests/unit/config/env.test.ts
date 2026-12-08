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

/** The one required variable; every test source starts from this. */
const REQUIRED = { DATABASE_URL: 'postgresql://user@localhost/db' };

describe('parseEnv', () => {
  it('applies defaults when only the required variable is set', () => {
    const env = parseEnv({ ...REQUIRED });

    expect(env).toMatchObject({
      NODE_ENV: 'development',
      HOST: '0.0.0.0',
      PORT: 3000,
      TRUST_PROXY: false,
    });
    expect(env.LOG_LEVEL).toBeUndefined();
  });

  it('converts numeric strings to numbers', () => {
    expect(parseEnv({ ...REQUIRED, PORT: '8080' })).toMatchObject({ PORT: 8080 });
  });

  it('treats blank values as "not set" and falls back to defaults', () => {
    const env = parseEnv({ ...REQUIRED, PORT: '', LOG_LEVEL: '   ' });

    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBeUndefined();
  });

  it('reports every invalid variable at once', () => {
    const message = parseError({ ...REQUIRED, PORT: 'abc', NODE_ENV: 'staging' });

    expect(message).toContain('Invalid environment configuration');
    expect(message).toContain('PORT');
    expect(message).toContain('NODE_ENV');
  });

  it('DATABASE_URL missing or blank → refuses to start, naming it', () => {
    expect(parseError({})).toContain('DATABASE_URL');
    expect(parseError({ DATABASE_URL: '   ' })).toContain('DATABASE_URL');
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(parseEnv({ ...REQUIRED }))).toBe(true);
  });

  describe('CORS_ORIGINS', () => {
    it('splits a comma-separated list and trims whitespace', () => {
      expect(
        parseEnv({ ...REQUIRED, CORS_ORIGINS: ' http://a.com , http://b.com,, ' }).CORS_ORIGINS,
      ).toEqual(['http://a.com', 'http://b.com']);
    });
  });

  describe('TRUST_PROXY', () => {
    it.each([
      ['false', false],
      ['true', true],
      ['TRUE', true],
      ['1', 1],
      ['2', 2],
      [' 1 ', 1],
    ])('parses %j', (raw, expected) => {
      expect(parseEnv({ ...REQUIRED, TRUST_PROXY: raw }).TRUST_PROXY).toEqual(expected);
    });

    it.each(['yes', '-1', '1.5', 'loopback', '10.0.0.0/8'])('rejects %j', (raw) => {
      expect(parseError({ ...REQUIRED, TRUST_PROXY: raw })).toContain('TRUST_PROXY');
    });
  });
});
