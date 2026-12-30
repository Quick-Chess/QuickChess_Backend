/**
 * POST /admin/test-email (GitHub issue #134) with sendEmail faked: what it is given, and the
 * answer when the email is sent or refused. Who may call it, wrong input and missing settings:
 * admin.test.ts. sendEmail itself: tests/unit/services/email.service.test.ts.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BadGatewayError } from '../../../src/lib/errors/index.js';
import type { Email } from '../../../src/services/email.service.js';
import { createTestAdmin } from '../../support/players.js';
import { request } from '../../support/request.js';

const sendEmail = jest.fn<(email: Email) => Promise<boolean>>();
jest.unstable_mockModule('../../../src/services/email.service.js', () => ({ sendEmail }));
const { createApp } = await import('../../../src/app.js');

const app = createApp();
let cookie: string;

beforeEach(async () => {
  ({ cookie } = await createTestAdmin());
});

const post = (body: object) =>
  request(app).post('/admin/test-email').set('Cookie', cookie).send(body);

describe('POST /admin/test-email', () => {
  it('sent → 200 { sent: true }; line breaks stay in the message, a space in the subject', async () => {
    sendEmail.mockResolvedValue(true);

    const res = await post({
      to: 'someone@example.com',
      subject: 'Test\r\nBcc: other@example.com',
      message: 'Hi\nHow are you?',
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: true });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0];
    expect(email.to).toBe('someone@example.com');
    expect(email.subject).toBe('Test Bcc: other@example.com');
    expect(email.text).toContain('Hi\nHow are you?');
    expect(email.html).toContain('Hi<br>How are you?');
  });

  it("SES refuses → 502 EMAIL_NOT_SENT with SES's reason", async () => {
    const reason = 'MessageRejected: Email address is not verified: [recipient]';
    sendEmail.mockRejectedValue(new BadGatewayError(reason, { code: 'EMAIL_NOT_SENT' }));

    const res = await post({ to: 'someone@example.com', subject: 'Test', message: 'Hi' });

    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({ code: 'EMAIL_NOT_SENT', message: reason });
  });
});
