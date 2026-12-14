import { CopyWord, NO_COPY, ProducerState, WriterState } from "../../../core/control/park-lane.js"
import { cancelTimeout, scheduleTimeout } from "../../intrinsics.js"
import { wakeParkWord } from "../../signals.js"
import { ProcessErrno, ProcessError } from "../../types.js"
import { OWNER_MAX_REQUEST_ID } from "../lane.js"

const ACQUISITION_MS = 5_000

export function cannotCopy(): ProcessError {
  return new ProcessError(ProcessErrno.AGAIN, "threaded fork could not fence every writer")
}

function armTimeout(expire: () => void): () => void {
  const timer = scheduleTimeout(expire, ACQUISITION_MS)
  return () => cancelTimeout(timer)
}

interface CopyPeer {
  readonly control: Int32Array
  readonly park: Int32Array
  readonly released: ReturnType<typeof Promise.withResolvers<void>>
}

/** Temporary views borrowed from OwnerThreads. No membership or stop policy lives here. */
export class ThreadCopy {
  readonly #peers = new Map<number, CopyPeer>()
  readonly #retiring = new Set<number>()
  readonly #cancel = new AbortController()
  #ready = Promise.withResolvers<void>()
  readonly #released = Promise.withResolvers<void>()
  #producer?: Int32Array

  constructor(
    readonly id: number,
    readonly caller: number,
  ) {
    if (!Number.isInteger(id) || id <= NO_COPY || id > OWNER_MAX_REQUEST_ID) throw cannotCopy()
  }

  request(
    key: number,
    control: Int32Array | undefined,
    park: Int32Array | undefined,
  ): Promise<void> {
    if (!control || !park) throw cannotCopy()
    if (Atomics.compareExchange(control, CopyWord.REQUEST, NO_COPY, this.id) !== NO_COPY)
      throw cannotCopy()
    const released = Promise.withResolvers<void>()
    this.#peers.set(key, { control, park, released })
    // An existing sleep already blocks writes. In particular never notify a guest futex.
    wakeParkWord(park)
    return released.promise
  }

  /** A retiring peer cannot acknowledge a pause. Drop its borrowed views so the
   * page can finish revocation and stop it. Its key still blocks the copy. */
  retirePeer(key: number): void {
    if (this.#producer) return this.cancel()
    const peer = this.#peers.get(key)
    if (peer) {
      this.#peers.delete(key)
      if (!this.#releasePeer(peer)) return this.cancel()
    }
    this.#retiring.add(key)
  }

  stopped(key: number): void {
    // A stop without retirement is an unexpected image loss.
    if (!this.#retiring.delete(key)) return this.cancel()
    this.reconcile()
  }

  get released(): Promise<void> {
    return this.#released.promise
  }

  cancel(reason: unknown = cannotCopy()): void {
    this.#cancel.abort(reason)
    this.#ready.resolve()
  }

  /** Called after publication and by the same doorbell scans as job-stop acknowledgements. */
  reconcile(): void {
    let quiet = this.#retiring.size === 0
    for (const { control } of this.#peers.values()) {
      const writer = Atomics.load(control, CopyWord.WRITER)
      if (writer === WriterState.ATTACHING || Atomics.load(control, CopyWord.REQUEST) !== this.id) {
        this.cancel()
        return
      }
      if (writer !== WriterState.QUIET) quiet = false
    }
    if (quiet) this.#ready.resolve()
  }

  async run<T>(
    main: Int32Array,
    signal: AbortSignal,
    copy: (signal: AbortSignal) => Promise<T>,
    arm = armTimeout,
  ): Promise<T> {
    const abort = () => this.cancel(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    let disarm: (() => void) | undefined
    try {
      disarm = arm(() => this.cancel())
      this.reconcile()
      await this.#ready.promise
      // A quiet peer can retire in the turn that resolved the last acknowledgement.
      // Keep the original deadline until every such peer has physically stopped.
      while (this.#retiring.size && !this.#cancel.signal.aborted) {
        this.#ready = Promise.withResolvers<void>()
        await this.#ready.promise
      }
      this.#cancel.signal.throwIfAborted()
      disarm()
      disarm = undefined
      const prior = Atomics.compareExchange(
        main,
        CopyWord.PRODUCER,
        ProducerState.FREE,
        ProducerState.COPYING,
      )
      if (prior !== ProducerState.FREE) throw cannotCopy()
      this.#producer = main
      // Cancellation must join the page's last read before any writer resumes.
      const value = await copy(this.#cancel.signal)
      this.#cancel.signal.throwIfAborted()
      return value
    } finally {
      signal.removeEventListener("abort", abort)
      disarm?.()
    }
  }

  #releasePeer({ control, park, released }: CopyPeer): boolean {
    // Order a late refusal against release even if its doorbell has not arrived.
    const accepted = Atomics.exchange(control, CopyWord.REQUEST, NO_COPY) === this.id
    wakeParkWord(park)
    released.resolve()
    return accepted
  }

  release(): boolean {
    if (this.#producer) Atomics.store(this.#producer, CopyWord.PRODUCER, ProducerState.FREE)
    let refused = false
    for (const peer of this.#peers.values()) {
      if (!this.#releasePeer(peer)) refused = true
    }
    this.#released.resolve()
    return !refused && !this.#cancel.signal.aborted
  }
}
