import "fastify";

declare module "fastify" {
  interface Session {
    userId?: string;
    /** Epoch ms of the last authenticated request. Idle timeout is enforced from this. */
    lastActivityAt?: number;
    oidcNonce?: string;
    oidcState?: string;
    oidcCodeVerifier?: string;
  }
}
