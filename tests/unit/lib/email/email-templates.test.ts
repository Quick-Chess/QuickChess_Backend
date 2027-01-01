/** The emails' content (GitHub issue #134): the code, links, how long they work, HTML escaping. */
import { describe, expect, it } from '@jest/globals';
import {
  buildAccountDeletedEmail,
  buildEmailChangedEmail,
  buildResetPasswordEmail,
  buildTestEmail,
  buildVerifyEmail,
} from '../../../../src/lib/email/email-templates.js';

const LINK = 'https://chess.example.com/page?token=abc&next=1';

it('verify-email has the code and how long it works, in the text and the HTML (#18)', () => {
  const email = buildVerifyEmail({ code: '012345', validForMinutes: 10 });

  expect(email.type).toBe('verify-email');
  for (const content of [email.text, email.html]) {
    expect(content).toContain('012345');
    expect(content).toContain('works for 10 minutes');
  }
  expect(email.subject).not.toContain('012345'); // subjects show on a locked phone
});

describe('reset-password', () => {
  it('has the link and how long it works, in the text and the HTML', () => {
    const email = buildResetPasswordEmail({ username: 'alice', link: LINK, validForHours: 24 });

    expect(email.type).toBe('reset-password');
    expect(email.text).toContain(LINK);
    expect(email.html).toContain(`href="${LINK.replace('&', '&amp;')}"`);
    for (const content of [email.text, email.html]) {
      expect(content).toContain('alice');
      expect(content).toContain('24 hours');
    }
    expect(email.subject).not.toContain('token');
  });

  it('says "1 hour", not "1 hours"', () => {
    const { text } = buildResetPasswordEmail({ username: 'alice', link: LINK, validForHours: 1 });
    expect(text).toContain('works for 1 hour.');
  });
});

it('email-changed shows the new address partly', () => {
  const email = buildEmailChangedEmail({ username: 'alice', newEmail: 'secret.name@gmail.com' });

  expect(email.type).toBe('email-changed');
  for (const content of [email.text, email.html]) {
    expect(content).toContain('s•••@gmail.com');
    expect(content).not.toContain('secret.name');
  }
});

it('account-deleted names the account', () => {
  const email = buildAccountDeletedEmail({ username: 'alice' });

  expect(email.type).toBe('account-deleted');
  expect(email.text).toContain('Hi alice,');
});

it('line breaks in a message are kept, in the text and the HTML', () => {
  const { html, text } = buildTestEmail('Test', 'Hi\r\nHow are you?\n\nBye');

  expect(html).toContain('<p>Hi<br>How are you?<br><br>Bye</p>');
  expect(text).toContain('Hi\r\nHow are you?\n\nBye');
});

it('HTML in a value is shown as text, never run', () => {
  const { html, text } = buildTestEmail('Test', `<script>alert("x")</script> & 'y'`);

  expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
  expect(html).not.toContain('<script>');
  expect(text).toContain('<script>'); // plain text has nothing to escape
});
