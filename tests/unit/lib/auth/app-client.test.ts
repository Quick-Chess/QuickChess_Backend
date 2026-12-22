/** The apps' client header and bearer tokens (GitHub issue #99). */
import { describe, expect, it } from '@jest/globals';
import {
  readAppClient,
  readAppClientFromUserAgent,
  readAppClientOf,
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

// The cookie-based app says its version in the User-Agent (GitHub issue #145).
const WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Version/4.0 Chrome/131.0.6778.39 Mobile Safari/537.36';

describe('readAppClientFromUserAgent (#145)', () => {
  it('reads QuickChessAndroid/<version> at the end of the WebView User-Agent, also with a build suffix', () => {
    expect(readAppClientFromUserAgent(`${WEBVIEW_UA} QuickChessAndroid/1.4.2`)).toEqual({
      platform: 'android',
      version: '1.4.2',
    });
    expect(readAppClientFromUserAgent(`${WEBVIEW_UA} QuickChessAndroid/1.0.57-debug`)).toEqual({
      platform: 'android',
      version: '1.0.57',
    });
    expect(readAppClientFromUserAgent(`QuickChessAndroid/2.0.0 ${WEBVIEW_UA}`)?.version).toBe(
      '2.0.0',
    );
  });

  it.each([
    ['no User-Agent', undefined],
    ['an empty one', ''],
    ['a browser', WEBVIEW_UA],
    ['another app', `${WEBVIEW_UA} SomeApp/1.4.2`],
    ['our name glued to another word', `${WEBVIEW_UA} NotQuickChessAndroid/1.4.2`],
    ['a version that is not x.y.z', `${WEBVIEW_UA} QuickChessAndroid/1.4`],
    ['a too-long version part', `${WEBVIEW_UA} QuickChessAndroid/123456.1.1`],
    ['trailing garbage', `${WEBVIEW_UA} QuickChessAndroid/1.4.2abc`],
    ['a huge User-Agent', `${'x'.repeat(2000)} QuickChessAndroid/1.4.2`],
  ])('%s → not the app (and never throws)', (_case, userAgent) => {
    expect(readAppClientFromUserAgent(userAgent)).toBeUndefined();
  });
});

describe('readAppClientOf (#145)', () => {
  it('the header of token-based apps first, else the User-Agent, else nothing', () => {
    expect(
      readAppClientOf({
        'x-quickchess-client': 'android/1.2.0',
        'user-agent': `${WEBVIEW_UA} QuickChessAndroid/1.4.2`,
      }),
    ).toEqual({ platform: 'android', version: '1.2.0' });
    expect(readAppClientOf({ 'user-agent': `${WEBVIEW_UA} QuickChessAndroid/1.4.2` })).toEqual({
      platform: 'android',
      version: '1.4.2',
    });
    expect(readAppClientOf({ 'user-agent': WEBVIEW_UA })).toBeUndefined();
    expect(readAppClientOf({})).toBeUndefined();
  });

  it('a bad header is still 400, whatever the User-Agent says', () => {
    expect(() =>
      readAppClientOf({
        'x-quickchess-client': 'ios/1.0.0',
        'user-agent': `${WEBVIEW_UA} QuickChessAndroid/1.4.2`,
      }),
    ).toThrow(BadRequestError);
  });

  it('Insights counts the User-Agent app as the Android app', () => {
    expect(readClientKind({ 'user-agent': `${WEBVIEW_UA} QuickChessAndroid/1.4.2` })).toEqual({
      client: 'android',
      androidVersion: '1.4.2',
    });
    expect(readClientKind({ 'user-agent': WEBVIEW_UA })).toEqual({ client: 'website' });
  });
});
