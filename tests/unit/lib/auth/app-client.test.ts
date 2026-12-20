/** The apps' client header and bearer tokens (GitHub issue #99). */
import { describe, expect, it } from '@jest/globals';
import {
  readAppClient,
  readBearerToken,
  readClientKind,
} from '../../../../src/lib/auth/app-client.js';
import { BadRequestError } from '../../../../src/lib/errors/index.js';

describe('readAppClient', () => {
  it('reads android/<version>, also with a build suffix', () => {
    expect(readAppClient('android/1.4.2')).toEqual({ platform: 'android', version: '1.4.2' });
    expect(readAppClient('android/0.1.57-debug')).toEqual({
      platform: 'android',
      version: '0.1.57',
    });
  });

  it('no header → a website (undefined)', () => {
    expect(readAppClient(undefined)).toBeUndefined();
    expect(readAppClient('')).toBeUndefined();
  });

  it.each(['ios/1.0.0', 'android/1.2', 'android/x', 'android/1.2.3 extra', 'Android/1.2.3'])(
    '%s → 400 BAD_CLIENT',
    (value) => {
      expect(() => readAppClient(value)).toThrow(BadRequestError);
    },
  );

  it('a repeated header (array) → 400', () => {
    expect(() => readAppClient(['android/1.0.0', 'android/1.0.0'])).toThrow(BadRequestError);
  });
});

describe('readBearerToken', () => {
  it('reads the JWT after "Bearer"', () => {
    expect(readBearerToken('Bearer aaa.bbb.ccc')).toBe('aaa.bbb.ccc');
    expect(readBearerToken('bearer a-b.c_d.e')).toBe('a-b.c_d.e');
  });

  it('none → undefined; anything else → 400 BAD_AUTHORIZATION', () => {
    expect(readBearerToken(undefined)).toBeUndefined();
    expect(() => readBearerToken('Basic dXNlcg==')).toThrow(BadRequestError);
    expect(() => readBearerToken('Bearer not-a-jwt')).toThrow(BadRequestError);
  });
});

describe('readClientKind (Insights, #106)', () => {
  it('tells the website, the Home Screen app and the Android app apart', () => {
    expect(readClientKind({})).toEqual({ client: 'website' });
    expect(readClientKind({ 'x-quickchess-surface': 'home-screen' })).toEqual({
      client: 'home-screen',
    });
    expect(readClientKind({ 'x-quickchess-client': 'android/1.0.5-debug' })).toEqual({
      client: 'android',
      androidVersion: '1.0.5',
    });
  });

  it('never throws: an unknown client counts as the website', () => {
    expect(readClientKind({ 'x-quickchess-client': 'ios/1.0.0' })).toEqual({ client: 'website' });
    expect(readClientKind({ 'x-quickchess-surface': 'something' })).toEqual({ client: 'website' });
  });
});
