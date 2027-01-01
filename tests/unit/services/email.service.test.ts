/**
 * Sending email (GitHub issue #134) with AWS SES faked: what is sent, what happens without the
 * settings or when SES refuses, and that the logs hold no address, subject or link.
 */
import type { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { env as realEnv } from '../../../src/config/env.js';
import { buildResetPasswordEmail } from '../../../src/lib/email/email-templates.js';

const SETTINGS = {
  AWS_REGION: 'ap-south-1',
  AWS_ACCESS_KEY_ID: 'test-key-id',
  AWS_SECRET_ACCESS_KEY: 'test-secret',
  MAIL_FROM: 'no-reply@example.com',
};
const LINK = 'https://chess.example.com/reset?token=private-token';
const email = {
  ...buildResetPasswordEmail({ username: 'alice', link: LINK, validForHours: 1 }),
  to: 'alice@example.com',
  userId: 'user-1',
};

const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

/** SES's answer to every email, and what it was asked to send. */
type SesAnswer = () => Promise<{ MessageId: string }>;
const accept: SesAnswer = () => Promise.resolve({ MessageId: 'message-1' });

/** The service with these settings and SES faked. */
async function loadEmailService(
  settings: Partial<Record<keyof typeof SETTINGS, string>>,
  answer: SesAnswer = accept,
) {
  jest.resetModules();
  jest.unstable_mockModule('../../../src/config/env.js', () => ({
    env: { ...realEnv, ...settings },
  }));
  jest.unstable_mockModule('../../../src/lib/logger/index.js', () => ({
    logger: { child: () => log },
  }));
  // Imported after the reset: the copy of the SDK the service gets.
  const { SESv2Client } = await import('@aws-sdk/client-sesv2');
  const send = jest.spyOn(SESv2Client.prototype, 'send').mockImplementation(answer as never);
  const service = await import('../../../src/services/email.service.js');
  return { ...service, send };
}

const allLogs = () =>
  JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);

beforeEach(() => {
  jest.clearAllMocks();
});

describe('isEmailConfigured', () => {
  it('true only with all four settings', async () => {
    expect((await loadEmailService(SETTINGS)).isEmailConfigured()).toBe(true);
    for (const name of Object.keys(SETTINGS)) {
      const { isEmailConfigured } = await loadEmailService({ ...SETTINGS, [name]: undefined });
      expect(isEmailConfigured()).toBe(false);
    }
  });
});

describe('sendEmail', () => {
  it('sends the subject, text and HTML from MAIL_FROM and returns true', async () => {
    const { sendEmail, send } = await loadEmailService(SETTINGS);

    await expect(sendEmail(email)).resolves.toBe(true);

    expect(send).toHaveBeenCalledTimes(1);
    const { input } = send.mock.calls[0]![0] as unknown as SendEmailCommand;
    expect(input.FromEmailAddress).toBe('no-reply@example.com');
    expect(input.Destination).toEqual({ ToAddresses: ['alice@example.com'] });
    expect(input.Content?.Simple?.Subject?.Data).toBe(email.subject);
    expect(input.Content?.Simple?.Body?.Text?.Data).toBe(email.text);
    expect(input.Content?.Simple?.Body?.Html?.Data).toBe(email.html);
  });

  it('logs the type and the user id, never the address, subject or link', async () => {
    const { sendEmail } = await loadEmailService(SETTINGS);

    await sendEmail(email);

    expect(log.info).toHaveBeenCalledWith('email accepted by SES', {
      type: 'reset-password',
      userId: 'user-1',
      messageId: 'message-1',
    });
    for (const secret of [email.to, email.subject, 'private-token']) {
      expect(allLogs()).not.toContain(secret);
    }
  });

  it.each(Object.keys(SETTINGS))('without %s: logged, not sent, no error', async (name) => {
    const { sendEmail, send } = await loadEmailService({ ...SETTINGS, [name]: undefined });

    await expect(sendEmail(email)).resolves.toBe(false);

    expect(send).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('email not sent'), {
      type: 'reset-password',
      userId: 'user-1',
    });
  });

  it('SES refuses → 502 EMAIL_NOT_SENT with its reason, the address hidden in the error and the log', async () => {
    const refusal = new Error('Email address is not verified: alice@example.com');
    refusal.name = 'MessageRejected';
    const { sendEmail } = await loadEmailService(SETTINGS, () => Promise.reject(refusal));

    await expect(sendEmail(email)).rejects.toMatchObject({
      statusCode: 502,
      code: 'EMAIL_NOT_SENT',
      message: 'MessageRejected: Email address is not verified: [recipient]',
      cause: undefined,
    });

    expect(log.error).toHaveBeenCalledWith('email not sent', {
      type: 'reset-password',
      userId: 'user-1',
      reason: 'MessageRejected: Email address is not verified: [recipient]',
    });
  });

  it('no answer in time → 502 EMAIL_RESULT_UNKNOWN, not "not sent"', async () => {
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    const { sendEmail } = await loadEmailService(SETTINGS, () =>
      Promise.reject(new Error('Request aborted')),
    );

    await expect(sendEmail(email)).rejects.toMatchObject({
      statusCode: 502,
      code: 'EMAIL_RESULT_UNKNOWN',
    });

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('email result unknown'), {
      type: 'reset-password',
      userId: 'user-1',
    });
  });
});
