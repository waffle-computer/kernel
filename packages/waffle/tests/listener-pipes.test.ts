import { expect, test } from "bun:test"
import { createRuntime, type Runtime } from "../runtime.js"
import { EACCES, EAGAIN, EBADF, ECANCELED, EINVAL, EPIPE } from "../core/control/errno.js"
import { NET_LANE_PAYLOAD_BYTES } from "../core/control/socket-limits.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { Errno } from "../vfs/errno.js"
import { createTransferPipe } from "../vfs/worker/host/service-pipes.js"
import type { VfsWorkerHostClient } from "../vfs/worker/host-client.js"

// The page ledger also tracks disposed runtimes until their buffers are collected.
// Pipe charges stay live until the relay releases them, even while I/O is blocked.
function activeReservedBytes(runtime: Runtime) {
  const { reservedBytes, awaitingReleaseBytes } = runtime.sharedMemory.snapshot()
  return reservedBytes - awaitingReleaseBytes
}

async function refused(result: Promise<unknown>, errno: number) {
  expect(await result.catch((error) => error)).toMatchObject({ errno })
}

async function bind(runtime: Runtime, name = "service") {
  const directory = await runtime.filesystem.directoryHandle("/")
  try {
    const net = await runtime.network()
    return await net.listenLocal({
      directory: directory.handle,
      name,
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    directory.release()
  }
}

test("listener pipe transfers are bounded, directional and scoped, with independent closes", async () => {
  const runtime = createRuntime()
  try {
    const listener = await bind(runtime)
    const peer = await bind(runtime, "peer")
    const baseline = activeReservedBytes(runtime)
    const { read, write } = await listener.createPipe()
    expect(activeReservedBytes(runtime)).toBeGreaterThan(baseline)
    await refused(peer.readPipe(read, 1), EBADF)
    await refused(listener.retainReadFileHandle(read), EINVAL)
    await refused(listener.readPipe(write, 1), EACCES)
    await refused(listener.writePipe(read, Uint8Array.of(1)), EACCES)
    for (const length of [0, -1, NaN, 1.5, NET_LANE_PAYLOAD_BYTES + 1])
      await refused(listener.readPipe(read, length), EINVAL)
    await refused(listener.writePipe(write, new Uint8Array(NET_LANE_PAYLOAD_BYTES + 1)), EINVAL)
    const pending = listener.readPipe(read, 3)
    expect(await listener.writePipe(write, Uint8Array.of(2, 3))).toBe(2)
    expect(await pending).toEqual(Uint8Array.of(2, 3))
    await listener.release(write)
    expect(await listener.readPipe(read, 1)).toHaveLength(0)
    await listener.release(read)
    await refused(listener.retainReadFileHandle(read), EBADF)
    expect(activeReservedBytes(runtime)).toBe(baseline)
    await listener.close()
    await peer.close()
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("abort interrupts an empty read and a full write, then the same ends work again", async () => {
  const runtime = createRuntime()
  try {
    const listener = await bind(runtime)
    const { read, write } = await listener.createPipe()
    const empty = new AbortController()
    const pending = refused(listener.readPipe(read, 1, empty.signal), ECANCELED)
    // A round trip on the same channel proves the read reached the worker.
    await refused(listener.readPipe(write, 1), EACCES)
    empty.abort()
    await pending
    // The previous empty read may have posted delivery demand. A fresh pipe has none.
    await listener.release(read)
    await listener.release(write)
    const pipe = await listener.createPipe()
    const chunk = new Uint8Array(NET_LANE_PAYLOAD_BYTES).fill(13)
    expect(await listener.writePipe(pipe.write, chunk)).toBe(chunk.length)
    const full = new AbortController()
    const blocked = refused(
      listener.writePipe(pipe.write, Uint8Array.of(14), full.signal),
      ECANCELED,
    )
    await refused(listener.writePipe(pipe.write, Uint8Array.of(15)), EAGAIN)
    full.abort()
    await blocked
    expect(await listener.readPipe(pipe.read, chunk.length)).toEqual(chunk)
    expect(await listener.writePipe(pipe.write, Uint8Array.of(16))).toBe(1)
    expect(await listener.readPipe(pipe.read, 1)).toEqual(Uint8Array.of(16))
    await listener.release(pipe.read)
    await refused(listener.writePipe(pipe.write, chunk), EPIPE)
    await listener.close()
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("release, listener close and runtime disposal interrupt pending pipe operations", async () => {
  const runtime = createRuntime()
  try {
    const listener = await bind(runtime)
    const pipe = await listener.createPipe()
    const reading = refused(listener.readPipe(pipe.read, 1), ECANCELED)
    await listener.release(pipe.read)
    await reading
    const full = await listener.createPipe()
    const chunk = new Uint8Array(NET_LANE_PAYLOAD_BYTES)
    expect(await listener.writePipe(full.write, chunk)).toBe(chunk.length)
    const blocked = refused(listener.writePipe(full.write, chunk), ECANCELED)
    const second = await listener.createPipe()
    const pending = refused(listener.readPipe(second.read, 1), ECANCELED)
    await listener.close()
    await pending
    await blocked
    const another = await bind(runtime)
    const last = await another.createPipe()
    const lastFull = await another.createPipe()
    expect(await another.writePipe(lastFull.write, chunk)).toBe(chunk.length)
    const blockedAtExit = refused(another.writePipe(lastFull.write, chunk), ECANCELED)
    const ending = refused(another.readPipe(last.read, 1), ECANCELED)
    await runtime.dispose()
    await ending
    await blockedAtExit
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("the transferred service port cancels by request and can reuse the same pipe", async () => {
  const runtime = createRuntime()
  try {
    const listener = await bind(runtime)
    const port = structuredClone(listener.port, { transfer: [listener.port] })
    try {
      const calls = new Map<number, (reply: Reply) => void>()
      type Reply = Extract<import("../index.js").LocalSocketEvent, { op: "reply" }>
      port.onmessage = ({ data }: MessageEvent<Reply>) => calls.get(data.id)?.(data)
      function call(request: import("../index.js").LocalSocketRequest) {
        const result = Promise.withResolvers<Reply>()
        calls.set(request.id, result.resolve)
        port.postMessage(request)
        return result.promise
      }
      const { pipe } = await call({ op: "createPipe", id: 1 })
      const { read, write } = pipe!
      const pending = call({ op: "readPipe", id: 2, handle: read, maxBytes: 1 })
      expect((await call({ op: "cancelPipe", id: 3, request: 2 })).errno).toBe(0)
      expect((await pending).errno).toBe(ECANCELED)
      expect(
        await call({ op: "writePipe", id: 4, handle: write, data: Uint8Array.of(9) }),
      ).toMatchObject({ count: 1, errno: 0 })
      expect((await call({ op: "readPipe", id: 5, handle: read, maxBytes: 1 })).data).toEqual(
        Uint8Array.of(9),
      )
    } finally {
      port.close()
      await listener.close()
    }
  } finally {
    await runtime.dispose()
  }
}, 60000)

test("createTransferPipe refuses a failed or disposed host before reserving buffers", async () => {
  const platform = defaultSharedMemoryPlatform
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  try {
    const lost = new Error("kernel worker lost")
    const failedHost = {
      accepting: false,
      failure: lost,
      servicePipes: new Map<string, () => void>(),
    } as unknown as VfsWorkerHostClient
    await expect(createTransferPipe(failedHost, reservations, () => () => false)).rejects.toBe(lost)
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(failedHost.servicePipes.size).toBe(0)

    const disposedHost = {
      accepting: false,
      failure: undefined,
      servicePipes: new Map<string, () => void>(),
    } as unknown as VfsWorkerHostClient
    await refused(
      createTransferPipe(disposedHost, reservations, () => () => false),
      Errno.EBADF,
    )
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(disposedHost.servicePipes.size).toBe(0)
  } finally {
    reservations.dispose()
  }
})

test("closing both ends of a blocked pipe cancels I/O cleanly and releases reservations", async () => {
  const runtime = createRuntime()
  try {
    const listener = await bind(runtime)
    const baseline = activeReservedBytes(runtime)
    const { read, write } = await listener.createPipe()
    expect(activeReservedBytes(runtime)).toBeGreaterThan(baseline)
    const pending = refused(listener.readPipe(read, 1), ECANCELED)
    // Round trip proves the read reached the worker before releasing both ends.
    await refused(listener.readPipe(write, 1), EACCES)
    await Promise.all([listener.release(read), listener.release(write)])
    await pending
    expect(activeReservedBytes(runtime)).toBe(baseline)
    await listener.close()
  } finally {
    await runtime.dispose()
  }
}, 60000)

for (const lost of [false, true]) {
  test(`service pipe backing survives a lost kernel until stop proof, lost ${lost}`, async () => {
    const platform = defaultSharedMemoryPlatform
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
    const failure = new Error("create failed")
    const servicePipes = new Map<string, () => void>()
    const host = {
      accepting: true,
      failure: undefined as Error | undefined,
      servicePipes,
      async callKernel() {
        if (lost) this.failure = failure
        throw failure
      },
    }
    let stop: (() => void) | undefined
    const active = () => {
      const { reservedBytes, awaitingReleaseBytes } = reservations.snapshot()
      return reservedBytes - awaitingReleaseBytes
    }
    try {
      const pending = createTransferPipe(
        host as unknown as VfsWorkerHostClient,
        reservations,
        (release) => {
          stop = release
          return () => true
        },
      )
      expect(active()).toBeGreaterThan(0)
      expect(servicePipes.size).toBe(1)
      await expect(pending).rejects.toBe(failure)
      expect(servicePipes.size).toBe(lost ? 1 : 0)
      expect(active() > 0).toBe(lost)
      stop!()
      stop!()
      expect(servicePipes.size).toBe(0)
      expect(active()).toBe(0)
    } finally {
      stop?.()
      reservations.dispose()
    }
  })
}
