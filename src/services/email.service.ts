/**
 * Sends email through AWS SES (GitHub issue #134).
 *
 * With any of the four email settings missing from .env (your machine, the tests), nothing is
 * sent: the log says which email it would have been, and the caller goes on as usual.
 *
 * The logs name an email by its type and the user's id only: never the address, the subject or
 * the body, which can hold a private link.
 */
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { env } from '../config/env.js';
import type { EmailContent } from '../lib/email/email-templates.js';
import { BadGatewayError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';

const logger = rootLogger.child({ service: 'email' });

/** The longest one email may take, the SDK's own retries included. */
const SEND_TIMEOUT_MS = 15_000;

/** Whether the four email settings are there. Without them no player can verify an email (#18). */
export function isEmailConfigured(): boolean {
  return Boolean(
    env.AWS_REGION && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.MAIL_FROM,
  );
}

export interface Email extends EmailContent {
  to: string;
  /**
   * Whose email it is, for the logs. Always given, because e.g. someone resetting a password isn't
   * signed in, so the request doesn't say who they are. null: not a user's email (the test email).
   */
  userId: string | null;
}

// Created with the first email and reused: it keeps its connection to AWS open.
let client: SESv2Client | undefined;

/**
 * Send one email. Returns true when SES accepted it (which doesn't yet mean it reached the
 * inbox), or false when the settings are missing and nothing was sent. SES's message id, for
 * tracing an email, is in the log.
 *
 * Throws 502 EMAIL_NOT_SENT with SES's own reason, meant for admins: don't show it to players; or
 * 502 EMAIL_RESULT_UNKNOWN when SES didn't answer in time.
 */
export async function sendEmail(email: Email): Promise<boolean> {
  const { type, to, userId, subject, text, html } = email;
  const about = { type, ...(userId && { userId }) };

  const { AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, MAIL_FROM } = env;
  if (!AWS_REGION || !AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY || !MAIL_FROM) {
    logger.warn('email not sent: AWS_* or MAIL_FROM missing in .env', about);
    return false;
  }

  logger.info('sending email', about);
  const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS);
  try {
    client ??= new SESv2Client({
      region: AWS_REGION,
      credentials: { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY },
    });
    const result = await client.send(
      new SendEmailCommand({
        FromEmailAddress: MAIL_FROM,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: {
              Text: { Data: text, Charset: 'UTF-8' },
              Html: { Data: html, Charset: 'UTF-8' },
            },
          },
        },
      }),
      { abortSignal: timeout },
    );
    logger.info('email accepted by SES', { ...about, messageId: result.MessageId });
    return true;
  } catch (error) {
    // SES may have accepted it just before we stopped waiting.
    if (timeout.aborted) {
      logger.error('email result unknown: no answer from SES in time', about);
      throw new BadGatewayError(
        'No answer from SES in time: the email may or may not have been sent',
        { code: 'EMAIL_RESULT_UNKNOWN' },
      );
    }
    // SES names the address in some refusals (e.g. an unverified one in the sandbox). Taken out of
    // the thrown error too, and no `cause`: callers log it (better-auth does).
    const original = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const reason = original.replaceAll(to, '[recipient]');
    logger.error('email not sent', { ...about, reason });
    throw new BadGatewayError(reason, { code: 'EMAIL_NOT_SENT' });
  }
}
