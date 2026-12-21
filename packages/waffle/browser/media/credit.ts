import { GpuResourceError, ServiceCredit } from "../gpu/protocol.js"
import { MEDIA_LIMITS } from "./protocol.js"

export interface MediaCreditSnapshot {
  readonly totalUsed: number
  readonly totalLimit: number
  readonly scratchUsed: number
  readonly scratchLimit: number
  readonly bulkUsed: number
  readonly bulkLimit: number
  readonly smallControlUsed: number
  readonly smallControlLimit: number
  readonly stagingUsed: number
  readonly stagingLimit: number
}

function reservePair(primary: ServiceCredit, master: ServiceCredit, bytes: number): () => void {
  const releasePrimary = primary.reserve(bytes)
  try {
    const releaseMaster = master.reserve(bytes)
    let live = true
    return () => {
      if (!live) return
      live = false
      releaseMaster()
      releasePrimary()
    }
  } catch (error) {
    releasePrimary()
    throw error
  }
}

/**
 * Per-connection `ServiceCredit` adapter passed to `LogicalReader`.
 * Routes the constructor's initial scratch allocation into the 1 MiB scratch pool,
 * single-record commands `<= 4 KiB` into the untouchable 512 KiB small-control reserve,
 * and larger records/multi-chunk assemblies into the 512 KiB bulk-assembly cap.
 */
class ConnectionReaderCredit extends ServiceCredit {
  #scratchReserved = false

  constructor(private readonly owner: PartitionedMediaCredit) {
    super(MEDIA_LIMITS.serviceBytes)
  }

  override get used(): number {
    return this.owner.totalUsed
  }

  override reserve(bytes: number): () => void {
    if (!this.#scratchReserved) {
      this.#scratchReserved = true
      try {
        return this.owner.reserveScratch(bytes)
      } catch (error) {
        this.#scratchReserved = false
        throw error
      }
    }
    if (bytes <= MEDIA_LIMITS.smallControlMaxBytes) return this.owner.reserveSmallControl(bytes)
    return this.owner.reserveBulkAssembly(bytes)
  }
}

/**
 * Partitioned 32 MiB media service heap credit:
 * - 1 MiB per-connection `LogicalReader` scratch (16 x 64 KiB)
 * - 512 KiB bulk-assembly cap (multi-chunk / > 4 KiB command records)
 * - 512 KiB untouchable small-control reserve (<= 4 KiB recovery/control commands)
 * - 30 MiB staging pool (multi-strip raw frame staging + queued encoded outputs)
 *
 * The four partitions sum to exactly 32 MiB so neither staging nor paused bulk
 * assemblies can starve recovery commands on sibling connections.
 */
export class PartitionedMediaCredit {
  readonly #master: ServiceCredit
  readonly #scratch: ServiceCredit
  readonly #bulk: ServiceCredit
  readonly #smallControl: ServiceCredit
  readonly #staging: ServiceCredit

  constructor(options?: {
    readonly stagingBytes?: number
    readonly bulkBytes?: number
    readonly smallControlBytes?: number
    readonly scratchBytes?: number
  }) {
    const scratchBytes = options?.scratchBytes ?? MEDIA_LIMITS.scratchReserveBytes
    const bulkBytes = options?.bulkBytes ?? MEDIA_LIMITS.bulkAssemblyCapBytes
    const smallControlBytes = options?.smallControlBytes ?? MEDIA_LIMITS.smallControlReserveBytes
    const stagingBytes = options?.stagingBytes ?? MEDIA_LIMITS.maxUsableStagingBytes
    const totalBytes = scratchBytes + bulkBytes + smallControlBytes + stagingBytes
    this.#master = new ServiceCredit(totalBytes)
    this.#scratch = new ServiceCredit(scratchBytes)
    this.#bulk = new ServiceCredit(bulkBytes)
    this.#smallControl = new ServiceCredit(smallControlBytes)
    this.#staging = new ServiceCredit(stagingBytes)
  }

  get totalUsed(): number {
    return this.#master.used
  }

  get maxStagingBytes(): number {
    return this.#staging.limit
  }

  get availableStagingBytes(): number {
    return this.#staging.limit - this.#staging.used
  }

  snapshot(): MediaCreditSnapshot {
    return {
      totalUsed: this.#master.used,
      totalLimit: this.#master.limit,
      scratchUsed: this.#scratch.used,
      scratchLimit: this.#scratch.limit,
      bulkUsed: this.#bulk.used,
      bulkLimit: this.#bulk.limit,
      smallControlUsed: this.#smallControl.used,
      smallControlLimit: this.#smallControl.limit,
      stagingUsed: this.#staging.used,
      stagingLimit: this.#staging.limit,
    }
  }

  createReaderCredit(): ServiceCredit {
    return new ConnectionReaderCredit(this)
  }

  reserveScratch(bytes: number): () => void {
    return reservePair(this.#scratch, this.#master, bytes)
  }

  reserveBulkAssembly(bytes: number): () => void {
    return reservePair(this.#bulk, this.#master, bytes)
  }

  reserveSmallControl(bytes: number): () => void {
    return reservePair(this.#smallControl, this.#master, bytes)
  }

  tryReserveStaging(bytes: number): (() => void) | undefined {
    try {
      return reservePair(this.#staging, this.#master, bytes)
    } catch (error) {
      if (error instanceof GpuResourceError) return undefined
      throw error
    }
  }
}
