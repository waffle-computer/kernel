import { expect, test } from "bun:test"
import { DiagnosticDeadline, DIAGNOSTIC_STALL_TIMEOUT_MS } from "../core/control/diagnostic.js"
import {
  allocateOwnerRequestArea,
  OwnerLaneView,
  OWNER_DOORBELL_BYTES,
} from "../proc/owner/lane.js"
import { diagnosticFrame, terminalDiagnostic } from "../proc/owner/tty/codec.js"
import {
  OwnerRequestKind,
  REQUEST_VERSION,
  decodeOwnerRequestFrame,
} from "../proc/owner/request-codec.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { SlotKind } from "../vfs/kernel/slot-table.js"
import { ContextLaneCharges, FilesystemBuffers } from "../browser/shared-fs-lanes.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const slot = {
  kind: SlotKind.TTY,
  descId: 6,
  slotIncarnation: 9,
  generation: 2,
  endpointId: 13,
  cloexec: false,
  nonBlock: false,
  datagram: false,
  access: 2,
  append: false,
}
const payload = Uint8Array.of(65, 66)
test("the private diagnostic codec round trips its identity and payload", () => {
  const frame = diagnosticFrame(slot, payload)
  expect(frame[0]).toBe(REQUEST_VERSION)
  expect(frame[1]).toBe(OwnerRequestKind.TTY_DIAGNOSTIC)
  expect(decodeOwnerRequestFrame(frame)).toEqual({
    kind: OwnerRequestKind.TTY_DIAGNOSTIC,
    endpointId: slot.endpointId,
    slotIncarnation: slot.slotIncarnation,
    descId: slot.descId,
    generation: slot.generation,
    bytes: payload,
  })
})
test("diagnostic frames reject invalid identities and malformed byte spans", () => {
  for (const bad of [{ descId: 0 }, { slotIncarnation: 0 }, { endpointId: 0 }]) {
    expect(() => decodeOwnerRequestFrame(diagnosticFrame({ ...slot, ...bad }, payload))).toThrow()
  }
  const frame = diagnosticFrame(slot, payload)
  expect(() => decodeOwnerRequestFrame(frame.slice(0, -1))).toThrow()
  expect(() => decodeOwnerRequestFrame(Uint8Array.from(Array.from(frame).concat(0)))).toThrow()
  expect(() => decodeOwnerRequestFrame(diagnosticFrame(slot, new Uint8Array()))).toThrow()
})

test.each(["pending", "claimed", "done", "invalid", "revoked"])(
  "owner reply at diagnostic expiry is %s",
  (race) => {
    const area = allocateOwnerRequestArea()
    const owner = {
      ...area,
      doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
      fault: new SharedArrayBuffer(4),
      attachments: { postMessage() {} },
    }
    const read = new OwnerLaneView(area)
    let attached = true
    let claimed = 0
    const deadline = new DiagnosticDeadline(
      () => true,
      () => {
        if (!read.pending()) return 0
        if (race === "revoked") {
          attached = false
          return 0
        }
        if (race === "pending") return DIAGNOSTIC_STALL_TIMEOUT_MS
        const request = read.claim()!
        claimed++
        if (race === "done" || race === "invalid")
          read.complete(request.id, race === "done" ? 2 : 99)
        return DIAGNOSTIC_STALL_TIMEOUT_MS
      },
    )
    const offer = terminalDiagnostic(
      owner,
      createWorkerProcessTransport(),
      undefined,
      deadline,
      () => attached,
    )
    if (race === "done") {
      expect(offer(slot, payload)).toBe(2)
      expect(deadline.unresolved).toBeUndefined()
    } else {
      expect(() => offer(slot, payload)).toThrow()
      expect(deadline.unresolved).toBeDefined()
      expect(deadline.uncertain).toBe(claimed ? 2 : 0)
      if (attached) expect(() => offer(slot, payload)).toThrow()
    }
    expect(read.pending()).toBeUndefined()
    expect(claimed).toBeLessThanOrEqual(1)
  },
)

function charge() {
  const events: string[] = []
  return {
    events,
    charged: true,
    deferred: false,
    pooled: false,
    idle() {
      events.push("idle")
      return false
    },
    reclaim() {
      events.push("reclaim")
      return false
    },
    release() {
      events.push("release")
    },
    expose() {
      events.push("expose")
    },
    defer() {
      events.push("defer")
    },
    undefer() {
      events.push("undefer")
    },
    unproven() {
      events.push("debt")
    },
  }
}
for (const proof of ["settled", "unproven", "exposed", "rollback"]) {
  test("slot charge joins both registered images and kernel on " + proof, () => {
    const charges = new ContextLaneCharges()
    const identity = createTestVfsIdentity()
    const context = identity.contextKey
    const slotCharge = charge(),
      lane = charge(),
      cell = charge()
    charges.record(identity, lane, { charge: slotCharge, cells: [cell] })
    const main = charges.retainSlots(context)
    const secondary = charges.retainSlots(context)
    main(true)
    if (proof === "exposed") charges.expose(context)
    if (proof === "rollback") secondary(true)
    let kernel = () => {}
    charges.settleRelease(context, true, new FilesystemBuffers(undefined, false), (_, release) => {
      kernel = release
    })
    expect(slotCharge.events).not.toContain("release")
    kernel()
    expect(lane.events).toContain(proof === "exposed" ? "undefer" : "release")
    if (proof !== "rollback") {
      expect(slotCharge.events).not.toContain("release")
      expect(slotCharge.events).not.toContain("undefer")
      expect(cell.events).not.toContain("release")
      expect(cell.events).not.toContain("undefer")
      secondary(proof !== "unproven")
    }
    if (proof === "exposed") {
      expect(slotCharge.events.slice(-2)).toEqual(["expose", "undefer"])
      expect(cell.events.slice(-2)).toEqual(["undefer", "release"])
      return
    }
    expect(slotCharge.events.at(-1)).toBe(proof === "unproven" ? "debt" : "release")
    expect(cell.events.at(-1)).toBe(proof === "unproven" ? "debt" : "release")
  })
}
