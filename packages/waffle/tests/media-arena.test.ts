import { describe, expect, test } from "bun:test"
import { MediaArena } from "../browser/media/arena.js"
import {
  MEDIA_ARENA_LAYOUT,
  MEDIA_ERRNO,
  MediaArenaRole,
  MediaArenaSlotState,
} from "../browser/media/protocol.js"
import { GPU_TERMINAL } from "../browser/gpu/protocol.js"

function makeArena(dataBytes: number, role: MediaArenaRole): MediaArena {
  const sab = new SharedArrayBuffer(MEDIA_ARENA_LAYOUT.dataOffset + dataBytes)
  return new MediaArena(sab, role, true)
}

describe("MediaArena", () => {
  test("rejects growable SharedArrayBuffer and undersized backing", () => {
    const growable = new SharedArrayBuffer(MEDIA_ARENA_LAYOUT.dataOffset + 4096, {
      maxByteLength: MEDIA_ARENA_LAYOUT.dataOffset + 8192,
    })
    expect(() => new MediaArena(growable, MediaArenaRole.UPLOAD, true)).toThrow(RangeError)
    const tiny = new SharedArrayBuffer(MEDIA_ARENA_LAYOUT.dataOffset)
    expect(() => new MediaArena(tiny, MediaArenaRole.DOWNLOAD, true)).toThrow(RangeError)
  })

  test("uploadArena enforces guest-allocate -> service-claim -> service-consume -> reclaim", () => {
    const arena = makeArena(4096, MediaArenaRole.UPLOAD)
    const payloadA = new Uint8Array(2048).fill(0xab)
    const payloadB = new Uint8Array(2048).fill(0xcd)

    const w1 = arena.guestAllocateAndWrite(payloadA, () => undefined)
    expect(w1.ok).toBe(true)
    if (!w1.ok) return
    expect(w1.handle.slotId).toBe(1)
    expect(w1.handle.generation).toBe(1)

    const w2 = arena.guestAllocateAndWrite(payloadB, () => undefined)
    expect(w2.ok).toBe(true)
    if (!w2.ok) return

    // Arena is now full (4096/4096); third write gets -EAGAIN.
    const w3 = arena.guestAllocateAndWrite(new Uint8Array(64), () => undefined)
    expect(w3).toEqual({ ok: false, errno: MEDIA_ERRNO.again })

    // Oversized write gets -EFBIG.
    const oversized = arena.guestAllocateAndWrite(new Uint8Array(4097), () => undefined)
    expect(oversized).toEqual({ ok: false, errno: MEDIA_ERRNO.fbig })

    // Service claims and verifies bytes.
    const view1 = arena.serviceClaimUpload(w1.handle)
    expect(view1).toBeDefined()
    expect(view1![0]).toBe(0xab)
    expect(view1![2047]).toBe(0xab)
    // Double claim fails while READING.
    expect(arena.serviceClaimUpload(w1.handle)).toBeUndefined()

    // Service consumes slot 1; guest can now reclaim and advance generation.
    expect(arena.serviceConsumeUpload(w1.handle.slotId, w1.handle.generation)).toBe(true)
    const w4 = arena.guestAllocateAndWrite(new Uint8Array(512).fill(0xef), () => undefined)
    expect(w4.ok).toBe(true)
    if (!w4.ok) return
    expect(w4.handle.slotId).toBe(1)
    expect(w4.handle.generation).toBe(2)

    // Stale generation handle cannot be claimed.
    expect(arena.serviceClaimUpload(w1.handle)).toBeUndefined()
  })

  test("downloadArena RESET invalidates only unclaimed READY ranges and never recycles READING or WRITING", () => {
    const arena = makeArena(4096, MediaArenaRole.DOWNLOAD)

    // 1. Unclaimed READY range is invalidated cleanly via CAS.
    const readyAlloc = arena.serviceBeginDownloadWrite(1024, 1)!
    readyAlloc.view.fill(0x11)
    expect(
      arena.serviceFinishDownloadWrite(readyAlloc.handle.slotId, readyAlloc.handle.generation),
    ).toBe(true)
    expect(
      arena.serviceInvalidateReadyDownload(readyAlloc.handle.slotId, readyAlloc.handle.generation),
    ).toBe(true)
    const readStale = arena.guestReadDownload(
      readyAlloc.handle,
      new Uint8Array(1024),
      () => undefined,
      () => GPU_TERMINAL.service,
    )
    expect(readStale).toBe(MEDIA_ERRNO.badf)

    // 2. Active WRITING range is NEVER recycled by RESET until serviceAbortDownloadWrite runs.
    const writingAlloc = arena.serviceBeginDownloadWrite(1024, 1)!
    expect(
      arena.serviceInvalidateReadyDownload(
        writingAlloc.handle.slotId,
        writingAlloc.handle.generation,
      ),
    ).toBe(false)
    expect(
      arena.serviceIsDownloadReleased(writingAlloc.handle.slotId, writingAlloc.handle.generation),
    ).toBe(false)

    // 3. Active READING range is NEVER recycled by RESET; concurrent allocation gets non-overlapping bytes.
    const readingAlloc = arena.serviceBeginDownloadWrite(1024, 1)!
    readingAlloc.view.fill(0x55)
    expect(
      arena.serviceFinishDownloadWrite(readingAlloc.handle.slotId, readingAlloc.handle.generation),
    ).toBe(true)

    const dst = new Uint8Array(1024)
    let invalidateDuringRead = true
    let replacementOffset = -1
    const readStatus = arena.guestReadDownload(
      readingAlloc.handle,
      dst,
      () => undefined,
      () => GPU_TERMINAL.service,
      () => {
        // Paused right after CAS READY -> READING!
        const stateWord = arena.slotStateWord(readingAlloc.handle.slotId - 1)
        expect(Number(stateWord & 0xffffffffn)).toBe(MediaArenaSlotState.READING)
        invalidateDuringRead = arena.serviceInvalidateReadyDownload(
          readingAlloc.handle.slotId,
          readingAlloc.handle.generation,
        )
        // Allocate replacement while old range is pinned in READING: must not overlap.
        const replacement = arena.serviceBeginDownloadWrite(1024, 2)!
        replacement.view.fill(0x99)
        replacementOffset = replacement.handle.offset
      },
    )
    expect(readStatus).toBe(0)
    expect(invalidateDuringRead).toBe(false)
    expect(replacementOffset).not.toBe(readingAlloc.handle.offset)
    // Zero mixed bytes: every read byte is untouched 0x55.
    expect(dst.every((b) => b === 0x55)).toBe(true)
    // After guestReadDownload finishes, range is FREE and reclaimable.
    expect(
      arena.serviceIsDownloadReleased(readingAlloc.handle.slotId, readingAlloc.handle.generation),
    ).toBe(true)

    // Finally settle WRITING range after copyTo completes.
    expect(
      arena.serviceAbortDownloadWrite(writingAlloc.handle.slotId, writingAlloc.handle.generation),
    ).toBe(true)
    expect(
      arena.serviceIsDownloadReleased(writingAlloc.handle.slotId, writingAlloc.handle.generation),
    ).toBe(true)
  })

  test("downloadArena rejects short buffer with -ENOBUFS without consuming READY slot", () => {
    const arena = makeArena(4096, MediaArenaRole.DOWNLOAD)
    const alloc = arena.serviceBeginDownloadWrite(256, 1)!
    alloc.view.fill(0x42)
    arena.serviceFinishDownloadWrite(alloc.handle.slotId, alloc.handle.generation)

    const shortRes = arena.guestReadDownload(
      alloc.handle,
      new Uint8Array(128),
      () => undefined,
      () => GPU_TERMINAL.service,
    )
    expect(shortRes).toBe(MEDIA_ERRNO.nobufs)

    const okDst = new Uint8Array(256)
    const okRes = arena.guestReadDownload(
      alloc.handle,
      okDst,
      () => undefined,
      () => GPU_TERMINAL.service,
    )
    expect(okRes).toBe(0)
    expect(okDst[0]).toBe(0x42)
    expect(okDst[255]).toBe(0x42)
  })

  test("mirrorTerminal blocks subsequent reads and writes", () => {
    const upload = makeArena(4096, MediaArenaRole.UPLOAD)
    upload.mirrorTerminal(GPU_TERMINAL.revoked)
    expect(upload.terminalReason()).toBe(GPU_TERMINAL.revoked)
    expect(upload.guestAllocateAndWrite(new Uint8Array(16), () => undefined)).toEqual({
      ok: false,
      errno: MEDIA_ERRNO.pipe,
    })
  })
})
