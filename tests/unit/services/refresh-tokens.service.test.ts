import { describe, expect, it, jest } from '@jest/globals';
import { readRefreshToken } from '../../../src/lib/auth/tokens.js';
import {
  setRefreshTokensRepository,
  type RefreshTokensRepository,
} from '../../../src/repositories/refresh-tokens.repository.js';
import { issueTokens, renewTokens } from '../../../src/services/refresh-tokens.service.js';

describe('refresh-tokens.service', () => {
  it('issues and renews 16-character token ids while accepting existing 4-char ids', async () => {
    const insert = jest.fn(async () => {});
    const renew = jest.fn(async () => 'alice');
    setRefreshTokensRepository({
      insert,
      renew,
      remove: jest.fn(async () => {}),
      removeExpiredTokens: jest.fn(async () => {}),
    } as unknown as RefreshTokensRepository);

    const user = { id: '00000000-0000-4000-8000-000000000001', username: 'alice' };
    const issued = await issueTokens(user);
    expect(insert).toHaveBeenCalledTimes(1);
    const issuedRow = (insert.mock.calls[0] as unknown as [{ tokenId: string }])[0];
    expect(issuedRow.tokenId).toHaveLength(16);

    const parsedIssued = await readRefreshToken(issued.refreshToken);
    expect(parsedIssued?.tokenId).toBe(issuedRow.tokenId);

    const renewed = await renewTokens(issued.refreshToken);
    expect(renew).toHaveBeenCalledTimes(1);
    const renewOpts = (renew.mock.calls[0] as unknown as [unknown, { newTokenId: string }])[1];
    expect(renewOpts.newTokenId).toHaveLength(16);
    const parsedRenewed = await readRefreshToken(renewed.refreshToken);
    expect(parsedRenewed?.tokenId).toBe(renewOpts.newTokenId);
  });
});
