import { expect, test } from "bun:test"
import { drawingPort } from "../../../../../kernel/page/api/pixels/port.ts"
import { untilObserved } from "../../../../../testing/page-wait.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { VfsReadRectsClient } from "../../../../../vfs/worker/read-rects-port.ts"
import { FileParts, image, pageWith, pattern, wanted } from "./files.ts"

test("the shipped client reads retained files and closing the port leaves them open", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const port = await pixels.createReadRectsPort()
  const client = new VfsReadRectsClient(structuredClone(port, { transfer: [port] }))
  try {
    const handle = await pixels.retain(async () => file)
    const request = { ...image, handle }
    const bad = client.readRects({ ...request, stride: 1 })
    const good = client.readRects(request)
    const missing = { ...request, handle: handle + 1 }
    const stale = client.readRects(missing).catch((error: unknown) => error)
    await expect(bad).rejects.toMatchObject({ errno: Errno.EINVAL })
    expect(new Uint8Array(await good)).toEqual(wanted)
    expect(await stale).toMatchObject({ errno: Errno.EBADF })
    client.close()
    expect(new Uint8Array(await pixels.readRects(request))).toEqual(wanted)
    expect(file.closes).toBe(0)
  } finally {
    client.close()
    await end()
  }
  expect(file.closes).toBe(1)
})

test("the reply transfers the sole output buffer", async () => {
  const stop = new AbortController()
  const source = pattern()
  const peer = drawingPort(stop.signal, async () => source.buffer)
  const client = new VfsReadRectsClient(peer)
  try {
    const result = await client.readRects({ ...image, handle: 1 })
    expect(new Uint8Array(result)).toEqual(pattern())
    expect(source.byteLength).toBe(0)
  } finally {
    client.close()
    stop.abort()
  }
})

test("only valid envelopes reach the reader and malformed requests get an error", async () => {
  const file = new FileParts(pattern())
  const { pixels, end } = pageWith(file)
  const port = await pixels.createReadRectsPort()
  try {
    const handle = await pixels.openReadFileHandle("/image")
    const request = { ...image, handle }
    const type = "readRects"
    port.postMessage(null)
    port.postMessage({ type: "open", id: 1, request })
    port.postMessage({ type, id: NaN, request })
    port.postMessage({ type, id: -2, request })
    port.postMessage({ type, id: 1.5, request })
    const invalid = [null, {}, { ...request, rects: [null] }, { ...request, offset: "0" }]
    for (const bad of invalid) {
      const reply = Promise.withResolvers<unknown>()
      port.onmessage = ({ data }) => reply.resolve(data)
      port.postMessage({ type, id: 7, request: bad })
      const expected = { type: "readRectsReply", id: 7, ok: false, errno: Errno.EINVAL }
      expect(await reply.promise).toMatchObject(expected)
    }
    expect(file.visits).toBe(0)
  } finally {
    port.close()
    await end()
  }
})

function blockedVisit(file: FileParts): Promise<AbortSignal> {
  const entered = Promise.withResolvers<AbortSignal>()
  file.beforeVisit = (signal) => {
    const canceled = Promise.withResolvers<void>()
    signal.addEventListener("abort", () => canceled.resolve(), { once: true })
    entered.resolve(signal)
    return canceled.promise
  }
  return entered.promise
}

test("closing only the peer aborts its blocked visit and leaves the handle open", async () => {
  const file = new FileParts(pattern())
  const entered = blockedVisit(file)
  const { pixels, end } = pageWith(file)
  const port = await pixels.createReadRectsPort()
  try {
    const handle = await pixels.openReadFileHandle("/image")
    port.postMessage({ type: "readRects", id: 1, request: { ...image, handle } })
    const signal = await entered
    port.close()
    await untilObserved(async () => signal.aborted, "abort after peer close", 10_000)
    expect(file.closes).toBe(0)
    await pixels.closeReadFileHandle(handle)
    expect(file.closes).toBe(1)
  } finally {
    port.close()
    await end()
  }
})

test("page shutdown cancels a pending visit and tells the client to stop waiting", async () => {
  const file = new FileParts(pattern())
  const entered = blockedVisit(file)
  const { pixels, end } = pageWith(file)
  const client = new VfsReadRectsClient(await pixels.createReadRectsPort())
  try {
    const handle = await pixels.openReadFileHandle("/image")
    const pending = client.readRects({ ...image, handle }).catch((error: unknown) => error)
    await entered
    await end()
    expect(await pending).toMatchObject({ errno: Errno.EBADF })
    expect(file.closes).toBe(1)
  } finally {
    client.close()
    await end()
  }
})
