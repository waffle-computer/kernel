import { expect, test } from "bun:test"
import { OutputService } from "../browser/display/output-service.js"
import {
  OutputOp,
  OutputResult,
  type OutputCommand,
  type OutputReceipt,
} from "../browser/display/shm-output.js"
import { DisplayPixelFormat } from "../browser/display/protocol.js"

function harness() {
  const account = {
    used: 0,
    limit: 128,
    reserve(bytes: number) {
      if (this.used + bytes > this.limit) throw new RangeError("Display pixel memory limit")
      this.used += bytes
    },
    release(bytes: number) {
      this.used -= bytes
      expect(this.used).toBeGreaterThanOrEqual(0)
    },
  }
  const replies: OutputReceipt[] = []
  const registered = new Set<number>()
  let snapshot = Promise.withResolvers<ImageBitmap>()
  const service = new OutputService({
    account,
    register: (id) => {
      registered.add(id)
    },
    remove: (id) => {
      registered.delete(id)
    },
    wake() {},
    raster: {
      canvas: (width, height) =>
        ({
          canvas: { width, height },
          clearRect() {},
          drawImage() {},
          putImageData() {},
          getImageData() {
            return {}
          },
          createImageData() {
            return { data: new Uint8ClampedArray(4) }
          },
        }) as unknown as OffscreenCanvasRenderingContext2D,
      snapshot: () => snapshot.promise,
    },
  })
  const send = (ticket: number, command: OutputCommand) =>
    service.receive({ ticket, root: 1, command }, (r) => {
      replies.push(r)
    })
  const stage = (ticket: number) => {
    const frame = {
      width: 1,
      height: 1,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: new ArrayBuffer(4),
    }
    send(ticket, { op: OutputOp.reserve, bytes: 4 })
    send(ticket, { op: OutputOp.stage, updates: [{ id: 1, sequence: ticket, frame }] })
  }
  const select = (ticket: number) =>
    send(ticket, { op: OutputOp.present, batch: ticket - 1, layers: [{ id: 1, x: 0, y: 0 }] })
  send(1, { op: OutputOp.open, imageId: 1, width: 1, height: 1 })
  stage(2)
  select(3)
  let closes = 0
  const finish = async (fail = false) => {
    if (fail) snapshot.reject(new Error("Lost snapshot"))
    else
      snapshot.resolve({
        close() {
          closes++
        },
      } as ImageBitmap)
    await Promise.resolve()
    snapshot = Promise.withResolvers<ImageBitmap>()
    return closes
  }
  return { service, send, stage, select, finish, replies, account, registered }
}
test("a pending snapshot pins output memory through close, then drains without publication", async () => {
  const h = harness()
  const inUse = h.account.used
  expect(inUse).toBe(28)
  expect(inUse).toBeGreaterThan(8)
  h.service.dispose()
  expect(h.service.active).toBe(true)
  expect(h.account.used).toBe(inUse)
  expect(await h.finish()).toBe(1)
  expect(h.service.active).toBe(false)
  expect(h.registered.size).toBe(0)
  expect(h.account.used).toBe(0)
  expect(h.replies.some((r) => r.result.status === OutputResult.ready)).toBe(false)
})
test("failure rolls back all candidate memory and a stale decision cannot accept the next image", async () => {
  const h = harness()
  await h.finish(true)
  expect(h.replies.at(-1)?.result.status).toBe(OutputResult.failed)
  expect(h.account.used).toBe(4)
  h.stage(4)
  h.select(5)
  await h.finish()
  expect(h.replies.at(-1)?.result.status).toBe(OutputResult.ready)
  const decision = { op: OutputOp.decide, installed: true } as const
  const count = h.replies.length
  const held = h.account.used
  h.send(3, decision)
  expect(h.replies.length).toBe(count)
  expect(h.account.used).toBe(held)
  h.send(5, decision)
  expect(h.account.used).toBe(12)
  h.send(5, decision)
  expect(h.replies.length).toBe(count + 1)
  h.send(6, { op: OutputOp.reserve, bytes: 32 })
  expect(h.account.used).toBe(44)
  h.service.dispose()
  expect(h.account.used).toBe(0)
})
test("a duplicate selection and stale close cannot cancel the real ready frame", async () => {
  const h = harness()
  const replies = h.replies.length
  h.select(3)
  h.send(2, { op: OutputOp.close })
  await h.finish()
  expect(h.replies.slice(replies).map((r) => r.result.status)).toEqual([OutputResult.ready])
  h.send(3, { op: OutputOp.decide, installed: true })
  h.send(4, { op: OutputOp.attach })
  await h.finish()
  expect(h.replies.at(-1)?.result.status).toBe(OutputResult.ready)
  h.send(4, { op: OutputOp.decide, installed: false })
  h.service.dispose()
  expect(h.account.used).toBe(0)
})
test("both damage encodings are bounded at the service even for overlapping spans", async () => {
  const h = harness()
  await h.finish()
  h.send(3, { op: OutputOp.decide, installed: true })
  let ticket = 4
  for (const encoding of ["packedRects", "damage"] as const) {
    for (const n of [16, 17]) {
      const r = { x: 0, y: 0, width: 1, height: 1, stride: 4, byteOffset: 0 }
      const frame = {
        width: 1,
        height: 1,
        pixels: new ArrayBuffer(4),
        format: DisplayPixelFormat.Xrgb8888,
        [encoding]: Array.from({ length: n }, () => r),
      }
      h.send(ticket, { op: OutputOp.reserve, bytes: 4 })
      h.send(ticket, { op: OutputOp.stage, updates: [{ id: 1, sequence: 3, frame }] })
      expect(h.replies.at(-1)?.result.status).toBe(
        n === 16 ? OutputResult.done : OutputResult.failed,
      )
      if (n === 16) h.send(ticket + 1, { op: OutputOp.discard, batch: ticket })
      expect(h.account.used).toBe(12)
      ticket += 2
    }
  }
  h.service.dispose()
})
