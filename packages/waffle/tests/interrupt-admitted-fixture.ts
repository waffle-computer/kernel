import {
  ADMITTED_CACHE_PREFIX,
  ADMITTED_DIGEST_HEADER,
  admittedKey,
  interruptTransformId,
  CacheStorageAdmittedStore,
  ADMITTED_STORE_LIMITS,
  type AdmittedSource,
} from "../interrupt/admitted-store.js"
import type { PreparedReceipt } from "../interrupt/prepared.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { MemoryCacheStorage } from "./interrupt-cache-storage-fixture.js"
import { assembleWasmModule, I32, i32Const, uleb, wasmName } from "./fixtures/n1-wasm-programs.js"

export const emptyWasm = () => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
export const tickWasm = () =>
  new Uint8Array(
    Array.from(emptyWasm()).concat([
      1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, 116, 105, 99, 107, 0, 0, 10, 4, 1, 2, 0, 0x0b,
    ]),
  )

const I32_STORE = [0x36, 2, 0]
const CALL = 0x10
const DROP = 0x1a
const END = 0x0b
const IOVEC = 0
const TEXT = 16

export function ordinarySource(hash: string): AdmittedSource {
  return { hash, profile: InterruptProfile.Ordinary }
}

const admittedOrigin = "https://example.test"

/** Lets a test store hold programs of any size. No test waits this long. */
export const TEST_STORE_WAIT_MS = 30_000

/** Run real persistence and repair on the in-memory Cache Storage double, for programs of any size. */
export class MemoryAdmittedStore extends CacheStorageAdmittedStore {
  opens = 0
  hits = 0
  puts = 0
  /** Settles once every write so far has. */
  stored: Promise<void> = Promise.resolve()

  readonly backing: MemoryCacheStorage

  constructor(
    private readonly bounds: ConstructorParameters<
      typeof CacheStorageAdmittedStore
    >[2] = ADMITTED_STORE_LIMITS,
    waitMs = TEST_STORE_WAIT_MS,
  ) {
    const backing = new MemoryCacheStorage()
    super(backing, admittedOrigin, bounds, () => waitMs)
    this.backing = backing
  }

  override async open(source: AdmittedSource) {
    this.opens++
    const entry = await super.open(source)
    if (entry) this.hits++
    return entry
  }

  override put(source: AdmittedSource, bytes: Uint8Array<ArrayBuffer>, receipt?: PreparedReceipt) {
    this.puts++
    const written = super.put(source, bytes, receipt)
    this.stored = Promise.all([this.stored, written]).then(() => {})
    return written
  }

  bucket() {
    return this.backing.open(ADMITTED_CACHE_PREFIX + interruptTransformId(this.bounds))
  }

  async seed(hash: string, bytes: Uint8Array<ArrayBuffer>, digest: string) {
    const cache = await this.bucket()
    await cache.put(
      admittedKey(admittedOrigin, ordinarySource(hash)),
      new Response(bytes, {
        headers: {
          "content-type": "application/wasm",
          "content-length": String(bytes.length),
          [ADMITTED_DIGEST_HEADER]: digest,
        },
      }),
    )
  }
}
