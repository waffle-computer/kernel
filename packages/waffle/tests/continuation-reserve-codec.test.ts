import { expect, test } from "bun:test"
import { RUNTIME_FD_BASE } from "../core/fd-numbering.js"
import { RIGHT_FD_READ, RIGHT_FD_READDIR } from "../core/rights.js"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"
import { createWorkerPipeCodec } from "../proc/worker-pipes.js"
import { splitSpawnResources } from "../proc/owner/attachment.js"
import { exportExactSpawnBindings } from "../proc/owner/exact-bindings.js"
import { OWNER_BODY_MAX_BYTES } from "../proc/owner/lane.js"
import { decodeOwnerRequestFrame, OwnerRequestKind } from "../proc/owner/request-codec.js"
import { decodeThreadedReserve, encodeThreadedReserve } from "../proc/owner/continuation/sources.js"
import { ProcessErrno } from "../proc/types.js"
import { continuationBody } from "./fixtures/continuation-owner.js"
import { openLane } from "./fixtures/relay-lane-ops.js"
import { withRelayLanes, TEST_CAP_MS } from "./fixtures/relay-lanes.js"

function aliases(count: number) {
  const bindings = Array.from({ length: count }, (_, fd) => ({
    fd,
    reference: 0,
    sourceSlot: { fd, incarnation: fd + 1 },
    rightsBase: RIGHT_FD_READ,
    rightsInheriting: 0n,
  }))
  return { ...continuationBody, bindings, resources: [{ kind: "plain-attached" as const }] }
}

function decoded(bytes: Uint8Array) {
  const frame = decodeOwnerRequestFrame(bytes)
  if (frame.kind !== OwnerRequestKind.THREADED_RESERVE) throw new Error("wrong reserve opcode")
  return decodeThreadedReserve(frame.bytes, frame.length)
}

test("one attachment and eight bytes per alias, including the last guest slot", () => {
  const first = encodeThreadedReserve(aliases(1)).length
  for (const count of [1, 2, RUNTIME_FD_BASE]) {
    const request = aliases(count)
    const bytes = encodeThreadedReserve(request)
    expect(bytes.length).toBe(first + (count - 1) * 8)
    const body = decoded(bytes)
    expect(body.resources).toEqual(request.resources)
    expect(body.bindings.map((b) => b.sourceSlot)).toEqual(
      request.bindings.map((b) => b.sourceSlot),
    )
    expect(body.bindings.every((b) => b.reference === 0 && b.rightsBase === 0n)).toBe(true)
  }
})

test("the compact reserve still enforces the owner body limit before publishing", () => {
  const request = aliases(RUNTIME_FD_BASE)
  const bytes = encodeThreadedReserve({ ...request, argv: [""] }).length
  const padded = (delta: number) =>
    encodeThreadedReserve({ ...request, argv: ["x".repeat(OWNER_BODY_MAX_BYTES - bytes + delta)] })
  for (const delta of [-1, 0]) {
    const encoded = padded(delta)
    expect(encoded.length).toBe(OWNER_BODY_MAX_BYTES + delta)
    expect(decoded(encoded).bindings).toHaveLength(RUNTIME_FD_BASE)
  }
  expect(() => padded(1)).toThrow(expect.objectContaining({ errno: ProcessErrno.TOOBIG }))
})

test("bad group counts, truncated slots and ambiguous attachment references are refused", () => {
  const request = aliases(2)
  const first = request.bindings[0]!
  const bad = expect.objectContaining({ errno: ProcessErrno.INVAL })
  const bytes = encodeThreadedReserve(request)
  // Version and kind, group count, alias count, then pairs of u32s.
  for (const [at, value] of [
    [2, 2],
    [6, 0],
    [6, 0xffffffff],
    [10, RUNTIME_FD_BASE],
    [14, 0],
    [18, 0],
  ] as const) {
    const changed = bytes.slice()
    new DataView(changed.buffer).setUint32(at, value, true)
    expect(() => decoded(changed)).toThrow(bad)
  }
  expect(() => decoded(bytes.slice(0, 25))).toThrow(bad)
  for (const bindings of [
    [],
    [first, first],
    [{ ...first, reference: 1 }],
    [{ ...first, fd: 1 }],
    [{ ...first, sourceSlot: { fd: 0, incarnation: 0 } }],
  ]) {
    expect(() => encodeThreadedReserve({ ...request, bindings })).toThrow(bad)
  }
})

test(
  "a real worker export groups directory aliases and skips all files and page-served pipes",
  () =>
    withRelayLanes(async (lanes) => {
      const { a } = lanes
      const descriptors = a.wasi.descriptors
      const codec = createRuntimeTerminalCodec({
        descriptors,
        fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(a.fs) }),
      })
      const snapshot = () => {
        const { bindings, resources } = exportExactSpawnBindings(descriptors, undefined, codec, 1, {
          forkSnapshot: true,
          dropCloexec: false,
        })
        const split = splitSpawnResources(resources, undefined)
        return encodeThreadedReserve({
          ...continuationBody,
          bindings,
          resources: split.resources,
          launchData: split.launchData,
        })
      }
      const independent = openLane(a, ".", { rights: RIGHT_FD_READDIR })
      expect(independent.errno).toBe(0)
      const baseline = snapshot()
      const pipe = lanes.pipe()
      const open = a.fs.preopen("/")
      a.fs.writeFile("/plain", new Uint8Array())
      const resolved = a.fs.resolve(open, "plain", true)
      if (typeof resolved === "number" || !resolved.node) throw new Error("missing file")
      const handle = resolved.node
      a.fs.retain(handle, { access: "read" })
      const file = descriptors.open(
        { kind: "file", handle, append: false },
        RIGHT_FD_READ,
        0n,
        () => a.fs.release(handle),
      )
      const count = descriptors.snapshotAll().length
      const extra = RUNTIME_FD_BASE - count
      for (let i = 1; i <= extra; i++) {
        expect(descriptors.dupTo(file, count + i - 1, i <= 2000)).toBe(count + i - 1)
        if (i === 2000) expect(snapshot()).toEqual(baseline)
      }
      expect(descriptors.snapshotAll()).toHaveLength(RUNTIME_FD_BASE)
      expect(snapshot()).toEqual(baseline)
      expect(
        decoded(baseline).bindings.some((b) => b.fd === pipe.read || b.fd === pipe.write),
      ).toBeFalse()
      const last = RUNTIME_FD_BASE - 1
      expect(descriptors.dupTo(3, last, true)).toBe(last)
      const duplicate = snapshot()
      expect(duplicate.length).toBe(baseline.length + 8)
      const body = decoded(duplicate)
      const directory = body.bindings.find((b) => b.fd === 3)!
      const second = body.bindings.find((b) => b.fd === independent.fd)!
      expect(second.reference).not.toBe(directory.reference)
      expect(body.resources[second.reference]).toMatchObject({ kind: "vfs", resource: "directory" })
      expect(body.bindings.find((b) => b.fd === last)?.reference).toBe(directory.reference)
      expect(body.resources[directory.reference]).toMatchObject({
        kind: "vfs",
        resource: "directory",
      })
    }),
  TEST_CAP_MS,
)
