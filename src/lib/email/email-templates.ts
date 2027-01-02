/**
 * The emails QuickChess sends (GitHub issue #134): each function returns the subject, the plain
 * text and the HTML, for sendEmail (services/email.service.ts). Simple on purpose: the full
 * designs, and the other emails, are GitHub issue #139.
 *
 * The text and the HTML come from the same content, so they can't say different things.
 */

export interface EmailContent {
  /** Which email it is, for the logs. */
  type: string;
  subject: string;
  /** Plain text: shown by mail apps that don't show HTML. */
  text: string;
  html: string;
}

/** An email that carries a link, and how long the link works. */
interface LinkParams {
  username: string;
  link: string;
  validForHours: number;
}

/**
 * The code that verifies an email (GitHub issue #18). It doesn't name the player: anyone can sign up
 * with someone else's address, and a username may be a link.
 */
export function buildVerifyEmail(params: { code: string; validForMinutes: number }): EmailContent {
  return buildEmail('verify-email', 'Your QuickChess verification code', {
    paragraphs: ['Hello,', 'Enter this code in QuickChess to verify your email:'],
    code: params.code,
    note:
      `This code works for ${params.validForMinutes} minutes. Don't share it with anyone. ` +
      "Didn't sign up? Ignore this email.",
  });
}

export function buildResetPasswordEmail(params: LinkParams): EmailContent {
  return buildEmail('reset-password', 'Reset your QuickChess password', {
    paragraphs: [
      `Hi ${params.username},`,
      'We received a request to reset your password. Choose a new one with the button below.',
    ],
    button: { label: 'Choose a new password', link: params.link },
    note:
      `This link works for ${formatHours(params.validForHours)}. Didn't ask for this? ` +
      'Ignore this email: your password stays the same.',
  });
}

/** To the OLD address, so the owner hears of a change they didn't make. */
export function buildEmailChangedEmail(params: {
  username: string;
  newEmail: string;
}): EmailContent {
  return buildEmail('email-changed', 'Your QuickChess email was changed', {
    paragraphs: [
      `Hi ${params.username},`,
      `Your account's email is now ${hideMostOf(params.newEmail)}. ` +
        'We no longer send your account emails to this address.',
    ],
  });
}

export function buildAccountDeletedEmail({ username }: { username: string }): EmailContent {
  return buildEmail('account-deleted', 'Your QuickChess account was deleted', {
    paragraphs: [
      `Hi ${username},`,
      'Your account and your games against the computer have been deleted. Your games against ' +
        "other people stay in their history, with your username. Thanks for playing: you're " +
        'always welcome back.',
    ],
  });
}

/** An admin's own text (POST /admin/test-email). */
export function buildTestEmail(subject: string, message: string): EmailContent {
  return buildEmail('test', subject, { paragraphs: [message] });
}

// ── helpers ──────────────────────────────────────────────────────────────────

interface Body {
  paragraphs: string[];
  /** A code to type in, shown large. */
  code?: string;
  button?: { label: string; link: string };
  /** Small print under the code or button. */
  note?: string;
}

function buildEmail(type: string, subject: string, body: Body): EmailContent {
  return { type, subject, text: renderText(body), html: renderHtml(body) };
}

function renderText({ paragraphs, code, button, note }: Body): string {
  return [
    ...paragraphs,
    ...(code ? [code] : []),
    ...(button ? [`${button.label}: ${button.link}`] : []),
    ...(note ? [note] : []),
    'The QuickChess team',
  ].join('\n\n');
}

/** Styles are inline: many mail apps drop <style> blocks. */
function renderHtml({ paragraphs, code, button, note }: Body): string {
  const parts = paragraphs.map(
    // HTML ignores line breaks in text, so they become <br>.
    (text) => `<p>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</p>`,
  );
  if (code) {
    parts.push(
      `<p style="font-size:32px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p>`,
    );
  }
  if (button) {
    const link = escapeHtml(button.link);
    parts.push(
      `<p><a href="${link}" style="display:inline-block;padding:12px 20px;border-radius:8px;` +
        'background:#f59e0b;color:#1c1917;font-weight:600;text-decoration:none">' +
        `${escapeHtml(button.label)}</a></p>`,
      // For mail apps where the button doesn't work.
      `<p style="font-size:13px;word-break:break-all">Or open this link: ${link}</p>`,
    );
  }
  if (note) parts.push(`<p style="font-size:13px">${escapeHtml(note)}</p>`);
  parts.push('<p>The QuickChess team</p>');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"></head>' +
    '<body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#1c1917">' +
    `${parts.join('')}</body></html>`
  );
}

/** Text put into HTML: a username like "<b>" must show as it is, never run as HTML. */
function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatHours(hours: number): string {
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

/** "alice@gmail.com" → "a•••@gmail.com". */
function hideMostOf(email: string): string {
  return `${email.slice(0, 1)}•••${email.slice(email.lastIndexOf('@'))}`;
}
