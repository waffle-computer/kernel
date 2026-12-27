/** Web Locks tell who is alive: the browser gives a lock back when its holder ends, however that happens. */

/** `navigator.locks`, or what a test puts in its place. */
export interface Locks {
  request<T>(name: string, options: LockOptions, use: (lock: Lock | null) => T): Promise<Awaited<T>>
}
const AGAIN_MS = 50
/** This page may have no locks at all, and never will. */
const FORBIDDEN = "SecurityError"

/**
 * A request that fails proves nothing. WebKit ends every request of a page that it suspends, and the holder of the lock
 * goes on. So it is made again until there is an answer.
 */
export async function insist<T>(ask: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    try {
      return await ask()
    } catch (error) {
      if (signal?.aborted || (error as Error).name === FORBIDDEN) throw error
      await pause()
    }
  }
}
/** Before the browser is asked again. */
export const pause = (ms = AGAIN_MS): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Resolves when the lock is free for others. */
export type GiveBack = () => Promise<void>
/**
 * Resolves when this agent has the lock. It then keeps it until it gives it back, or ends. `signal` ends the wait, with an `AbortError`.
 * `onTaken`: somebody has taken the lock away from it.
 */
export async function holdLock(
  locks: Locks,
  name: string,
  signal?: AbortSignal,
  onTaken?: () => void,
): Promise<GiveBack> {
  try {
    return await requestLock(locks, name, signal, onTaken)
  } catch (error) {
    if (signal?.aborted) await answered(locks).catch(() => undefined)
    throw error
  }
}
/**
 * The browser has answered everything that this agent has asked it before. It may have given a lock just before it heard that nobody
 * waits any more. That lock comes back when the agent hears of it, and one that goes to sleep earlier keeps it.
 */
export const answered = (locks: Locks): Promise<boolean> =>
  isTaken(locks, `asked-${crypto.randomUUID()}`)
function requestLock(
  locks: Locks,
  name: string,
  signal?: AbortSignal,
  onTaken = (): void => {},
): Promise<GiveBack> {
  return insist(
    () =>
      new Promise<GiveBack>((held, failed) => {
        let isHeld = false
        const keep = (): Promise<void> =>
          new Promise((end) => {
            isHeld = true
            held(() => {
              end()
              // Only then has the browser been told. An agent that goes to sleep before that keeps the lock.
              return whole.catch(() => undefined)
            })
          })
        const whole = locks.request(name, { signal }, keep)
        whole.catch((error: unknown) => (isHeld ? onTaken() : failed(error)))
      }),
    signal,
  )
}
/**
 * Resolves when nobody has the lock. Only then is its holder gone. The wait is shared: the browser can stop a page just as it hears of
 * that, and others may wait for the same.
 */
export function whenReleased(locks: Locks, name: string, signal?: AbortSignal): Promise<void> {
  return insist(() => locks.request(name, { signal, mode: "shared" }, () => undefined), signal)
}
/** Resolves when nobody has one of the locks. */
export async function whenOneReleased(
  locks: Locks,
  names: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const over = new AbortController()
  const either = AbortSignal.any([signal, over.signal])
  try {
    await Promise.race(names.map((name) => whenReleased(locks, name, either)))
  } finally {
    over.abort()
  }
}
/**
 * Whether somebody else has the lock now. The one who looks has it for a moment if it is free, so it is a shared one: two
 * who look at the same time would otherwise take each other for its holder.
 */
export function isTaken(locks: Locks, name: string): Promise<boolean> {
  return insist(() =>
    locks.request(name, { ifAvailable: true, mode: "shared" }, (lock) => lock === null),
  )
}
/**
 * For whoever waits for a lock that a page may have which Chromium keeps for a person who goes back. The browser can have stopped it with
 * the lock. It ends such a page as soon as somebody asks for the lock, but does nothing for those who asked before. It doesn't even give
 * the lock to the first of them then, only once somebody leaves the line. So each time after `ms`, somebody joins the line at its end and
 * leaves it again. A page that lives notices nothing of that. `nameOf` says for which lock, as soon as that is known. Gives back what ends
 * the asking.
 */
export function askAgain(locks: Locks, nameOf: () => string | undefined, ms: number): () => void {
  const asking = setInterval(() => {
    const name = nameOf()
    // The next time comes soon enough for a browser that refuses this one.
    if (name !== undefined) joinAndLeave(locks, name).catch(() => undefined)
  }, ms)
  return () => clearInterval(asking)
}
async function joinAndLeave(locks: Locks, name: string): Promise<void> {
  const over = new AbortController()
  const { signal } = over
  locks.request(name, { mode: "shared", signal }, () => undefined).catch(() => undefined)
  try {
    // The browser answers in order, so by then the request before this one is in line.
    await locks.request(`asked-${crypto.randomUUID()}`, { ifAvailable: true }, () => undefined)
  } finally {
    over.abort()
  }
}

/**
 * Everything that the page or Worker with this lock has now. Nothing if nobody has it. Shared ones don't count: a page that waited for
 * somebody's end gets one with that one's name.
 */
export async function locksBeside(
  locks: Pick<LockManager, "query">,
  name: string,
): Promise<readonly string[]> {
  const { held = [] } = await locks.query()
  const owned = held.filter(({ mode }) => mode !== "shared")
  const holder = owned.find((lock) => lock.name === name)?.clientId
  if (holder === undefined) return []
  return owned.filter(({ clientId }) => clientId === holder).map((lock) => lock.name!)
}
/** Whether one and the same page or Worker has both locks now. */
export const haveSameHolder = async (
  locks: Pick<LockManager, "query">,
  one: string,
  other: string,
): Promise<boolean> => (await locksBeside(locks, one)).includes(other)

/**
 * A lock that a page always has, except for a moment after the browser took it away. A Worker that finds it free has
 * other Web Locks than the page, unless the page lost it just then.
 */
export class KeptLock {
  /** How often it was lost, and how often it came back after that. */
  changes = 0
  /** Resolves while the page has it. */
  held: Promise<void>
  private letGo = (): void => {}
  /** The browser may give the lock only after nobody wants it any more. */
  private isOver = false
  constructor(
    private readonly locks: Locks,
    readonly name: string,
  ) {
    this.held = this.take()
  }
  private take(isAgain = false): Promise<void> {
    return insist(
      () =>
        new Promise<void>((held, failed) => {
          let isHeld = false
          const keep = (): Promise<void> => {
            isHeld = true
            if (this.isOver) return Promise.resolve(held())
            if (isAgain) this.changes++
            held()
            return new Promise((resolve) => (this.letGo = resolve))
          }
          this.locks.request(this.name, {}, keep).catch((error: unknown) => {
            if (!isHeld) return failed(error)
            this.changes++
            this.held = this.take(true)
          })
        }),
    )
  }
  /**
   * Whether the page was without it at any time since `changes` was `before`. The browser's word about a loss may come after
   * a message of a Worker that saw the lock free. Its answers to one page keep their order, so it is asked once more first.
   */
  async wasAway(before: number): Promise<boolean> {
    const isStillTaken = await isTaken(this.locks, this.name)
    return !isStillTaken || this.changes !== before
  }
  release(): void {
    this.isOver = true
    this.letGo()
  }
}
