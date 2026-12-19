// Makes Chromium collect finished programs' memory before the limit on uncollected memory is
// reached. Chromium sees only the few pages a shared memory starts with, not what its program
// touched, so a page can reach that limit without giving Chromium a reason to collect.

/**
 * V8's largest ArrayBuffer: `kMaxSafeBufferSizeForSandbox`, 32 GiB - 1, in V8's
 * `include/v8-internal.h`. V8 hands a request of this size to the browser's allocator. Chromium's
 * refuses everything above `MaxGigaAllocationSize()`, 16 GiB less 2 MiB, in
 * `partition_alloc_constants.h`, and reserves nothing. V8 then collects garbage and asks again
 * (`Heap::AllocateExternalBackingStore`) before it throws. A larger request throws without a
 * collection, and a smaller one is closer to what a later Chromium may grant.
 */
const REFUSED_BUFFER_BYTES = 32 * 1024 ** 3 - 1

/** The part of the limit that must be uncollected, and newly uncounted, before a request. */
const PROMPT_SHARE = 1 / 2

/** Asks the engine to collect. Returns false if it granted the request, so it must not repeat. */
export type CollectionRequest = () => boolean

function requestRefusedBuffer(): boolean {
  try {
    void new ArrayBuffer(REFUSED_BUFFER_BYTES)
    return false
  } catch {
    return true
  }
}

/**
 * The request this engine always refuses, if it has one. Only Chromium has `userAgentData`. Node
 * runs V8 with an allocator that may grant the request, and Firefox and WebKit collect finished
 * memory without it.
 */
export function engineCollectionRequest(): CollectionRequest | undefined {
  if (typeof navigator === "undefined" || !("userAgentData" in navigator)) return undefined
  return requestRefusedBuffer
}

/** Decides when to ask for a collection. The request blocks the page, so it must stay rare. */
export class CollectionPrompt {
  private uncounted = 0
  /** Whether memory was collected since the last request. A request that frees nothing is the last. */
  private collectedSince = true

  constructor(
    private request: CollectionRequest | undefined = engineCollectionRequest(),
    private readonly later: (run: () => void) => void = (run) => void setTimeout(run, 0),
  ) {}

  /**
   * More memory stopped counting. Past half the limit, ask for a collection after the current
   * start, so that its receipts arrive before the limit does.
   */
  uncount(newBytes: number, uncollectedBytes: number, limitBytes: number): void {
    this.uncounted += newBytes
    const share = limitBytes * PROMPT_SHARE
    if (!this.request || !this.collectedSince) return
    if (uncollectedBytes < share || this.uncounted < share) return
    this.uncounted = 0
    this.collectedSince = false
    this.later(() => this.ask())
  }

  /** The engine collected memory that had stopped counting. */
  collected(): void {
    this.collectedSince = true
  }

  private ask(): void {
    if (this.request && !this.request()) this.request = undefined
  }
}
