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
  /**
   * The end of the display and the session's own revocation. They stay apart because a running
   * command listens to them, and WebKit never frees a page with a listener on `AbortSignal.any`.
   * See "A joined abort signal keeps its page" in plans/browser-workarounds.md.
   */
  readonly ends: readonly AbortSignal[]
  launch(image: ImageEligibility): GraphicsGrant
}

const sessions = new WeakMap<GraphicsSession, SessionOwner>()
/** Each primary grant a session issued for one image, with whether it is still unrevoked. */
const primaryGrants = new WeakMap<GraphicsGrant, () => boolean>()

export function registerPrimaryGrant(grant: GraphicsGrant, live: () => boolean): void {
  primaryGrants.set(grant, live)
}

/** True only for a session's unrevoked primary grant; a direct grant or none is false. */
export function primaryGrantLive(grant: GraphicsGrant | undefined): boolean {
  const live = grant && primaryGrants.get(grant)
  return live !== undefined && live()
}

export function sessionEnded(owner: SessionOwner): boolean {
  return owner.ends.some((end) => end.aborted)
}

export function graphicsSessionOwner(session: GraphicsSession, display: object): SessionOwner {
  const owner = sessions.get(session)
  if (owner?.display !== display) throw new Error("Foreign graphics session")
  if (sessionEnded(owner)) throw new Error("Revoked graphics session")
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
  sessions.set(session, { display, ends: [lifetime, controller.signal], launch })
  return session
}
