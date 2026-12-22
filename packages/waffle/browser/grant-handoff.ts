import type { AudioSession, OwnedAudioGrant, RuntimeAudio } from "./audio/protocol.js"
import type { MediaSession, OwnedMediaGrant, RuntimeMedia } from "./media/owner.js"

interface GrantLifecycle {
  dispose(): void
  retired(): Promise<void>
}

/**
 * Only a private claimant can post the connection and take responsibility for
 * guest exit proof. A page wrapper's collection says nothing about Worker clones.
 */
export class GrantHandoff<Public extends GrantLifecycle, Owned extends Public> {
  readonly #pending = new WeakMap<GrantLifecycle, () => Owned>()

  constructor(private readonly rollback: (unused: Owned) => void) {}

  publish(owned: Owned, fields: Omit<Public, keyof GrantLifecycle>) {
    let live: Owned | undefined = owned
    let claimed = false
    const handle = Object.freeze({
      ...fields,
      dispose: () => {
        this.#pending.delete(handle)
        live?.dispose()
      },
      retired: (): Promise<void> => retired,
    })
    const retired = owned.retired().then(() => {
      this.#pending.delete(handle)
      if (!claimed && live) this.rollback(live)
      live = undefined
    })
    this.#pending.set(handle, () => {
      claimed = true
      return live!
    })
    return handle
  }

  claim(handle: Public): Owned {
    const take = this.#pending.get(handle)
    if (!take) throw new Error("Grant already claimed or retired")
    this.#pending.delete(handle)
    return take()
  }
}

/** A command can use only the issuer registered by its own runtime's facade. */
class SessionHandoff<Session extends { dispose(): void }, Owner, Grant> {
  readonly #sessions = new WeakMap<Session, { owner: Owner; mint: () => Grant }>()

  publish(session: Session, owner: Owner, mint: () => Grant): Session {
    const handle = Object.freeze({
      ...session,
      dispose: () => {
        this.#sessions.delete(handle)
        session.dispose()
      },
    })
    this.#sessions.set(handle, { owner, mint })
    return handle
  }

  resolve(session: Session, owner: Owner): () => Grant | undefined {
    const issuer = this.#sessions.get(session)
    if (!issuer || issuer.owner !== owner)
      throw new TypeError("Foreign or disposed hardware session")
    return () => this.#sessions.get(session)?.mint()
  }
}

export const audioSessions = new SessionHandoff<AudioSession, RuntimeAudio, OwnedAudioGrant>()
export const mediaSessions = new SessionHandoff<MediaSession, RuntimeMedia, OwnedMediaGrant>()
