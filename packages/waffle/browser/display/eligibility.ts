import type { GraphicsGrant } from "./protocol.js"

export interface GraphicsSession {
  revoke(): void
}

export interface ImageEligibility {
  readonly pid: number
  readonly generation: number
  readonly signal: AbortSignal
  active(): boolean
}

interface SessionOwner {
  readonly display: object
  readonly signal: AbortSignal
  launch(image: ImageEligibility): GraphicsGrant
}

const sessions = new WeakMap<GraphicsSession, SessionOwner>()

export function graphicsSessionOwner(session: GraphicsSession, display: object): SessionOwner {
  const owner = sessions.get(session)
  if (owner?.display !== display) throw new Error("Foreign graphics session")
  if (owner.signal.aborted) throw new Error("Revoked graphics session")
  return owner
}

/** The broker can resolve a policy without loading the display port or open codec. */
export function registerSession(
  display: object,
  lifetime: AbortSignal,
  launch: SessionOwner["launch"],
): GraphicsSession {
  const controller = new AbortController()
  const session = Object.freeze({ revoke: () => controller.abort() })
  const signal = AbortSignal.any([lifetime, controller.signal])
  sessions.set(session, { display, signal, launch })
  return session
}
