import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  Int32ArrayConstructor,
  NumberConstructor,
  numberIsInteger,
  objectFreeze,
  RangeErrorConstructor,
  reflectApply,
  rethrowStackExhaustion,
  sharedArrayBufferByteLength,
  SharedArrayBufferConstructor,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  typedArraySet,
  Uint8ArrayConstructor,
} from "../../proc/intrinsics.js"
import { descriptor } from "../../proc/intrinsics/core.js"
import { GPU_TERMINAL } from "../gpu/protocol.js"
import { terminalErrno } from "../gpu/payload.js"
import {
  MEDIA_ARENA_LAYOUT as layout,
  MEDIA_ERRNO,
  MediaArenaRole,
  MediaArenaSlotState,
  type MediaArenaHandle,
} from "./protocol.js"

const LOCK_FREE = 0
const LOCK_HELD = 1
const LOCK_WAIT_MS = 1
const MAX_GENERATION = 0xffffffff
const I64_BYTES = BigInt64ArrayConstructor.BYTES_PER_ELEMENT
const I32_BYTES = Int32ArrayConstructor.BYTES_PER_ELEMENT

const growableGetter = SharedArrayBufferConstructor
  ? descriptor(SharedArrayBufferConstructor.prototype, "growable")?.get
  : undefined

interface OccupiedRange {
  readonly slotIndex: number
  readonly generation: number
  readonly offset: number
  readonly length: number
  readonly alignedLength: number
}

function slotWordIndex(index: number): number {
  return (index * layout.slotBytes) / I64_BYTES
}

function packState(generation: number, state: number): bigint {
  return (BigIntConstructor(generation >>> 0) << 32n) | BigIntConstructor(state >>> 0)
}

function unpackGeneration(word: bigint): number {
  return NumberConstructor((word >> 32n) & 0xffffffffn)
}

function unpackState(word: bigint): number {
  return NumberConstructor(word & 0xffffffffn)
}

function alignUp(bytes: number, align: number): number {
  const remainder = bytes % align
  return remainder === 0 ? bytes : bytes + (align - remainder)
}

function validateHandleShape(handle: MediaArenaHandle): boolean {
  if (!numberIsInteger(handle.slotId) || handle.slotId < 1 || handle.slotId > layout.slots)
    return false
  if (
    !numberIsInteger(handle.generation) ||
    handle.generation < 1 ||
    handle.generation > MAX_GENERATION
  )
    return false
  if (!numberIsInteger(handle.offset) || handle.offset < layout.dataOffset) return false
  return numberIsInteger(handle.length) && handle.length >= 0
}

/**
 * Fixed-length directional SAB slab (`uploadArena` guest->service or `downloadArena` service->guest).
 * Uses explicit `(buffer, offset, length)` views everywhere and captured `proc/intrinsics.ts` helpers.
 */
export class MediaArena {
  readonly role: MediaArenaRole
  readonly byteLength: number
  readonly dataOffset: number
  readonly dataBytes: number
  readonly #backing: SharedArrayBuffer
  readonly #header: Int32Array
  readonly #words: BigInt64Array
  readonly #directoryView: DataView
  readonly #ownedRanges: (OccupiedRange | undefined)[]
  readonly #ownedGenerations: number[]

  constructor(backing: SharedArrayBuffer, role: MediaArenaRole, initialize = false) {
    if (growableGetter && reflectApply(growableGetter, backing, []))
      throw new RangeErrorConstructor("MediaArena backing must be fixed-length")
    const byteLength = sharedArrayBufferByteLength(backing)
    if (byteLength < layout.dataOffset + layout.rangeAlign || byteLength > 0x7fffffff)
      throw new RangeErrorConstructor("MediaArena backing size is invalid")
    if (role !== MediaArenaRole.UPLOAD && role !== MediaArenaRole.DOWNLOAD)
      throw new RangeErrorConstructor("Invalid MediaArena role")
    this.role = role
    this.byteLength = byteLength
    this.dataOffset = layout.dataOffset
    this.dataBytes = byteLength - layout.dataOffset
    this.#backing = backing
    this.#header = new Int32ArrayConstructor(backing, 0, layout.headerBytes / I32_BYTES)
    this.#words = new BigInt64ArrayConstructor(
      backing,
      layout.directoryOffset,
      slotWordIndex(layout.slots),
    )
    this.#directoryView = new DataViewConstructor(
      backing,
      layout.directoryOffset,
      layout.slots * layout.slotBytes,
    )
    this.#ownedRanges = []
    this.#ownedGenerations = []
    for (let index = 0; index < layout.slots; index++) {
      this.#ownedRanges[index] = undefined
      this.#ownedGenerations[index] = 0
    }
    if (initialize) {
      atomicsStore(this.#header, layout.roleCell, role)
      atomicsStore(this.#header, layout.slotCountCell, layout.slots)
      atomicsStore(this.#header, layout.dataOffsetCell, layout.dataOffset)
      atomicsStore(this.#header, layout.dataBytesCell, this.dataBytes)
    }
  }

  mirrorTerminal(reason: number): void {
    atomicsStore(this.#header, layout.terminalCell, reason)
    atomicsNotify(this.#header, layout.terminalCell)
  }

  terminalReason(): number {
    return atomicsLoad(this.#header, layout.terminalCell) >>> 0
  }

  slotStateWord(slotIndex: number): bigint {
    return atomicsLoad(this.#words, slotWordIndex(slotIndex))
  }

  slotView(offset: number, length: number): Uint8Array {
    if (
      !numberIsInteger(offset) ||
      !numberIsInteger(length) ||
      offset < this.dataOffset ||
      length < 0 ||
      offset > this.byteLength ||
      length > this.byteLength - offset
    )
      throw new RangeErrorConstructor("MediaArena view outside data region")
    return new Uint8ArrayConstructor(this.#backing, offset, length)
  }

  /**
   * Guest-side allocation and write into `uploadArena`.
   * Holds `guestLock` only during O(1) slot/range bookkeeping, never across the bulk payload copy.
   */
  guestAllocateAndWrite(
    source: Uint8Array,
    terminal: () => number | undefined,
  ):
    | { readonly ok: true; readonly handle: MediaArenaHandle }
    | { readonly ok: false; readonly errno: number } {
    if (this.role !== MediaArenaRole.UPLOAD) return { ok: false, errno: MEDIA_ERRNO.invalid }
    const reason = terminal() ?? (this.terminalReason() || undefined)
    if (reason) return { ok: false, errno: terminalErrno(reason) }
    const length = typedArrayLength(source)
    if (length > this.dataBytes) return { ok: false, errno: MEDIA_ERRNO.fbig }

    const allocated = this.#guestReserveUploadSlot(length)
    if (!allocated) return { ok: false, errno: MEDIA_ERRNO.again }

    const wordIdx = slotWordIndex(allocated.slotIndex)
    const writingWord = packState(allocated.generation, MediaArenaSlotState.WRITING)
    const readyWord = packState(allocated.generation, MediaArenaSlotState.READY)
    let published = false
    try {
      const target = this.slotView(allocated.offset, length)
      if (length > 0) typedArraySet(target, source, 0)
      const before = atomicsCompareExchange(this.#words, wordIdx, writingWord, readyWord)
      published = before === writingWord
    } catch (error) {
      rethrowStackExhaustion(error)
      atomicsCompareExchange(
        this.#words,
        wordIdx,
        writingWord,
        packState(allocated.generation, MediaArenaSlotState.FREE),
      )
      return { ok: false, errno: MEDIA_ERRNO.invalid }
    }
    if (!published) {
      atomicsCompareExchange(
        this.#words,
        wordIdx,
        writingWord,
        packState(allocated.generation, MediaArenaSlotState.FREE),
      )
      return { ok: false, errno: MEDIA_ERRNO.pipe }
    }
    return {
      ok: true,
      handle: objectFreeze({
        slotId: allocated.slotIndex + 1,
        generation: allocated.generation,
        offset: allocated.offset,
        length,
      }),
    }
  }

  /**
   * Service-side synchronous claim of an `uploadArena` slot (`READY -> READING`).
   * Returns a view over the SAB range; caller MUST call `serviceConsumeUpload` before it answers.
   */
  serviceClaimUpload(handle: MediaArenaHandle): Uint8Array | undefined {
    if (this.role !== MediaArenaRole.UPLOAD) return undefined
    if (!validateHandleShape(handle)) return undefined
    const index = handle.slotId - 1
    const wordIdx = slotWordIndex(index)
    const readyWord = packState(handle.generation, MediaArenaSlotState.READY)
    const readingWord = packState(handle.generation, MediaArenaSlotState.READING)
    const descBase = index * layout.slotBytes
    const storedOffset = dataViewGetUint32(
      this.#directoryView,
      descBase + layout.offsetOffset,
      true,
    )
    const storedLength = dataViewGetUint32(
      this.#directoryView,
      descBase + layout.lengthOffset,
      true,
    )
    if (storedOffset !== handle.offset || storedLength !== handle.length) return undefined
    if (storedOffset < this.dataOffset || storedLength > this.byteLength - storedOffset)
      return undefined
    if (atomicsCompareExchange(this.#words, wordIdx, readyWord, readingWord) !== readyWord)
      return undefined
    return this.slotView(storedOffset, storedLength)
  }

  /** Service-side completion of an `uploadArena` slot (`READING|READY -> CONSUMED`). */
  serviceConsumeUpload(slotId: number, generation: number): boolean {
    if (this.role !== MediaArenaRole.UPLOAD) return false
    if (!numberIsInteger(slotId) || slotId < 1 || slotId > layout.slots) return false
    if (!numberIsInteger(generation) || generation < 1 || generation > MAX_GENERATION) return false
    const wordIdx = slotWordIndex(slotId - 1)
    const consumed = packState(generation, MediaArenaSlotState.CONSUMED)
    const reading = packState(generation, MediaArenaSlotState.READING)
    if (atomicsCompareExchange(this.#words, wordIdx, reading, consumed) === reading) return true
    const ready = packState(generation, MediaArenaSlotState.READY)
    return atomicsCompareExchange(this.#words, wordIdx, ready, consumed) === ready
  }

  /**
   * Service-side allocation in `downloadArena` (`FREE -> WRITING`).
   * Uses service-private occupied range tracking; never trusts guest edits to directory metadata.
   */
  serviceBeginDownloadWrite(
    length: number,
    ownerTag = 0,
  ): { readonly handle: MediaArenaHandle; readonly view: Uint8Array } | undefined {
    if (this.role !== MediaArenaRole.DOWNLOAD) return undefined
    if (!numberIsInteger(length) || length < 0 || length > this.dataBytes) return undefined
    this.serviceReclaimReleasedDownloads()

    const place = this.#findDownloadPlace(length)
    if (!place) return undefined
    const { slotIndex, offset, alignedLength } = place

    const generation = (this.#ownedGenerations[slotIndex] ?? 0) + 1
    this.#ownedGenerations[slotIndex] = generation
    const range: OccupiedRange = { slotIndex, generation, offset, length, alignedLength }
    this.#ownedRanges[slotIndex] = range

    const descBase = slotIndex * layout.slotBytes
    dataViewSetUint32(this.#directoryView, descBase + layout.offsetOffset, offset, true)
    dataViewSetUint32(this.#directoryView, descBase + layout.lengthOffset, length, true)
    dataViewSetUint32(this.#directoryView, descBase + layout.ownerTagOffset, ownerTag >>> 0, true)
    atomicsStore(
      this.#words,
      slotWordIndex(slotIndex),
      packState(generation, MediaArenaSlotState.WRITING),
    )
    return {
      handle: objectFreeze({ slotId: slotIndex + 1, generation, offset, length }),
      view: this.slotView(offset, length),
    }
  }

  /** Whether `serviceBeginDownloadWrite` would find a place for `length` bytes now. */
  serviceHasDownloadRoom(length: number): boolean {
    this.serviceReclaimReleasedDownloads()
    return this.#findDownloadPlace(length) !== undefined
  }

  #findDownloadPlace(
    length: number,
  ):
    | { readonly slotIndex: number; readonly offset: number; readonly alignedLength: number }
    | undefined {
    const slotIndex = this.#findFreeDownloadSlot()
    if (slotIndex < 0) return undefined
    const alignedLength = length === 0 ? layout.rangeAlign : alignUp(length, layout.rangeAlign)
    const offset = this.#findFreeRange(this.#ownedRanges, alignedLength)
    return offset < 0 ? undefined : { slotIndex, offset, alignedLength }
  }

  /** Service-side publication of a finished `downloadArena` write (`WRITING -> READY`). */
  serviceFinishDownloadWrite(slotId: number, generation: number): boolean {
    if (this.role !== MediaArenaRole.DOWNLOAD) return false
    const index = slotId - 1
    const owned = this.#ownedRanges[index]
    if (!owned || owned.generation !== generation) return false
    const wordIdx = slotWordIndex(index)
    const writing = packState(generation, MediaArenaSlotState.WRITING)
    const ready = packState(generation, MediaArenaSlotState.READY)
    return atomicsCompareExchange(this.#words, wordIdx, writing, ready) === writing
  }

  /**
   * Service-side abort of a `downloadArena` write (`WRITING -> FREE`).
   * MUST only be called after any async `VideoFrame.copyTo` promise has settled!
   */
  serviceAbortDownloadWrite(slotId: number, generation: number): boolean {
    return this.#transitionDownloadToFree(slotId, generation, MediaArenaSlotState.WRITING)
  }

  /**
   * `RESET` invalidation of an unclaimed `READY` range in `downloadArena` via CAS (`READY -> FREE`).
   * Never recycles `READING` or `WRITING` ranges.
   */
  serviceInvalidateReadyDownload(slotId: number, generation: number): boolean {
    return this.#transitionDownloadToFree(slotId, generation, MediaArenaSlotState.READY)
  }

  #transitionDownloadToFree(slotId: number, generation: number, expectedState: number): boolean {
    if (this.role !== MediaArenaRole.DOWNLOAD) return false
    const index = slotId - 1
    const owned = this.#ownedRanges[index]
    if (!owned || owned.generation !== generation) return false
    const wordIdx = slotWordIndex(index)
    const expected = packState(generation, expectedState)
    const free = packState(generation, MediaArenaSlotState.FREE)
    if (atomicsCompareExchange(this.#words, wordIdx, expected, free) !== expected) return false
    this.#ownedRanges[index] = undefined
    return true
  }

  /** Reclaims every `downloadArena` slot whose guest reader has transitioned it to `FREE`. */
  serviceReclaimReleasedDownloads(): MediaArenaHandle[] {
    const reclaimed: MediaArenaHandle[] = []
    if (this.role !== MediaArenaRole.DOWNLOAD) return reclaimed
    for (let index = 0; index < layout.slots; index++) {
      const owned = this.#ownedRanges[index]
      if (!owned) continue
      const word = atomicsLoad(this.#words, slotWordIndex(index))
      if (word !== packState(owned.generation, MediaArenaSlotState.FREE)) continue
      this.#ownedRanges[index] = undefined
      reclaimed[reclaimed.length] = {
        slotId: index + 1,
        generation: owned.generation,
        offset: owned.offset,
        length: owned.length,
      }
    }
    return reclaimed
  }

  /** Returns whether a previously allocated `downloadArena` range has reached `FREE`. */
  serviceIsDownloadReleased(slotId: number, generation: number): boolean {
    if (this.role !== MediaArenaRole.DOWNLOAD) return true
    const index = slotId - 1
    const owned = this.#ownedRanges[index]
    if (!owned || owned.generation !== generation) return true
    const word = atomicsLoad(this.#words, slotWordIndex(index))
    if (word !== packState(generation, MediaArenaSlotState.FREE)) return false
    this.#ownedRanges[index] = undefined
    return true
  }

  /**
   * Guest-side read from `downloadArena` (`READY -> READING -> FREE`).
   * Atomically claims `(gen, READY) -> (gen, READING)` and always stores `(gen, FREE)` in `finally`.
   */
  guestReadDownload(
    handle: MediaArenaHandle,
    destination: Uint8Array,
    terminal: () => number | undefined,
    terminate: (reason: number) => number,
    onClaimed?: () => void,
  ): number {
    if (this.role !== MediaArenaRole.DOWNLOAD) return MEDIA_ERRNO.invalid
    const reason = terminal() ?? (this.terminalReason() || undefined)
    if (reason) return terminalErrno(reason)
    if (!validateHandleShape(handle)) return MEDIA_ERRNO.badf
    const index = handle.slotId - 1
    const wordIdx = slotWordIndex(index)
    const readyWord = packState(handle.generation, MediaArenaSlotState.READY)
    const readingWord = packState(handle.generation, MediaArenaSlotState.READING)
    const freeWord = packState(handle.generation, MediaArenaSlotState.FREE)
    if (atomicsLoad(this.#words, wordIdx) !== readyWord) return MEDIA_ERRNO.badf

    const descBase = index * layout.slotBytes
    const offset = dataViewGetUint32(this.#directoryView, descBase + layout.offsetOffset, true)
    const length = dataViewGetUint32(this.#directoryView, descBase + layout.lengthOffset, true)
    if (
      offset !== handle.offset ||
      length !== handle.length ||
      offset < this.dataOffset ||
      length > this.byteLength - offset
    )
      return MEDIA_ERRNO.badf
    if (typedArrayLength(destination) < length) return MEDIA_ERRNO.nobufs

    if (atomicsCompareExchange(this.#words, wordIdx, readyWord, readingWord) !== readyWord)
      return MEDIA_ERRNO.badf
    try {
      if (onClaimed) onClaimed()
      const selected = terminal() ?? (this.terminalReason() || undefined)
      if (selected) return terminalErrno(selected)
      if (length > 0) {
        const target = new Uint8ArrayConstructor(
          typedArrayBuffer(destination),
          typedArrayByteOffset(destination),
          length,
        )
        typedArraySet(target, this.slotView(offset, length), 0)
      }
      return 0
    } catch (error) {
      rethrowStackExhaustion(error)
      return terminalErrno(terminate(GPU_TERMINAL.service))
    } finally {
      atomicsStore(this.#words, wordIdx, freeWord)
    }
  }

  #acquireGuestLock(): void {
    for (;;) {
      const prior = atomicsCompareExchange(this.#header, layout.guestLockCell, LOCK_FREE, LOCK_HELD)
      if (prior === LOCK_FREE) return
      atomicsWait(this.#header, layout.guestLockCell, LOCK_HELD, LOCK_WAIT_MS)
    }
  }

  #releaseGuestLock(): void {
    atomicsStore(this.#header, layout.guestLockCell, LOCK_FREE)
    atomicsNotify(this.#header, layout.guestLockCell, 1)
  }

  #scanUploadSlots(): {
    readonly occupied: (OccupiedRange | undefined)[]
    readonly freeIndex: number
    readonly freePrevGen: number
  } {
    const occupied: (OccupiedRange | undefined)[] = []
    let freeIndex = -1
    let freePrevGen = 0
    for (let index = 0; index < layout.slots; index++) {
      const wordIdx = slotWordIndex(index)
      let word = atomicsLoad(this.#words, wordIdx)
      let state = unpackState(word)
      const gen = unpackGeneration(word)
      if (state === MediaArenaSlotState.CONSUMED) {
        const nextFree = packState(gen, MediaArenaSlotState.FREE)
        atomicsCompareExchange(this.#words, wordIdx, word, nextFree)
        word = nextFree
        state = MediaArenaSlotState.FREE
      }
      if (state === MediaArenaSlotState.FREE) {
        if (freeIndex < 0 && gen < MAX_GENERATION) {
          freeIndex = index
          freePrevGen = gen
        }
        continue
      }
      const descBase = index * layout.slotBytes
      const off = dataViewGetUint32(this.#directoryView, descBase + layout.offsetOffset, true)
      const len = dataViewGetUint32(this.#directoryView, descBase + layout.lengthOffset, true)
      occupied[occupied.length] = {
        slotIndex: index,
        generation: gen,
        offset: off,
        length: len,
        alignedLength: len === 0 ? layout.rangeAlign : alignUp(len, layout.rangeAlign),
      }
    }
    return { occupied, freeIndex, freePrevGen }
  }

  #guestReserveUploadSlot(length: number): OccupiedRange | undefined {
    const alignedLength = length === 0 ? layout.rangeAlign : alignUp(length, layout.rangeAlign)
    this.#acquireGuestLock()
    try {
      const { occupied, freeIndex, freePrevGen } = this.#scanUploadSlots()
      if (freeIndex < 0) return undefined
      const offset = this.#findFreeRange(occupied, alignedLength)
      if (offset < 0) return undefined
      const generation = freePrevGen + 1
      const descBase = freeIndex * layout.slotBytes
      dataViewSetUint32(this.#directoryView, descBase + layout.offsetOffset, offset, true)
      dataViewSetUint32(this.#directoryView, descBase + layout.lengthOffset, length, true)
      dataViewSetUint32(this.#directoryView, descBase + layout.ownerTagOffset, 0, true)
      atomicsStore(
        this.#words,
        slotWordIndex(freeIndex),
        packState(generation, MediaArenaSlotState.WRITING),
      )
      return { slotIndex: freeIndex, generation, offset, length, alignedLength }
    } finally {
      this.#releaseGuestLock()
    }
  }

  #findFreeDownloadSlot(): number {
    for (let index = 0; index < layout.slots; index++) {
      if (this.#ownedRanges[index] !== undefined) continue
      if ((this.#ownedGenerations[index] ?? 0) >= MAX_GENERATION) continue
      return index
    }
    return -1
  }

  #findFreeRange(occupied: readonly (OccupiedRange | undefined)[], alignedLength: number): number {
    const active: OccupiedRange[] = []
    for (let index = 0; index < occupied.length; index++) {
      const entry = occupied[index]
      if (entry !== undefined) active[active.length] = entry
    }
    // Simple insertion sort avoids mutable Array.prototype.sort in guest-reachable code.
    for (let i = 1; i < active.length; i++) {
      const current = active[i]!
      let j = i - 1
      while (j >= 0 && active[j]!.offset > current.offset) {
        active[j + 1] = active[j]!
        j--
      }
      active[j + 1] = current
    }
    let cursor = this.dataOffset
    for (let index = 0; index < active.length; index++) {
      const range = active[index]!
      if (range.offset >= cursor && range.offset - cursor >= alignedLength) return cursor
      const end = range.offset + range.alignedLength
      if (end > cursor) cursor = end
    }
    return alignedLength <= this.byteLength - cursor ? cursor : -1
  }
}
