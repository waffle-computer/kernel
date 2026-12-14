import { afterEach, expect, test } from "bun:test"
import { GpuBindings } from "../browser/display/gpu-bindings.js"
import type { DisplaySurface } from "../browser/display/owner.js"
import { DisplaySurfaces } from "../browser/display/surfaces.js"
import { ServiceMessageType, type GpuBindingRequest } from "../browser/display/service-protocol.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import { FrameSlot } from "../browser/gpu/frame-slot.js"
import { GpuSurfaces, type SurfaceConnection } from "../browser/gpu/surfaces.js"
import { GpuConnection } from "../browser/gpu/scheduler.js"
import { GpuCallError, NO_PRESENT_TICKET, ServiceCredit } from "../browser/gpu/protocol.js"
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
  const configure = (ref: object, width = 16) =>
    surfaces.configure(ref, {
      width,
      height: 8,
      device,
      format: "rgba8unorm",
      alphaMode: "opaque",
      viewFormats: [],
      usage: 16,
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
