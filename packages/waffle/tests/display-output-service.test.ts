import { afterEach, expect, test } from "bun:test"
import { OutputService } from "../browser/display/output-service.js"
import {
  DisplayService,
  type DisplayGpuBackend,
  type DisplayGpuModule,
} from "../browser/display/service.js"
import {
  ServiceMessageType,
  type DisplayServiceReply,
} from "../browser/display/service-protocol.js"
import {
  OutputOp,
  OutputResult,
  type OutputCommand,
  type OutputReceipt,
} from "../browser/display/shm-output.js"
import { DISPLAY_IMAGE_SURFACE_LIMIT, DisplayPixelFormat } from "../browser/display/protocol.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"
import { serviceAccess } from "./fixtures/gpu/service-access.js"
import {
  createVisibleOffscreen,
  installMockOffscreenCanvas,
} from "./fixtures/display/mock-display.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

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

test("DisplayService flushes queued surface disposals before output registration at quota", async () => {
  installMockOffscreenCanvas(cleanups)

  let grantActive = true
  const gpuBackend: DisplayGpuBackend = {
    admitOpen: () => true,
    closeConnection() {},
    revokeGrant() {},
    binding(_req, reply) {
      reply(false)
    },
    invalidateSurface: () => [1],
    isGrantActive: () => grantActive,
    markGrantRetained() {},
    snapshot: () => ({
      connections: 0,
      devicesLive: 0,
      slices: 0,
      cleanupFailures: 0,
      heapBytes: 0,
      frameTexturesCreated: 0,
      presents: 0,
      gpuBindings: 0,
      presentCanvasesLive: 0,
      frameTexturesLive: 0,
    }),
    dispose: () => Promise.resolve(),
  }
  const gpu: DisplayGpuModule = { createGpuService: () => gpuBackend }
  const replies: DisplayServiceReply[] = []
  const service = new DisplayService((reply) => replies.push(reply), {
    access: serviceAccess(),
    gpu,
  })
  cleanups.push(() => service.dispose())

  // Initialize GPU backend so surfaceDispose consults invalidateSurface and queues disposal.
  service.receive({
    type: ServiceMessageType.open,
    grant: 1,
    open: graphicsOpen(1),
    surfaces: [],
  })

  for (let id = 1; id <= DISPLAY_IMAGE_SURFACE_LIMIT; id++) {
    service.receive({ type: ServiceMessageType.surfaceRegister, id, imageId: 5 })
  }
  service.receive({
    type: ServiceMessageType.surfaceAttach,
    surfaces: [
      { id: DISPLAY_IMAGE_SURFACE_LIMIT - 1, canvas: createVisibleOffscreen(31).canvas },
      { id: DISPLAY_IMAGE_SURFACE_LIMIT, canvas: createVisibleOffscreen(32).canvas },
    ],
  })
  expect(service.snapshot().registeredSurfaces).toBe(DISPLAY_IMAGE_SURFACE_LIMIT)

  // Queue disposal while GPU grant is still busy so the slot remains queued in #surfaceDisposals.
  service.receive({ type: ServiceMessageType.surfaceDispose, id: DISPLAY_IMAGE_SURFACE_LIMIT })
  expect(service.snapshot().registeredSurfaces).toBe(DISPLAY_IMAGE_SURFACE_LIMIT)

  // Grant finishes before the scheduled turn; immediate OutputOp.open must flush and succeed.
  grantActive = false
  service.receive({
    type: ServiceMessageType.output,
    request: {
      root: 100,
      ticket: 1,
      command: { op: OutputOp.open, imageId: 5, width: 2, height: 2 },
    },
  })
  expect(replies.at(-1)).toEqual({
    type: ServiceMessageType.output,
    receipt: { root: 100, ticket: 1, result: { status: OutputResult.done } },
  })
  expect(service.snapshot().registeredSurfaces).toBe(DISPLAY_IMAGE_SURFACE_LIMIT)

  // Queue another disposal and verify OutputOp.add also flushes before registering at quota.
  grantActive = true
  service.receive({ type: ServiceMessageType.surfaceDispose, id: DISPLAY_IMAGE_SURFACE_LIMIT - 1 })
  expect(service.snapshot().registeredSurfaces).toBe(DISPLAY_IMAGE_SURFACE_LIMIT)
  grantActive = false
  service.receive({
    type: ServiceMessageType.output,
    request: {
      root: 100,
      ticket: 2,
      command: { op: OutputOp.add, id: 101 },
    },
  })
  expect(replies.at(-1)).toEqual({
    type: ServiceMessageType.output,
    receipt: { root: 100, ticket: 2, result: { status: OutputResult.done } },
  })
  expect(service.snapshot().registeredSurfaces).toBe(DISPLAY_IMAGE_SURFACE_LIMIT)
})
