import type { FastifyReply, FastifyRequest } from "fastify";
import { getAdminSettings } from "./settings.js";

let cached: { at: number; idleMs: number } | null = null;

async function idleWindowMs(): Promise<number> {
  const now = Date.now();
  if (cached && now - cached.at < 30_000) return cached.idleMs;
  const row = await getAdminSettings();
  const idleMin = Math.min(10_080, Math.max(5, row.sessionIdleTimeoutMin || 60));
  cached = { at: now, idleMs: idleMin * 60_000 };
  return cached.idleMs;
}

/**
 * Enforce Admin → session idle timeout. The cookie maxAge is an 8-hour cap;
 * this hook ends the session when authenticated requests stop for the
 * configured number of minutes. An open tab that calls /api/session/ping
 * counts as activity.
 */
export async function enforceSessionIdle(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.session?.userId) return;
  const idleMs = await idleWindowMs();
  const last = req.session.lastActivityAt;
  const now = Date.now();
  if (typeof last === "number" && Number.isFinite(last) && now - last > idleMs) {
    await req.session.destroy();
    return reply.code(401).send({ error: "Session expired" });
  }
  req.session.lastActivityAt = now;
}
