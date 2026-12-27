import { afterEach, expect, test } from "bun:test"
import { GpuBindings } from "../browser/display/gpu-bindings.js"
import type { DisplaySurface } from "../browser/display/owner.js"
import { DisplaySurfaces } from "../browser/display/surfaces.js"
import { ServiceMessageType, type GpuBindingRequest } from "../browser/display/service-protocol.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import { FRAME_LIMIT, FrameSlot } from "../browser/gpu/frame-slot.js"
import { GpuSurfaces, type SurfaceConnection } from "../browser/gpu/surfaces.js"
import { GpuConnection } from "../browser/gpu/scheduler.js"
import {
  GpuCallError,
  GpuResourceError,
  NO_PRESENT_TICKET,
  PresentMode,
  ServiceCredit,
} from "../browser/gpu/protocol.js"
import { LogicalAppend } from "../browser/gpu/transport.js"
import { WireReader } from "../browser/gpu/codec.js"
import { gpuStream } from "../browser/gpu/generated/tables.js"
import { serviceAccess } from "./fixtures/gpu/service-access.js"
import { createVisibleOffscreen, replaceGlobal } from "./fixtures/display/mock-display.js"
import {
  command,
  drain,
  encodeBlob,
  handle,
  joinRecords,
  ring,
  send,
  settle,
} from "./fixtures/gpu/core-fixture.js"

const cleanups: (() => unknown)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

class Bitmap {
  readonly width = 16
  readonly height = 8
  closes = 0
  close() {
    this.closes++
  }
}
class NativeContext {
  configure() {}
  unconfigure() {}
  getCurrentTexture() {
    return {}
  }
}
class Device {
  readonly loss = Promise.withResolvers<void>()
  readonly lost = this.loss.promise
  readonly queue = { submit() {} }
  validation: Promise<null> = Promise.resolve(null)
  dispatches = 0
  copies = 0
  pushErrorScope() {}
  popErrorScope() {
    return this.validation
  }
  createTexture() {
    return { destroy() {} }
  }
  createCommandEncoder() {
    return {
      copyTextureToTexture: () => this.copies++,
      beginComputePass: () => ({ dispatchWorkgroups: () => this.dispatches++, end() {} }),
      finish: () => ({}),
    }
  }
  createBuffer() {
    return {
      mapAsync: () => Promise.resolve(),
      getMappedRange: () => new Uint32Array([42]).buffer,
      unmap() {},
      destroy() {},
    }
  }
  destroy() {}
}

const key = { grant: 1, connection: 1, id: 1, binding: 40, resizeGeneration: 3, requestId: 1 }
function fixture() {
  const bitmaps: Bitmap[] = []
  class PrivateCanvas {
    getContext() {
      return new NativeContext()
    }
    transferToImageBitmap() {
      const bitmap = new Bitmap()
      bitmaps.push(bitmap)
      return bitmap
    }
  }
  replaceGlobal(cleanups, "GPUDevice", Device)
  replaceGlobal(cleanups, "GPUCanvasContext", NativeContext)
  replaceGlobal(cleanups, "OffscreenCanvas", PrivateCanvas)
  const device = new Device()
  const display = new DisplaySurfaces()
  const visible = createVisibleOffscreen(1)
  const sibling = createVisibleOffscreen(2)
  for (const [id, item] of [visible, sibling].entries()) {
    display.register(id + 1)
    display.attach([{ id: id + 1, canvas: item.canvas }])
  }
  const gpu = new GpuSurfaces(display.presentationTarget())
  const target: { root: object; surfaces?: SurfaceConnection } = { root: {} }
  const replies = ring(4096, 16)
  const arena = new Uint8Array(new SharedArrayBuffer(gpuPayloadLayout.byteLength))
  const connection = new GpuConnection(ring(4096), replies, target, new ServiceCredit(), {
    access: serviceAccess(),
    arena,
  })
  const surfaces = gpu.connection([2], connection.completions)
  target.surfaces = surfaces
  cleanups.push(() => {
    connection.close()
    surfaces.dispose()
    display.disposeAll()
  })
  const call = (request: GpuBindingRequest) => {
    const result: boolean[] = []
    surfaces.binding(request, (ok) => result.push(ok))
    return result
  }
  expect(() => surfaces.create(key.binding, "", handle(4))).toThrow(GpuCallError)
  expect(call({ ...key, type: ServiceMessageType.gpuBind })).toEqual([true])
  const main = surfaces.create(key.binding, "", handle(4))
  const other = surfaces.create(2, "", handle(5))
  const handles = connection.replay.handles
  handles.reserve(handle(3), "device")
  handles.bind(handle(3), "device", { kind: "native", value: device })
  const configure = (ref: object, width = 16, presentMode: PresentMode = PresentMode.fifo) =>
    surfaces.configure(ref, {
      width,
      height: 8,
      device,
      format: "rgba8unorm",
      alphaMode: "opaque",
      viewFormats: [],
      usage: 16,
      presentMode,
    })
  for (const [index, value] of [main, other].entries()) {
    handles.reserve(handle(index + 4), "surface")
    handles.bind(handle(index + 4), "surface", { kind: "native", value })
    configure(value)
  }
  const submit = () => {
    expect(surfaces.acquire(main).status).toBe(1)
    return surfaces.present(main).ticket
  }
  const commit = (ticket: number, resizeGeneration = key.resizeGeneration) =>
    call({ ...key, resizeGeneration, type: ServiceMessageType.gpuCommit, ticket })
  const read = (): Record<string, unknown>[] =>
    drain(replies).map((bytes) => {
      const layout = gpuStream.completions.find((item) => item.kind === bytes[0])!
      return { name: layout.name, ...new WireReader(bytes, 16).fields(layout.fields) }
    })
  return {
    arena,
    connection,
    surfaces,
    device,
    display,
    visible,
    sibling,
    bitmaps,
    read,
    commit,
    call,
    main,
    submit,
    configure,
  }
}

for (const early of [true, false]) {
  test(`ticket publication with commit ${early ? "before" : "after"} validation`, async () => {
    const f = fixture()
    const validation = Promise.withResolvers<null>()
    f.device.validation = validation.promise
    const ticket = f.submit()
    expect(ticket).toBe(1)
    expect(f.device.copies).toBe(1)
    expect(f.commit(ticket, key.resizeGeneration - 1)).toEqual([false])
    expect(f.commit(ticket + 1)).toEqual([false])
    const result = early ? f.commit(ticket) : undefined
    f.display.tick()
    if (early) expect(result).toEqual([])
    validation.resolve(null)
    await settle()
    if (!early) f.display.tick()
    expect(f.read()).toEqual([])
    expect(f.visible.dimensions()).toEqual({ width: 1, height: 1 })
    expect(f.surfaces.acquire(f.main)).toMatchObject({ status: 3, texture: null })
    const ack = result ?? f.commit(ticket)
    expect(f.commit(ticket)).toEqual([false])
    f.display.tick()
    f.display.tick()
    expect(ack).toEqual([true])
    expect(f.visible.dimensions()).toEqual({ width: 16, height: 8 })
    expect(f.visible.transfers).toEqual([f.bitmaps[0]!])
    expect(f.read()).toEqual([{ name: "frame-credit", surface: handle(4) }])
    expect(f.commit(ticket)).toEqual([false])
    expect(f.submit()).toBe(ticket + 1)
  })
}

test("abandon, reconfigure, removal and loss close only their own bitmap once", async () => {
  const f = fixture()
  const first = f.submit()
  expect(f.call({ ...key, type: ServiceMessageType.gpuAbandon, ticket: first })).toEqual([true])
  expect(f.read()).toHaveLength(1)
  const second = f.submit()
  const ack = f.commit(second)
  f.configure(f.main, 32)
  expect(ack).toEqual([false])
  const third = f.submit()
  expect(third).toBe(second + 1)
  expect(f.commit(second)).toEqual([false])
  f.device.loss.resolve()
  await settle()
  f.display.tick()
  expect(f.surfaces.acquire(f.main)).toMatchObject({ status: 5, texture: null })
  expect(f.commit(third)).toEqual([false])
  expect(f.call({ ...key, type: ServiceMessageType.gpuUnbind })).toEqual([true])
  expect(() => f.configure(f.main)).toThrow(GpuCallError)
  expect(f.bitmaps.map((bitmap) => bitmap.closes)).toEqual([1, 1, 1])
  expect(f.display.snapshot().stagedPixelBytes).toBe(0)
  expect(f.visible.transfers).toEqual([])
})

test("a terminal ring before publication refuses the committed image", async () => {
  const f = fixture()
  const ack = f.commit(f.submit())
  await settle()
  f.connection.commands.terminate(4)
  f.display.tick()
  expect(f.visible.transfers).toHaveLength(0)
  expect(f.bitmaps[0]!.closes).toBe(1)
  expect(ack).toEqual([false])
})

test("teardown drops a committed frame even if native validation completes later", async () => {
  const f = fixture()
  const ack = f.commit(f.submit())
  f.connection.close()
  f.surfaces.dispose()
  await settle()
  f.display.tick()
  expect(f.bitmaps[0]!.closes).toBe(1)
  expect(ack).toEqual([false])
  expect(f.visible.transfers).toHaveLength(0)
})

/** Its connection has shown one picture. */
async function shown(f: ReturnType<typeof fixture>): Promise<void> {
  void f.commit(f.submit())
  await settle()
  f.display.tick()
  expect(f.visible.currentBitmap()).toBe(f.bitmaps[0] as unknown as ImageBitmap)
}

test("the end of a connection takes its picture down, also after its window was unbound", async () => {
  for (const isUnbound of [false, true]) {
    const f = fixture()
    await shown(f)
    if (isUnbound) f.call({ ...key, type: ServiceMessageType.gpuUnbind })
    // The next size of a window comes later, and until then the old picture is better than none.
    expect(f.visible.currentBitmap()).not.toBeNull()
    f.connection.close()
    f.surfaces.dispose()
    expect(f.visible.currentBitmap()).toBeNull()
    expect(f.display.snapshot().visiblePixelBytes).toBe(0)
    while (cleanups.length) cleanups.pop()!()
  }
})

test("the end of a connection leaves a picture that somebody else has shown since", async () => {
  const f = fixture()
  await shown(f)
  const newer = new Bitmap() as unknown as ImageBitmap
  f.display.presentBitmap(1, newer, 16, 8)
  f.connection.close()
  f.surfaces.dispose()
  expect(f.visible.currentBitmap()).toBe(newer)
})

function computeAndMap() {
  return joinRecords(
    command("device.create_command_encoder", {
      receiver: handle(3),
      result: handle(10),
      descriptor: null,
    }),
    encodeBlob(
      10,
      joinRecords(
        command("command_encoder.begin_compute_pass", { result: handle(11), descriptor: null }),
        command("compute_pass_encoder.dispatch_workgroups", {
          workgroupCountX: 1,
          workgroupCountY: 1,
          workgroupCountZ: 1,
        }),
        command("compute_pass_encoder.end", {}),
        command("command_encoder.finish", { result: handle(12), descriptor: null }),
      ),
    ),
    command("device.create_buffer", {
      receiver: handle(3),
      result: handle(13),
      descriptor: {
        next_in_chain: [],
        label: "readback",
        usage: 9,
        size: 4,
        mapped_at_creation: false,
      },
    }),
    command("buffer.map_async", { receiver: handle(13), token: 7, mode: 1, offset: 0, size: 4 }),
  )
}

test("an uncommitted frame cannot stall a sibling present, compute or map readback", async () => {
  const f = fixture()
  const acquire = (id: number, token: number, result: number) =>
    command("surface.get_current_texture", { receiver: handle(id), token, result: handle(result) })
  const present = (id: number, token: number) =>
    command("surface.present", { receiver: handle(id), token })
  send(f.connection, joinRecords(acquire(4, 1, 6), present(4, 2)))
  expect(f.read().at(-1)).toEqual({ name: "present", status: 1, ticket: 1 })
  const batch = joinRecords(
    acquire(4, 3, 7),
    present(4, 4),
    acquire(5, 5, 8),
    present(5, 6),
    computeAndMap(),
  )
  expect(new LogicalAppend(f.connection.commands, batch).advance()).toBe("done")
  const slice = () => f.connection.slice({ bytes: 4096, milliseconds: 4, now: () => 0 })
  expect(slice().kind).toBe("yield")
  expect(f.read()).toMatchObject([
    { name: "surface-texture", status: 3 },
    { name: "present", status: 2, ticket: 0 },
  ])
  expect(() => f.connection.replay.handles.native(handle(7), "texture")).toThrow(GpuCallError)
  expect(slice().kind).toBe("yield")
  expect(f.read().at(-1)).toEqual({ name: "present", status: 1, ticket: 0 })
  expect(f.device.dispatches).toBe(0)
  slice()
  await settle()
  expect(f.device.dispatches).toBe(1)
  expect(f.read()).toMatchObject([{ name: "map-result", status: 1, length: 4 }])
  expect(f.arena[gpuPayloadLayout.dataOffset]).toBe(42)
  f.display.tick()
  expect(f.read()).toEqual([{ name: "frame-credit", surface: handle(5) }])
  expect(f.visible.transfers).toHaveLength(0)
  expect(f.sibling.transfers).toHaveLength(1)
  expect(f.surfaces.acquire(f.main).status).toBe(3)
})

test("rejected gpu-unbind releases page-side reservation for immediate rebind", async () => {
  const sent: GpuBindingRequest[] = []
  let nextId = 10
  const bindings = new GpuBindings(
    (request) => sent.push(request),
    () => nextId++,
  )
  const surface = { id: 1 } as DisplaySurface
  const bind1 = bindings.bind(1, 1, surface, 1)
  bindings.reply(sent[0]!.requestId, true)
  const binding = await bind1
  expect(bindings.holds(1)).toBe(true)
  const dispose1 = binding.dispose()
  bindings.reply(sent[1]!.requestId, false)
  await expect(dispose1).rejects.toThrow("GPU binding or frame unavailable")
  expect(bindings.holds(1)).toBe(false)
  await expect(binding.dispose()).resolves.toBeUndefined()
  const bind2 = bindings.bind(2, 1, surface, 1)
  bindings.reply(sent[2]!.requestId, true)
  await expect(bind2).resolves.toMatchObject({ id: 11, resizeGeneration: 1 })
})

test("late direct-frame validation error still reports after a second direct frame stages", async () => {
  const failures: string[] = []
  let credits = 0
  const slot = new FrameSlot(
    PresentMode.fifo,
    () => true,
    () => {
      credits++
    },
    (message) => failures.push(message),
  )
  const firstValidation = Promise.withResolvers<readonly (GPUError | null)[]>()
  const secondValidation = Promise.withResolvers<readonly (GPUError | null)[]>()
  const bitmap = () => ({ publish() {}, discard() {} })
  slot.stage(NO_PRESENT_TICKET, bitmap(), firstValidation.promise)
  slot.onFrameTick()
  expect(credits).toBe(1)
  slot.stage(NO_PRESENT_TICKET, bitmap(), secondValidation.promise)
  firstValidation.resolve([{ message: "first frame failed" } as GPUError])
  await settle()
  expect(failures).toEqual(["first frame failed"])
  secondValidation.resolve([null])
  await settle()
  expect(failures).toEqual(["first frame failed"])
})

function directFifo() {
  const failures: string[] = []
  let credits = 0
  const slot = new FrameSlot(
    PresentMode.fifo,
    () => true,
    () => credits++,
    (message) => failures.push(message),
  )
  const stage = () => {
    const validation = Promise.withResolvers<readonly (GPUError | null)[]>()
    slot.stage(NO_PRESENT_TICKET, { publish() {}, discard() {} }, validation.promise)
    return (message: string) => validation.resolve([{ message } as GPUError])
  }
  return { slot, stage, failures, credits: () => credits }
}

test("fifo reports the late error of a shown frame after the next one failed", async () => {
  const f = directFifo()
  const failShown = f.stage()
  f.slot.onFrameTick()
  const failWaiting = f.stage()
  failWaiting("second frame failed")
  await settle()
  failShown("first frame failed")
  await settle()
  expect(f.failures).toEqual(["second frame failed", "first frame failed"])
  expect(f.credits()).toBe(2)
})

test("cancelling ends the reports about earlier frames", async () => {
  const f = directFifo()
  const failShown = f.stage()
  f.slot.onFrameTick()
  f.slot.cancel()
  f.stage()
  failShown("first frame failed")
  await settle()
  expect(f.failures).toEqual([])
  expect(f.credits()).toBe(1)
  expect(f.slot.available).toBe(false)
})

const MAILBOX_LIMIT = FRAME_LIMIT[PresentMode.mailbox]
const FAR_OVER_LIMIT = 3 * MAILBOX_LIMIT
const credited = { name: "frame-credit", surface: handle(4) }

function mailbox() {
  const f = fixture()
  f.configure(f.main, 16, PresentMode.mailbox)
  f.read()
  return f
}

test("mailbox holds two frames and replaces the newest", async () => {
  const f = mailbox()
  const tickets = [f.submit(), f.submit(), f.submit(), f.submit()]
  await settle()
  expect(f.bitmaps.map((bitmap) => bitmap.closes)).toEqual([0, 1, 1, 0])
  expect(f.display.snapshot().stagedPixelBytes).toBe(2 * 16 * 8 * 4)
  expect(f.read()).toEqual([])
  f.display.tick()
  expect(f.visible.transfers).toEqual([])
  expect(f.commit(tickets[0]!)).toEqual([true])
  expect(f.commit(tickets[0]!)).toEqual([false])
  expect(f.read()).toEqual([])
  expect(f.commit(tickets[1]!)).toEqual([true])
  expect(f.commit(tickets[1]!)).toEqual([false])
  expect(f.read()).toEqual([credited])
  const newest = f.commit(tickets[3]!)
  expect(newest).toEqual([])
  f.display.tick()
  expect(newest).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps[3]!])
  expect(f.read()).toEqual([credited, credited])
  expect(f.commit(tickets[2]!)).toEqual([true])
  expect(f.read()).toEqual([credited])
  expect(f.display.snapshot().stagedPixelBytes).toBe(0)
})

test("mailbox shows the oldest frame while the newest waits for its commit", async () => {
  const f = mailbox()
  const first = f.submit()
  const second = f.submit()
  await settle()
  const shown = f.commit(first)
  f.display.tick()
  expect(shown).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps[0]!])
  const next = f.commit(second)
  f.display.tick()
  expect(next).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps[0]!, f.bitmaps[1]!])
})

test("a hidden page answers every commit but the newest, one after the other", async () => {
  const f = mailbox()
  const unanswered = []
  for (let frame = 0; frame < 20; frame++) {
    unanswered.push(f.commit(f.submit()))
    await settle()
    while (unanswered[0]?.[0]) unanswered.shift()
    expect(unanswered.length).toBeLessThanOrEqual(2)
  }
  expect(f.display.snapshot().stagedPixelBytes).toBe(16 * 8 * 4)
  f.display.tick()
  expect(unanswered).toEqual([[true]])
  expect(f.visible.transfers).toEqual([f.bitmaps[19]!])
})

test("two frames get through one commit at a time on a hidden page", async () => {
  const f = mailbox()
  const first = f.commit(f.submit())
  await settle()
  expect(first).toEqual([])
  const ticket = f.submit()
  expect(first).toEqual([true])
  const second = f.commit(ticket)
  await settle()
  expect(second).toEqual([])
  f.display.tick()
  expect(second).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps[1]!])
})

test("an answered frame can still be shown", async () => {
  const f = mailbox()
  const first = f.commit(f.submit())
  await settle()
  f.submit()
  expect(first).toEqual([true])
  f.display.tick()
  expect(f.visible.transfers).toEqual([f.bitmaps[0]!])
  expect(first).toEqual([true])
})

for (const early of [true, false]) {
  test(`a commit ${early ? "before" : "after"} a newer frame waits until its own frame is valid`, async () => {
    for (const valid of [true, false]) {
      const f = mailbox()
      const validation = Promise.withResolvers<null>()
      f.device.validation = validation.promise
      const ticket = f.submit()
      f.device.validation = Promise.resolve(null)
      const before = early ? f.commit(ticket) : undefined
      f.submit()
      const newest = f.submit()
      const ack = before ?? f.commit(ticket)
      await settle()
      expect(ack).toEqual([])
      expect(f.call({ ...key, type: ServiceMessageType.gpuAbandon, ticket: newest })).toEqual([
        true,
      ])
      if (valid) validation.resolve(null)
      else validation.reject(new Error("device refused the copy"))
      await settle()
      f.display.tick()
      expect(ack).toEqual([valid])
      expect(f.visible.transfers).toEqual(valid ? [f.bitmaps[0]!] : [])
    }
  })
}

test("mailbox remembers every ticket and refuses frames until their commits arrive", async () => {
  const f = mailbox()
  const tickets: number[] = []
  while (tickets.length < FAR_OVER_LIMIT && f.surfaces.acquire(f.main).status === 1) {
    tickets.push(f.surfaces.present(f.main).ticket)
    await settle()
    expect(f.read()).toEqual([])
  }
  expect(tickets).toHaveLength(MAILBOX_LIMIT)
  expect(f.surfaces.acquire(f.main)).toMatchObject({ status: 3, texture: null })
  expect(f.commit(tickets[0]!)).toEqual([true])
  expect(f.surfaces.acquire(f.main)).toMatchObject({ status: 3, texture: null })
  expect(f.read()).toEqual([])
  expect(f.commit(tickets[1]!)).toEqual([true])
  expect(f.read()).toEqual([credited])
  tickets.push(f.submit())
  for (const ticket of tickets.slice(2, -1)) expect(f.commit(ticket)).toEqual([true])
  const newest = f.commit(tickets.at(-1)!)
  await settle()
  f.display.tick()
  expect(newest).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps.at(-1)!])
  expect(f.read()).toHaveLength(tickets.length - 1)
})

test("mailbox bounds the validations it waits for, and says when there is room again", async () => {
  const f = mailbox()
  const validation = Promise.withResolvers<null>()
  f.device.validation = validation.promise
  let frames = 0
  for (; frames < FAR_OVER_LIMIT && f.surfaces.acquire(f.main).status === 1; frames++)
    f.commit(f.surfaces.present(f.main).ticket)
  expect(frames).toBe(MAILBOX_LIMIT)
  expect(f.read()).toEqual([])
  validation.resolve(null)
  await settle()
  expect(f.read()).toHaveLength(frames - 1)
  expect(f.surfaces.acquire(f.main).status).toBe(1)
})

const abandoned = (f: ReturnType<typeof fixture>, ticket: number) =>
  f.call({ ...key, type: ServiceMessageType.gpuAbandon, ticket })

/** Fills a surface whose compositor commits nothing, and takes every frame that is let in. */
async function full(f: ReturnType<typeof fixture>) {
  const tickets: number[] = []
  while (tickets.length < MAILBOX_LIMIT) tickets.push(f.submit())
  await settle()
  expect(f.surfaces.acquire(f.main).status).toBe(3)
  expect(f.read()).toEqual([])
  return tickets
}

const orders: Readonly<Record<string, (tickets: number[]) => number[]>> = {
  "oldest first": (tickets) => tickets,
  "newest first": (tickets) => tickets.toReversed(),
  "the held frames first": (tickets) => [tickets.at(-1)!].concat(tickets.slice(0, -1)),
}
for (const [order, sorted] of Object.entries(orders))
  for (const [act, finish] of Object.entries({
    commit: (f: ReturnType<typeof fixture>, ticket: number) => f.commit(ticket),
    abandon: abandoned,
  }))
    test(`each credit makes room for exactly one frame: ${act}, ${order}`, async () => {
      const f = mailbox()
      let owed = MAILBOX_LIMIT
      for (const ticket of sorted(await full(f))) {
        finish(f, ticket)
        f.display.tick()
        owed -= f.read().length
        for (; owed < MAILBOX_LIMIT; owed++) f.submit()
        expect(f.surfaces.acquire(f.main).status).toBe(3)
        await settle()
        expect(f.read()).toEqual([])
      }
    })

for (const newest of ["is abandoned", "fails validation"]) {
  test(`paused commits catch up one at a time without a tick after the newest frame ${newest}`, async () => {
    const f = mailbox()
    const tickets: number[] = []
    while (tickets.length < MAILBOX_LIMIT - 1) tickets.push(f.submit())
    if (newest === "fails validation")
      f.device.validation = Promise.reject(new Error("device refused the copy"))
    const last = f.submit()
    await settle()
    if (newest === "is abandoned") expect(abandoned(f, last)).toEqual([true])
    expect(f.read().at(-1)).toEqual(credited)
    f.device.validation = Promise.resolve(null)
    // The compositor commits the next frame only after this one's answer.
    for (const ticket of tickets) expect(f.commit(ticket)).toEqual([true])
    expect(f.read()).toHaveLength(tickets.length - 1)
    const next = f.commit(f.submit())
    await settle()
    f.display.tick()
    expect(next).toEqual([true])
    expect(f.visible.transfers).toEqual([f.bitmaps.at(-1)!])
  })
}

test("a validation that never settles ends with the next configuration", async () => {
  const f = mailbox()
  f.device.validation = new Promise<null>(() => {})
  const stuck = f.submit()
  const waiting = f.commit(stuck)
  f.device.validation = Promise.resolve(null)
  const tickets: number[] = []
  while (tickets.length < MAILBOX_LIMIT - 1) tickets.push(f.submit())
  await settle()
  f.display.tick()
  expect(waiting).toEqual([])
  expect(f.surfaces.acquire(f.main).status).toBe(3)
  f.configure(f.main, 16, PresentMode.mailbox)
  expect(waiting).toEqual([false])
  expect(f.read()).toHaveLength(MAILBOX_LIMIT)
  for (const ticket of tickets) expect(f.commit(ticket)).toEqual([false])
  const ack = f.commit(f.submit())
  await settle()
  f.display.tick()
  expect(ack).toEqual([true])
})

test("an abandoned frame is done once its validation is through", async () => {
  const f = mailbox()
  const ticket = f.submit()
  expect(f.call({ ...key, type: ServiceMessageType.gpuAbandon, ticket })).toEqual([true])
  expect(f.commit(ticket)).toEqual([false])
  expect(f.read()).toEqual([])
  await settle()
  expect(f.read()).toEqual([credited])
})

for (const mode of [PresentMode.fifo, PresentMode.mailbox]) {
  test(`cancelling a shown direct ${mode} frame leaves it with one credit`, async () => {
    let credits = 0
    const slot = new FrameSlot(
      mode,
      () => true,
      () => credits++,
      () => {},
    )
    slot.stage(NO_PRESENT_TICKET, { publish() {}, discard() {} }, Promise.resolve([null]))
    slot.onFrameTick()
    slot.cancel()
    await settle()
    expect(credits).toBe(1)
  })
}

test("a replaced frame that turns out invalid is no failed presentation", async () => {
  const f = mailbox()
  f.device.validation = Promise.reject(new Error("device refused the copy"))
  f.submit()
  const replaced = f.submit()
  f.device.validation = Promise.resolve(null)
  f.submit()
  await settle()
  expect(f.commit(replaced)).toEqual([true])
  expect(f.read().map((reply) => reply.name)).toEqual([
    "present-failed",
    "frame-credit",
    "frame-credit",
  ])
})

test("reconfiguring returns the credit of every unfinished frame once", async () => {
  const f = mailbox()
  const tickets = [f.submit(), f.submit(), f.submit(), f.submit()]
  await settle()
  expect(f.commit(tickets[1]!)).toEqual([true])
  expect(f.read()).toEqual([credited])
  f.configure(f.main, 16, PresentMode.mailbox)
  expect(f.read()).toEqual([credited, credited, credited])
  for (const ticket of tickets) expect(f.commit(ticket)).toEqual([false])
  expect(f.read()).toEqual([])
})

test("mailbox keeps the waiting frame until the newer one is valid", async () => {
  const f = mailbox()
  const first = f.commit(f.submit())
  await settle()
  const validation = Promise.withResolvers<null>()
  f.device.validation = validation.promise
  const second = f.commit(f.submit())
  await settle()
  expect(f.bitmaps[0]!.closes).toBe(0)
  validation.reject(new Error("device refused the copy"))
  await settle()
  expect(second).toEqual([false])
  f.display.tick()
  expect(first).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps[0]!])
})

test("abandoning either mailbox frame leaves the other", async () => {
  const f = mailbox()
  const abandon = (ticket: number) =>
    f.call({ ...key, type: ServiceMessageType.gpuAbandon, ticket })
  const first = f.submit()
  const second = f.submit()
  const third = f.submit()
  expect(abandon(second)).toEqual([true])
  expect(abandon(second)).toEqual([false])
  expect(abandon(first)).toEqual([true])
  await settle()
  const ack = f.commit(third)
  f.display.tick()
  expect(ack).toEqual([true])
  expect(f.visible.transfers).toEqual([f.bitmaps[2]!])
})

test("reconfiguring drops both mailbox frames and credits each", async () => {
  const f = mailbox()
  const first = f.commit(f.submit())
  f.submit()
  f.read()
  f.configure(f.main, 16, PresentMode.mailbox)
  expect(first).toEqual([false])
  expect(f.read()).toEqual([credited, credited])
  expect(f.bitmaps.map((bitmap) => bitmap.closes)).toEqual([1, 1])
  expect(f.display.snapshot().stagedPixelBytes).toBe(0)
})

test("a direct mailbox frame replaces the waiting one at once", async () => {
  const discarded: number[] = []
  const shown: number[] = []
  let credits = 0
  const slot = new FrameSlot(
    PresentMode.mailbox,
    () => true,
    () => credits++,
    () => {},
  )
  const bitmap = (id: number) => ({
    publish: () => void shown.push(id),
    discard: () => void discarded.push(id),
  })
  slot.stage(NO_PRESENT_TICKET, bitmap(1), Promise.resolve([null]))
  slot.stage(NO_PRESENT_TICKET, bitmap(2), Promise.resolve([null]))
  expect(slot.available).toBe(true)
  slot.onFrameTick()
  slot.onFrameTick()
  expect(credits).toBe(0)
  await settle()
  expect({ shown, discarded, credits }).toEqual({ shown: [2], discarded: [1], credits: 2 })
})

test("fifo refuses a surface that is too large before it looks at the format", () => {
  const f = fixture()
  const configure = (format: string, presentMode: PresentMode) => () =>
    f.surfaces.configure(f.main, {
      width: 4096,
      height: 4096,
      device: f.device,
      format,
      alphaMode: "opaque",
      viewFormats: [],
      usage: 16,
      presentMode,
    })
  expect(configure("r8unorm", PresentMode.fifo)).toThrow(GpuResourceError)
})

test("mailbox counts the image that stays on screen until its first frame", async () => {
  const f = fixture()
  const configure = (height: number) => () =>
    f.surfaces.configure(f.main, {
      width: 4096,
      height,
      device: f.device,
      format: "rgba16float",
      alphaMode: "opaque",
      viewFormats: [],
      usage: 16,
      presentMode: PresentMode.mailbox,
    })
  expect(configure(1600)).not.toThrow()
  const shown = new Bitmap()
  f.display.presentBitmap(1, shown as unknown as ImageBitmap, 4096, 4096)
  expect(configure(1600)).toThrow("Surface image limit")
  expect(configure(1500)).not.toThrow()
})

test("mailbox counts its extra frame against the surface image limit", () => {
  const f = fixture()
  const configure = (format: string, presentMode: PresentMode) => () =>
    f.surfaces.configure(f.main, {
      width: 3840,
      height: 2160,
      device: f.device,
      format,
      alphaMode: "opaque",
      viewFormats: [],
      usage: 16,
      presentMode,
    })
  expect(configure("bgra8unorm", PresentMode.mailbox)).not.toThrow()
  expect(configure("rgba16float", PresentMode.fifo)).not.toThrow()
  expect(configure("rgba16float", PresentMode.mailbox)).toThrow("Surface image limit")
})
