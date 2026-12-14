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

/** Temporary views borrowed from OwnerThreads. No membership or stop policy lives here. */
export class ThreadCopy {
  readonly #peers: { control: Int32Array; park: Int32Array }[] = []
  readonly #cancel = new AbortController()
  readonly #ready = Promise.withResolvers<void>()
  readonly #released = Promise.withResolvers<void>()
  #producer?: Int32Array

  constructor(readonly id: number) {
    if (!Number.isInteger(id) || id <= NO_COPY || id > OWNER_MAX_REQUEST_ID) throw cannotCopy()
  }

  request(control: Int32Array | undefined, park: Int32Array | undefined): void {
    if (!control || !park) throw cannotCopy()
    if (Atomics.compareExchange(control, CopyWord.REQUEST, NO_COPY, this.id) !== NO_COPY)
      throw cannotCopy()
    this.#peers.push({ control, park })
    // An existing sleep already blocks writes. In particular never notify a guest futex.
    wakeParkWord(park)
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
    let quiet = true
    for (const { control } of this.#peers) {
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
    try {
      const disarm = arm(() => this.cancel())
      try {
        this.reconcile()
        await this.#ready.promise
      } finally {
        disarm()
      }
      this.#cancel.signal.throwIfAborted()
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
    }
  }

  release(): boolean {
    if (this.#producer) Atomics.store(this.#producer, CopyWord.PRODUCER, ProducerState.FREE)
    let refused = false
    for (const { control, park } of this.#peers) {
      // A reader can refuse between the last scan and this turn. The exchange
      // orders that refusal against release even if its doorbell has yet to arrive.
      if (Atomics.exchange(control, CopyWord.REQUEST, NO_COPY) !== this.id) refused = true
      wakeParkWord(park)
    }
    this.#released.resolve()
    return !refused && !this.#cancel.signal.aborted
  }
}
