import type { DisplayGpuClient } from "./gpu-bindings.js"

export interface GraphicsSession {
  revoke(): void
}

export interface SessionOwner {
  readonly display: object
  /**
   * The end of the display and the session's own revocation. They stay apart because a running
   * command listens to them, and WebKit never frees a page with a listener on `AbortSignal.any`.
   * See "A joined abort signal keeps its page" in plans/browser-workarounds.md.
   */
  readonly ends: readonly AbortSignal[]
  opened(client: DisplayGpuClient): void
}

const sessions = new WeakMap<GraphicsSession, SessionOwner>()

export function sessionEnded(owner: SessionOwner): boolean {
  return owner.ends.some((end) => end.aborted)
}

/** Its programs get no connection any more, though the last one may not be closed yet. */
export function isRevoked(session: GraphicsSession): boolean {
  const owner = sessions.get(session)
  return !owner || sessionEnded(owner)
}

/** Throws for a session of another display, and for one that has ended. */
export function graphicsSessionOwner(session: GraphicsSession, display: object): SessionOwner {
  const owner = sessions.get(session)
  if (owner?.display !== display) throw new Error("Foreign graphics session")
  if (sessionEnded(owner)) throw new Error("Revoked graphics session")
  return owner
}

export function registerSession(
  display: object,
  lifetime: AbortSignal,
  opened: SessionOwner["opened"],
): GraphicsSession {
  const controller = new AbortController()
  const session = Object.freeze({ revoke: () => controller.abort() })
  sessions.set(session, { display, ends: [lifetime, controller.signal], opened })
  return session
}
