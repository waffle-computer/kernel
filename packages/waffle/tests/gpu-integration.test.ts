import { serviceAccess } from "./fixtures/gpu/service-access.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import { afterEach, expect, test } from "bun:test"
import { RecordRing } from "../browser/gpu/ring.js"
import { createDisplayOwner } from "../browser/display/owner.js"
import { GpuService } from "../browser/gpu/service.js"
import { GPU_CONNECTION_LIMIT, GPU_ERRNO } from "../browser/gpu/protocol.js"
import { OpenStatus, type GraphicsOpen } from "../browser/display/protocol.js"
import { command, deferred, handle, ROOT, settle } from "./fixtures/gpu/core-fixture.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
function openRecord(id = 1): GraphicsOpen {
  return {
    id,
    control: new SharedArrayBuffer(64),
    commands: new SharedArrayBuffer(64 + 4096),
    replies: new SharedArrayBuffer(64 + 4096),
    arena: new SharedArrayBuffer(gpuPayloadLayout.byteLength),
  }
}
test("display-only creates no worker; constructor failure settles pending open", async () => {
  let creates = 0
  const owner = createDisplayOwner(() => {}, {
    worker: () => {
      creates++
      throw new Error("constructor failed")
    },
  })
  cleanups.push(() => owner.dispose())
  const grant = owner.grant()
  expect(creates).toBe(0)
  const open = openRecord()
  grant.open(open)
  await grant.retired()
  expect(creates).toBe(1)
  expect(Atomics.load(new Int32Array(open.control), 0)).toBe(-64)
  expect(new RecordRing(open.commands, 8).terminal()).toMatchObject({ reason: 5 })
})
test("initial service post failure terminates the failed worker before replacement", async () => {
  let stops = 0,
    creates = 0
  const originalRaf = globalThis.requestAnimationFrame,
    originalCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  cleanups.push(() => {
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancel
  })
  const owner = createDisplayOwner(() => {}, {
    worker: () => {
      creates++
      return {
        postMessage() {
          throw new Error("post failed")
        },
        terminate() {
          stops++
        },
      } as unknown as Worker
    },
  })
  cleanups.push(() => owner.dispose())
  for (let turn = 0; turn < 2; turn++) {
    const grant = owner.grant(),
      open = openRecord()
    grant.open(open)
    await grant.retired()
    expect(Atomics.load(new Int32Array(open.control), 0)).toBe(-64)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stops).toBe(turn + 1)
  }
  expect(creates).toBe(2)
})
test("service revocation terminalizes held adapter work and cannot resurrect", async () => {
  let resolve!: (adapter: object) => void
  const service = new GpuService(() => {}, {
    access: serviceAccess(),
    root: {
      requestAdapter: () =>
        new Promise<object>((yes) => {
          resolve = yes
        }),
    },
  })
  cleanups.push(() => service.dispose())
  const open = openRecord()
  service.receive({ type: "open", grant: 1, open, surfaces: [] })
  const ring = new RecordRing(open.commands, 8),
    writer = ring.tryAcquireWriter()
  if (writer.kind !== "acquired") throw new Error("Missing writer")
  writer.writer.tryWrite(
    command("instance.request_adapter", {
      result: handle(2),
      token: 1,
      receiver: ROOT,
      options: null,
    }),
  )
  writer.writer.release()
  await Bun.sleep(20)
  service.receive({ type: "revoke", grant: 1 })
  resolve({
    requestDevice() {
      throw new Error("late adapter used")
    },
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(service.snapshot()).toMatchObject({ connections: 0, heapBytes: 0 })
  expect(new RecordRing(open.replies, 16).terminal()).toMatchObject({ reason: 4 })
})

test("service setup failure settles open controls and only the offending connection", () => {
  const service = new GpuService(() => {}, { access: serviceAccess(), root: {} })
  cleanups.push(() => service.dispose())
  const invalid = openRecord()
  service.receive({ type: "open", grant: 1, open: invalid, surfaces: [{ id: 999 }] })
  expect(Atomics.load(new Int32Array(invalid.control), 0)).toBe(-64)
  const valid = openRecord(2)
  service.receive({ type: "open", grant: 2, open: valid, surfaces: [] })
  expect(Atomics.load(new Int32Array(valid.control), 0)).toBe(1)
  expect(service.snapshot().connections).toBe(1)
})

for (const [opener, grant] of [
  ["the same grant", 1],
  ["another grant", 2],
] as const)
  test(`${opener} can open at the limit right after a close, before the next service turn`, () => {
    const replies: unknown[] = []
    const service = new GpuService((message) => replies.push(message), {
      access: serviceAccess(),
      root: {},
    })
    cleanups.push(() => service.dispose())
    for (let id = 1; id <= GPU_CONNECTION_LIMIT; id++)
      expect(service.admitOpen(1, openRecord(id), [])).toBe(true)
    const refused = openRecord(GPU_CONNECTION_LIMIT + 1)
    expect(service.admitOpen(grant, refused, [])).toBe(false)
    expect(Atomics.load(new Int32Array(refused.control), 0)).toBe(GPU_ERRNO.resource)
    service.closeConnection(1, 1)
    const next = openRecord(GPU_CONNECTION_LIMIT + 2)
    expect(service.admitOpen(grant, next, [])).toBe(true)
    expect(Atomics.load(new Int32Array(next.control), 0)).toBe(OpenStatus.open)
    expect(replies).toEqual([{ type: "closed", grant: 1, id: 1 }])
    expect(service.snapshot()).toMatchObject({
      connections: GPU_CONNECTION_LIMIT,
      cleanupFailures: 0,
    })
  })

test("revoke settles an open before worker construction, and grant disposal is idempotent", async () => {
  let creates = 0
  const owner = createDisplayOwner(() => {}, {
    worker: () => {
      creates++
      throw new Error("must not activate")
    },
  })
  cleanups.push(() => owner.dispose())
  const grant = owner.grant()
  grant.dispose()
  grant.dispose()
  await grant.retired()
  expect(creates).toBe(0)
})

async function nativeServiceReply(open: GraphicsOpen): Promise<void> {
  const replies = new RecordRing(open.replies, 16)
  const scratch = new Uint8Array(4096)
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const result = replies.readInto(scratch)
    if (result.kind === "record") return
    if (result.kind === "terminal") throw new Error("Native service setup terminated")
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("Native service setup reply missing")
}

async function trackedNativeDevice(destroy: () => unknown = () => undefined) {
  const lost = deferred<unknown>()
  const destroyed = deferred<void>()
  let destroyCalls = 0
  const device = {
    lost: lost.promise,
    addEventListener() {},
    removeEventListener() {},
    destroy() {
      expect(this).toBe(device)
      destroyCalls++
      const result = destroy()
      destroyed.resolve()
      return result
    },
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      gpu: {
        async requestAdapter() {
          return {
            async requestDevice() {
              return device
            },
          }
        },
      },
    },
  })
  cleanups.push(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original)
    else Reflect.deleteProperty(globalThis, "navigator")
  })
  const service = new GpuService(() => {}, { access: serviceAccess() })
  cleanups.push(() => service.dispose().catch(() => {}))
  cleanups.push(() => lost.resolve({ reason: "destroyed" }))
  const open = openRecord()
  service.receive({ type: "open", grant: 1, open, surfaces: [] })
  const ring = new RecordRing(open.commands, 8)
  const writer = ring.tryAcquireWriter()
  if (writer.kind !== "acquired") throw new Error("Missing native device writer")
  writer.writer.tryWrite(
    command("instance.request_adapter", {
      result: handle(2),
      token: 1,
      receiver: ROOT,
      options: null,
    }),
  )
  writer.writer.release()
  await nativeServiceReply(open)
  const deviceWriter = ring.tryAcquireWriter()
  if (deviceWriter.kind !== "acquired") throw new Error("Missing request-device writer")
  deviceWriter.writer.tryWrite(
    command("adapter.request_device", {
      result: handle(3),
      token: 2,
      receiver: handle(2),
      descriptor: null,
    }),
  )
  deviceWriter.writer.release()
  await nativeServiceReply(open)
  return { service, ring, device, lost, destroyed, destroyCalls: () => destroyCalls }
}

for (const mode of ["revoke", "guest-destroy"]) {
  test(`native device ownership retires on ${mode} before its loss promise settles`, async () => {
    const rig = await trackedNativeDevice()
    expect(rig.service.snapshot().devicesLive).toBe(1)
    if (mode === "revoke") {
      rig.service.receive({ type: "revoke", grant: 1 })
      await rig.destroyed.promise
    } else {
      const writer = rig.ring.tryAcquireWriter()
      if (writer.kind !== "acquired") throw new Error("Missing destroy writer")
      writer.writer.tryWrite(command("device.destroy", { receiver: handle(3) }))
      writer.writer.release()
      await rig.destroyed.promise
    }
    expect(rig.destroyCalls()).toBe(1)
    expect(rig.service.snapshot().devicesLive).toBe(0)
    rig.lost.resolve({ reason: "destroyed" })
    await settle()
    expect(rig.service.snapshot().devicesLive).toBe(0)
    await rig.service.dispose()
    expect(rig.destroyCalls()).toBe(1)
  })
}

test("native device destruction preserves failures without claiming successful retirement", async () => {
  const failure = new Error("native destroy failure")
  const rig = await trackedNativeDevice(() => {
    throw failure
  })
  expect(() => Reflect.apply(rig.device.destroy, rig.device, [])).toThrow(failure)
  expect(rig.service.snapshot().devicesLive).toBe(1)
  rig.lost.resolve({ reason: "unknown" })
  await settle()
  expect(rig.service.snapshot().devicesLive).toBe(0)
})

test("native device destruction preserves its result and repeated calls", async () => {
  const rig = await trackedNativeDevice(() => false)
  expect(Reflect.apply(rig.device.destroy, rig.device, [])).toBe(false)
  expect(rig.service.snapshot().devicesLive).toBe(1)
  expect(Reflect.apply(rig.device.destroy, rig.device, [])).toBe(false)
  expect(rig.destroyCalls()).toBe(2)
  expect(rig.service.snapshot().devicesLive).toBe(1)
  rig.lost.resolve({ reason: "destroyed", message: "actual native loss" })
  await settle()
  expect(rig.service.snapshot().devicesLive).toBe(0)
})
