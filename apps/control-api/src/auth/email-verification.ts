/**
 * Email verification links (card 23.4). The only way an address counts as proven is that its
 * owner opened a one-time link sent to it: a portal sign-up, or an account that joined through an
 * invitation (whose link the inviter may have seen as well, so accepting it proves nothing). The
 * link opens `<PUBLIC_PORTAL_URL>/verify-email`, which calls `POST /portal/verify-email`.
 */
import { createHash, randomBytes } from 'node:crypto';

import { prefixedId } from '@dirouter/shared';

import type { MailService } from '../infra/mail.service.js';
import type { PrismaService } from '../infra/prisma.service.js';

/** Lifetime of an email verification link. */
export const VERIFY_TTL_MS = 24 * 3600 * 1000;

export const verificationTokenHash = (token: string) =>
  createHash('sha256').update(token).digest('base64url');

/**
 * Issues a new one-time link (older unused links stop working) and emails it. Only the token's
 * hash is stored; the token itself exists in the email alone. `false` when the email did not go out.
 */
export async function sendEmailVerification(
  deps: { db: PrismaService['client']; mail: MailService; portalUrl: string },
  user: { id: string; email: string; name: string },
  reason: 'signup' | 'invitation',
): Promise<boolean> {
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  await deps.db.$transaction([
    deps.db.emailVerification.updateMany({
      where: { userId: user.id, usedAt: null, expiresAt: { gt: now } },
      data: { expiresAt: now },
    }),
    deps.db.emailVerification.create({
      data: {
        id: prefixedId('evf'),
        userId: user.id,
        tokenHash: verificationTokenHash(token),
        expiresAt: new Date(now.getTime() + VERIFY_TTL_MS),
      },
    }),
  ]);
  const link = `${deps.portalUrl.replace(/\/+$/, '')}/verify-email?token=${token}`;
  const sent = await deps.mail.send({
    to: user.email,
    subject: 'Confirm your email address for DiRouter',
    text:
      reason === 'signup'
        ? [
            `Hello ${user.name},`,
            '',
            'Open this link to confirm your email address and activate your account:',
            link,
            '',
            'The link works once and expires in 24 hours. Until then you cannot create API keys,',
            'and the welcome credit is added once the address is confirmed.',
            '',
            'If you did not sign up for DiRouter, you can ignore this email.',
          ].join('\n')
        : [
            `Hello ${user.name},`,
            '',
            'You joined an organization on DiRouter through an invitation. Open this link to',
            'confirm your email address:',
            link,
            '',
            'The link works once and expires in 24 hours. Until then you cannot create API keys.',
            '',
            'If you did not accept an invitation to DiRouter, you can ignore this email.',
          ].join('\n'),
  });
  return sent.ok;
}
