/**
 * Per-account login throttle stored in Postgres so a restart or a second
 * process cannot reset the lockout. Complements the per-IP rate limit on
 * `/api/auth/login`.
 */

import bcrypt from "bcrypt";
import { prisma } from "./prisma.js";

const MAX_ATTEMPTS_PER_WINDOW = 5;
const WINDOW_MS = 15 * 60 * 1000;

/**
 * Compared when the email is unknown so the response time matches a real
 * bcrypt check. Generated once per process.
 */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("not-a-real-account-password", 12);

export function dummyPasswordHash(): string {
  return DUMMY_PASSWORD_HASH;
}

function normalizeKey(identifier: string): string {
  return identifier.trim().toLowerCase();
}

export async function checkLoginAttempt(identifier: string): Promise<
  | { allowed: true }
  | { allowed: false; retryAfterSec: number }
> {
  const key = normalizeKey(identifier);
  if (!key) return { allowed: true };
  const row = await prisma.loginAttempt.findUnique({ where: { identifier: key } });
  if (!row?.lockedUntil) return { allowed: true };
  const now = Date.now();
  if (row.lockedUntil.getTime() <= now) return { allowed: true };
  return {
    allowed: false,
    retryAfterSec: Math.max(1, Math.ceil((row.lockedUntil.getTime() - now) / 1000)),
  };
}

export async function recordFailedLogin(identifier: string): Promise<void> {
  const key = normalizeKey(identifier);
  if (!key) return;
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const existing = await tx.loginAttempt.findUnique({ where: { identifier: key } });
    const windowOpen =
      existing &&
      now.getTime() - existing.windowStart.getTime() <= WINDOW_MS &&
      (existing.lockedUntil === null || existing.lockedUntil.getTime() > now.getTime());
    if (!existing || !windowOpen) {
      await tx.loginAttempt.upsert({
        where: { identifier: key },
        create: { identifier: key, failCount: 1, windowStart: now, lockedUntil: null },
        update: { failCount: 1, windowStart: now, lockedUntil: null },
      });
      return;
    }
    const failCount = existing.failCount + 1;
    const lockedUntil =
      failCount >= MAX_ATTEMPTS_PER_WINDOW
        ? new Date(existing.windowStart.getTime() + WINDOW_MS)
        : null;
    await tx.loginAttempt.update({
      where: { identifier: key },
      data: { failCount, lockedUntil },
    });
  });
}

export async function recordSuccessfulLogin(identifier: string): Promise<void> {
  const key = normalizeKey(identifier);
  if (!key) return;
  await prisma.loginAttempt.deleteMany({ where: { identifier: key } });
}

/** Drop lockouts and windows that have already expired. */
export async function purgeStaleLoginAttempts(): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const result = await prisma.loginAttempt.deleteMany({
    where: {
      OR: [
        { lockedUntil: { lt: now } },
        { lockedUntil: null, windowStart: { lt: cutoff } },
      ],
    },
  });
  return result.count;
}
