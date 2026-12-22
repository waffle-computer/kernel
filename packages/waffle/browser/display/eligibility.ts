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
  const { signal } = controller
  const session = Object.freeze({ revoke: () => controller.abort() })
  // Not `AbortSignal.any`: a running command listens to this signal, and WebKit would keep the page.
  // See "A joined abort signal keeps its page" in plans/browser-workarounds.md.
  const end = () => controller.abort(lifetime.reason)
  if (lifetime.aborted) end()
  else lifetime.addEventListener("abort", end, { once: true, signal })
  sessions.set(session, { display, signal, launch })
  return session
}
