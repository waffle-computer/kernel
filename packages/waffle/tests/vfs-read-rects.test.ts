import { afterEach, describe, expect, test } from "bun:test"
import { createRuntime, VfsReadRectsClient } from "../index.js"
import { MemfdFlag, MMAP_SHARED_PAGE_BYTES } from "../core/wasi/memfd-seals.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import {
  executeReadRects,
  MAX_READ_RECTS_OUTPUT_BYTES,
  ReadFileHandleTable,
  validateReadRectsRequest,
} from "../vfs/shared/read-rects.js"
import { VfsReadRectsPortHost } from "../vfs/worker/read-rects-port.js"
import {
  guestMemfdCreate,
  guestMmapSharedAttach,
  guestMmapSharedDetach,
} from "../vfs/transport/guest-client-shared.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { createSingleProducerVfsHarness, expectVfsErrno } from "./fixtures/shared-mmap-harness.js"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn().catch(() => {})
  }
})

/** Fill a 2D RGBA image (width x height, given stride, at baseOffset) with deterministic pixels. */
function fillTestImage(
  target: Uint8Array,
  baseOffset: number,
  width: number,
  height: number,
  stride: number,
): void {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = baseOffset + y * stride + x * 4
      target[p] = (x * 7 + y) & 0xff
      target[p + 1] = (y * 13 + x) & 0xff
      target[p + 2] = ((x ^ y) * 5) & 0xff
      target[p + 3] = 0xff
    }
  }
}

function expectedPackedRects(
  source: Uint8Array,
  baseOffset: number,
  stride: number,
  bpp: number,
  rects: readonly {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }[],
): Uint8Array<ArrayBuffer> {
  const total = rects.reduce((acc, r) => acc + r.width * r.height * bpp, 0)
  const out = new Uint8Array(new ArrayBuffer(total))
  let dst = 0
  for (const r of rects) {
    const rowBytes = r.width * bpp
    for (let row = 0; row < r.height; row++) {
      const src = baseOffset + (r.y + row) * stride + r.x * bpp
      out.set(source.subarray(src, src + rowBytes), dst)
      dst += rowBytes
    }
  }
  return out
}

describe("Generic file-scoped VFS readRects and private VFS port", () => {
  test("reads packed dirty rects from active MAP_SHARED memfd, survives sender close/exit, and rechecks growth/shrink", async () => {
    const { engine, dispatcher, guest, contextKey, guestBytes, close } =
      await createSingleProducerVfsHarness()
    const handles = new ReadFileHandleTable()
    cleanups.push(async () => {
      await handles.closeAll()
      await close()
    })

    // Create a memfd, size it to 8x6 RGBA with padded stride = 40 (width*4 = 32), offset = 64.
    const fd = await guestMemfdCreate(guest, "surface", MemfdFlag.ALLOW_SEALING)
    const baseOffset = 64
    const width = 8
    const height = 6
    const stride = 40
    const bpp = 4
    const needed = baseOffset + (height - 1) * stride + width * bpp
    await guest.ftruncate(fd, BigInt(needed))
    const mapId = await guestMmapSharedAttach(guest, fd, 0, MMAP_SHARED_PAGE_BYTES, 0n)

    // Retain an independent read-only handle from the process FD.
    const handle = await handles.retainProcessFd(dispatcher.processTable, contextKey, fd)

    // Paint directly into guest linear memory (active MAP_SHARED).
    fillTestImage(guestBytes, baseOffset, width, height, stride)

    const rects = [
      { x: 1, y: 1, width: 3, height: 2 },
      { x: 5, y: 3, width: 3, height: 3 },
    ]
    const result = await executeReadRects(engine, dispatcher.sharedMappings, handles, {
      handle,
      offset: baseOffset,
      width,
      height,
      stride,
      bytesPerPixel: bpp,
      rects,
    })
    expect(new Uint8Array(result)).toEqual(
      expectedPackedRects(guestBytes, baseOffset, stride, bpp, rects),
    )

    // Empty rect list returns 0-byte ArrayBuffer.
    const empty = await executeReadRects(engine, dispatcher.sharedMappings, handles, {
      handle,
      offset: baseOffset,
      width,
      height,
      stride,
      bytesPerPixel: bpp,
      rects: [],
    })
    expect(empty.byteLength).toBe(0)

    // Recheck on growth: larger height fails before ftruncate, succeeds after ftruncate!
    await expectVfsErrno(
      executeReadRects(engine, dispatcher.sharedMappings, handles, {
        handle,
        offset: baseOffset,
        width,
        height: 10,
        stride,
        bytesPerPixel: bpp,
        rects: [{ x: 0, y: 9, width: 4, height: 1 }],
      }),
      Errno.EINVAL,
    )
    const grownSize = baseOffset + 9 * stride + width * bpp
    await guest.ftruncate(fd, BigInt(grownSize))
    fillTestImage(guestBytes, baseOffset, width, 10, stride)
    const grownBuf = await executeReadRects(engine, dispatcher.sharedMappings, handles, {
      handle,
      offset: baseOffset,
      width,
      height: 10,
      stride,
      bytesPerPixel: bpp,
      rects: [{ x: 0, y: 9, width: 4, height: 1 }],
    })
    expect(new Uint8Array(grownBuf)).toEqual(
      expectedPackedRects(guestBytes, baseOffset, stride, bpp, [
        { x: 0, y: 9, width: 4, height: 1 },
      ]),
    )

    // Survives sender closing its FD AND producer retirement (copy-out to tmpfs).
    const snapshot = new Uint8Array(guestBytes.subarray(0, grownSize))
    await guest.closeFd(fd)
    await dispatcher.detachProducerMemory(contextKey)
    guestBytes.fill(0)
    const afterDeath = await executeReadRects(engine, dispatcher.sharedMappings, handles, {
      handle,
      offset: baseOffset,
      width,
      height,
      stride,
      bytesPerPixel: bpp,
      rects,
    })
    expect(new Uint8Array(afterDeath)).toEqual(
      expectedPackedRects(snapshot, baseOffset, stride, bpp, rects),
    )

    // Detaching an already-retired mappingId returns EINVAL; closing handle makes further reads EBADF.
    await expectVfsErrno(guestMmapSharedDetach(guest, mapId), Errno.EINVAL)
    await handles.close(handle)
    await expectVfsErrno(
      executeReadRects(engine, dispatcher.sharedMappings, handles, {
        handle,
        offset: baseOffset,
        width,
        height,
        stride,
        bytesPerPixel: bpp,
        rects,
      }),
      Errno.EBADF,
    )
  })

  test("rejects hostile spans, integer overflows, out-of-bounds rects, and oversized output cleanly", () => {
    const base = {
      handle: 1,
      offset: 0,
      width: 16,
      height: 16,
      stride: 64,
      bytesPerPixel: 4,
      rects: [{ x: 0, y: 0, width: 4, height: 4 }],
    }

    const badCases = [
      { ...base, offset: -1 },
      { ...base, offset: 1.5 },
      { ...base, offset: Number.MAX_SAFE_INTEGER + 1 },
      { ...base, width: 0 },
      { ...base, height: -2 },
      { ...base, stride: 60 }, // < width * bpp (64)
      { ...base, bytesPerPixel: 0 },
      { ...base, width: 0x8000_0000, stride: 0x8000_0000 * 4 }, // > MAX_DIMENSION with valid stride
      { ...base, rects: [{ x: -1, y: 0, width: 2, height: 2 }] },
      { ...base, rects: [{ x: 15, y: 0, width: 2, height: 2 }] }, // x + rw > width
      { ...base, rects: [{ x: 0, y: 15, width: 2, height: 2 }] }, // y + rh > height
      { ...base, rects: [{ x: 0, y: 0, width: -1, height: 2 }] },
      {
        handle: 1,
        offset: 0,
        width: 8192,
        height: 4096,
        stride: 8192 * 4,
        bytesPerPixel: 4,
        // 8192 * 4096 * 4 = 128 MiB > MAX_READ_RECTS_OUTPUT_BYTES (64 MiB)
        rects: [{ x: 0, y: 0, width: 8192, height: 4096 }],
      },
    ]

    expect(MAX_READ_RECTS_OUTPUT_BYTES).toBe(64 * 1024 * 1024)
    for (const bad of badCases) {
      expect(() => validateReadRectsRequest(bad)).toThrow(VfsErrnoError)
    }
    expect(() =>
      validateReadRectsRequest({ ...base, width: 0x8000_0000, stride: 0x8000_0000 * 4 }),
    ).toThrow("Invalid readRects width")
  })

  test("private VFS MessagePort transfers ArrayBuffer zero-copy and runtime.filesystem.readRects works end-to-end", async () => {
    const storage = installFakeBrowserStorage()
    const Kernel = kernelWorkerClass()
    const fake = new Kernel()
    const runtime = createRuntime({
      workers: { fs: () => fake as unknown as Worker },
    })
    cleanups.push(async () => {
      try {
        await runtime.dispose()
      } finally {
        storage.restore()
      }
    })

    await runtime.filesystem.ready()
    const width = 4
    const height = 4
    const stride = 20
    const bpp = 4
    const image = new Uint8Array(height * stride)
    fillTestImage(image, 0, width, height, stride)
    await runtime.filesystem.writeFile("/dev/shm/tile.rgba", image)

    const handle = await runtime.filesystem.openReadFileHandle("/dev/shm/tile.rgba")
    const rects = [{ x: 1, y: 1, width: 2, height: 3 }]
    const expected = expectedPackedRects(image, 0, stride, bpp, rects)

    // Direct RuntimeFilesystem.readRects call.
    const viaRuntime = await runtime.filesystem.readRects({
      handle,
      offset: 0,
      width,
      height,
      stride,
      bytesPerPixel: bpp,
      rects,
    })
    expect(new Uint8Array(viaRuntime)).toEqual(expected)

    // Private MessagePort client directly to VFS kernel Worker.
    const port = await runtime.filesystem.createReadRectsPort()
    const client = new VfsReadRectsClient(port)
    cleanups.push(async () => client.close())
    const viaPort = await client.readRects({
      handle,
      offset: 0,
      width,
      height,
      stride,
      bytesPerPixel: bpp,
      rects,
    })
    expect(new Uint8Array(viaPort)).toEqual(expected)

    // Unlink path while handle is retained: readRects still succeeds!
    await runtime.filesystem.remove("/dev/shm/tile.rgba")
    const afterUnlink = await client.readRects({
      handle,
      offset: 0,
      width,
      height,
      stride,
      bytesPerPixel: bpp,
      rects,
    })
    expect(new Uint8Array(afterUnlink)).toEqual(expected)

    await runtime.filesystem.closeReadFileHandle(handle)
    await expectVfsErrno(
      client.readRects({
        handle,
        offset: 0,
        width,
        height,
        stride,
        bytesPerPixel: bpp,
        rects,
      }),
      Errno.EBADF,
    )

    // Standalone port host rejects pending/subsequent reads once closed.
    const directCh = new MessageChannel()
    const hostPort = new VfsReadRectsPortHost(directCh.port1, async () => new ArrayBuffer(0))
    const directClient = new VfsReadRectsClient(directCh.port2)
    hostPort.close()
    await expectVfsErrno(
      directClient.readRects({
        handle: 1,
        offset: 0,
        width: 1,
        height: 1,
        stride: 4,
        bytesPerPixel: 4,
        rects: [],
      }),
      Errno.EBADF,
    )
    directClient.close()
  })
})
