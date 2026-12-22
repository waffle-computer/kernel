import { expect, test } from "bun:test"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.ts"
import { WireReader, wireObject, type WireObject } from "../browser/gpu/codec.ts"
import { gpuStream } from "../browser/gpu/generated/tables.ts"
import type { ReplayTables } from "../tooling/gpu-stream-model.ts"
import { PayloadDirectory } from "../browser/gpu/payload.ts"
import { ServiceCredit } from "../browser/gpu/protocol.ts"
import type { SurfaceTarget } from "../browser/gpu/replay.ts"
import { GpuConnection } from "../browser/gpu/scheduler.ts"
import {
  command,
  drain,
  handle,
  openDevice,
  ring,
  RecordingTarget,
  ROOT,
  send,
} from "./fixtures/gpu/core-fixture.ts"
import { serviceAccess } from "./fixtures/gpu/service-access.js"

const tables: ReplayTables = gpuStream
function queryResultLayout() {
  const layout = tables.completions.find((entry) => entry.name === "query-result")
  if (!layout) throw new Error("Missing query-result completion")
  return layout
}
const QUERY_RESULT = queryResultLayout()
const SURFACE = handle(4)
const TOKEN = 9

function c(type: string, name: string): number {
  const value = tables.enums[type]?.[name]
  if (value === undefined) throw new Error(`Missing ${type}.${name}`)
  return value
}

function setup(preferred: unknown) {
  const target = new RecordingTarget()
  const root = Object.assign(target.root, { getPreferredCanvasFormat: () => preferred })
  const surface = { tag: "surface-reference" }
  const surfaces: SurfaceTarget = {
    create: () => surface,
    configure: () => {},
    acquire: () => ({ kind: "ready", texture: null, status: 0 }),
    present: () => ({ status: 0, ticket: 0 }),
    unconfigure: () => {},
    release: () => {},
  }
  const backing = new SharedArrayBuffer(gpuPayloadLayout.byteLength)
  const commands = ring(65536)
  const replies = ring(65536, 16)
  const connection = new GpuConnection(commands, replies, { root, surfaces }, new ServiceCredit(), {
    access: serviceAccess(),
    arena: new Uint8Array(backing),
  })
  const directory = new PayloadDirectory(backing)
  return { connection, commands, replies, directory }
}

async function opened(preferred: unknown) {
  const rig = setup(preferred)
  await openDevice(rig.connection)
  drain(rig.replies)
  send(
    rig.connection,
    command("instance.create_surface", {
      result: SURFACE,
      receiver: ROOT,
      descriptor: { next_in_chain: [{ sType: 4096, value: { surface_id: 7 } }], label: "" },
    }),
  )
  return rig
}

function queryCapabilities(rig: ReturnType<typeof setup>, adapter = handle(2)) {
  send(
    rig.connection,
    command("surface.get_capabilities", { token: TOKEN, receiver: SURFACE, adapter }),
  )
  const records = drain(rig.replies)
  expect(records).toHaveLength(1)
  const bytes = records[0]!
  const view = new DataView(bytes.buffer)
  expect(view.getUint16(0, true)).toBe(QUERY_RESULT.kind)
  expect(view.getUint32(8, true)).toBe(TOKEN)
  return {
    status: view.getInt32(12, true),
    fields: new WireReader(bytes, 16).fields(QUERY_RESULT.fields),
  }
}

function decoded(rig: ReturnType<typeof setup>, fields: WireObject): WireObject {
  const payload = wireObject(fields.payload)
  const output = new Uint8Array(Number(fields.length))
  const identity = { id: Number(payload.id), generation: Number(payload.generation) }
  const status = rig.directory.copyOnce(
    identity,
    output,
    () => rig.commands.terminal()?.reason,
    () => 0,
  )
  expect(status).toBe(0)
  return wireObject(new WireReader(output).type(`struct.query_${Number(fields.opcode)}`))
}

const presentationUsages = BigInt(
  c("bitflag.texture_usage", "copy_src") |
    c("bitflag.texture_usage", "copy_dst") |
    c("bitflag.texture_usage", "texture_binding") |
    c("bitflag.texture_usage", "render_attachment"),
)

for (const [preferred, order] of [
  ["bgra8unorm", ["BGRA8_unorm", "RGBA8_unorm", "RGBA16_float"]],
  ["rgba8unorm", ["RGBA8_unorm", "BGRA8_unorm", "RGBA16_float"]],
] as const)
  test(`capabilities lead with the browser's preferred ${preferred} canvas format`, async () => {
    const rig = await opened(preferred)
    try {
      const reply = queryCapabilities(rig)
      expect(reply.status).toBe(0)
      expect(decoded(rig, reply.fields)).toEqual({
        returned: c("enum.status", "success"),
        capabilities: {
          next_in_chain: [],
          usages: presentationUsages,
          formats: order.map((name) => c("enum.texture_format", name)),
          present_modes: [c("enum.present_mode", "fifo"), c("enum.present_mode", "mailbox")],
          alpha_modes: [
            c("enum.composite_alpha_mode", "opaque"),
            c("enum.composite_alpha_mode", "premultiplied"),
          ],
        },
      })
      expect(rig.connection.state.kind).toBe("ready")
    } finally {
      rig.connection.close()
    }
  })

test("a preferred format the bridge cannot present fails only the query", async () => {
  const rig = await opened("r8unorm")
  try {
    const reply = queryCapabilities(rig)
    expect(reply.status).toBeLessThan(0)
    expect(reply.fields.payload).toBeNull()
    expect(rig.connection.state.kind).toBe("ready")
  } finally {
    rig.connection.close()
  }
})

test("an adapter argument naming another object kind is a protocol error", async () => {
  const rig = await opened("bgra8unorm")
  try {
    send(
      rig.connection,
      command("surface.get_capabilities", { token: TOKEN, receiver: SURFACE, adapter: handle(3) }),
    )
    expect(rig.connection.state.kind).toBe("terminal")
  } finally {
    rig.connection.close()
  }
})
