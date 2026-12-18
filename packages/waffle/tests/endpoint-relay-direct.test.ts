import { expect, test } from "bun:test"
import wabt from "wabt"
import { ENOTCAPABLE, SUCCESS, EAGAIN } from "../core/control/errno.js"
import type { Stream } from "../core/descriptors.js"
import {
  RIGHT_FD_WRITE,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { withDescriptor } from "../core/wasi/descriptor-call.js"
import { SlotAccess } from "../vfs/kernel/slot-table.js"
import { EndpointIoOp, VfsOpcode, WORD_PIN_DESC_ID } from "../vfs/transport/lane-layout.js"
import type { VfsConnection, VfsIdentity } from "../vfs/runtime-bridge.js"
import { DirectPipeCache } from "../vfs/wasi/direct-pipe-cache.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { attachFork } from "./fixtures/continuation-stage.js"
import { spawnKeeping } from "./fixtures/endpoint-export-harness.js"
import { relayLanePreview1, RelayControl, RelayLaneOp } from "./fixtures/relay-lane-ops.js"
import {
  LANES_ROOT,
  eventually,
  TEST_CAP_MS,
  tryReadA,
  warmPipe,
  withRelayLanes,
  writeText,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

const ROUNDS = 48
/** A synchronous Wasm loop. No port message can run between its first and last byte. */
async function writeLoop() {
  const module = (await wabt()).parseWat(
    "pipe.wat",
    `(module
    (import "env" "memory" (memory 4))
    (import "wasi_snapshot_preview1" "fd_write"
      (func $write (param i32 i32 i32 i32) (result i32)))
    (export "memory" (memory 0))
    (func (export "_start"))
    (func (export "run") (param $fd i32) (param $rounds i32) (result i32)
      (i32.store (i32.const 0) (i32.const 16))
      (i32.store (i32.const 4) (i32.const 1))
      (i32.store8 (i32.const 16) (i32.const 97))
      (loop $again
        (if (call $write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
          (then unreachable))
        (if (i32.ne (i32.load (i32.const 8)) (i32.const 1)) (then unreachable))
        (br_if $again (local.tee $rounds (i32.sub (local.get $rounds) (i32.const 1)))))
      (i32.const 0)))`,
  )
  try {
    return new WebAssembly.Module(new Uint8Array(module.toBinary({}).buffer))
  } finally {
    module.destroy()
  }
}

async function guest(lanes: RelayLanes, client: VfsConnection, module = relayLanePreview1()) {
  const requests: number[] = []
  const lane = createKernelLane({ client, dispose() {} }, module, {
    sibling: true,
    onRequest: (op) => requests.push(op),
  })
  const install = await lane.fs.relayedEndpoints()
  install(lane.wasi.descriptors, {
    wake: lanes.wake,
    checkActive() {},
    interrupted: () => false,
    threaded: true,
  })
  return { lane, relays: () => requests.filter((op) => op === VfsOpcode.ENDPOINT_IO).length }
}

async function verifyLoop(
  lanes: RelayLanes,
  identity: VfsIdentity,
  writer: number,
  reader: number,
) {
  const connection = lanes.sharedFs.connect(identity)
  const { lane, relays } = await guest(lanes, connection, await writeLoop())
  try {
    expect(connection.initialPipeMaps?.some((map) => map.fd === writer)).toBe(true)
    expect(lane.call("run", writer, ROUNDS)).toBe(SUCCESS)
    expect(relays()).toBe(0)
    let received = ""
    await eventually(() => {
      const bytes = tryReadA(lanes.a, reader)
      if (typeof bytes === "string") received += bytes
      return received.length
    }, ROUNDS)
    expect(received).toBe("a".repeat(ROUNDS))
  } finally {
    lane.dispose()
  }
}

test(
  "spawn and continuation fork write directly from the first Wasm call",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity } = lanes
      const { read, write } = lanes.pipe()
      const child = await spawnKeeping(sharedFs, identity, write)
      try {
        await verifyLoop(lanes, child.identity, child.slot, read)
        const fork = await attachFork(sharedFs, identity, LANES_ROOT)
        await verifyLoop(lanes, fork, write, read)
      } finally {
        await child.release()
      }
    })
  },
  TEST_CAP_MS,
)

for (const exact of [true, false]) {
  test(
    `exec maps only final slots for an uninterrupted Wasm loop (exact=${exact})`,
    async () => {
      await withRelayLanes(async (lanes) => {
        const { sharedFs, identity } = lanes
        const { read, write } = lanes.pipe()
        const selection = exact ? { fds: [], streams: [] } : { fds: [write], targets: [9] }
        const exec = await sharedFs.reserveSuccessor(identity, selection)
        try {
          const selected = exact ? lanes.pipe() : { read, write: 9 }
          if (exact) expect(lanes.a.call("fd_close", write)).toBe(SUCCESS)
          await exec.populate()
          await exec.publish()
          await verifyLoop(lanes, exec.identity, selected.write, selected.read)
        } finally {
          await sharedFs.reapProcess(exec.identity)
        }
      })
    },
    TEST_CAP_MS,
  )
}

test(
  "a sibling narrows the grant after validation but before a mapped write",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs, identity } = lanes
      // Keep the coarse WRITE access bit after narrowing so only the validated generation
      // can distinguish the exact right that was removed.
      const remaining = RIGHT_POLL_FD_READWRITE | RIGHT_FD_FILESTAT_SET_SIZE
      const { read, write } = lanes.pipe({ writeBase: RIGHT_FD_WRITE | remaining })
      // The page cannot serve an initial map request during a synchronous call on its own thread.
      await warmPipe(lanes, write)
      const { lane, relays } = await guest(lanes, sharedFs.connectSibling(identity))
      try {
        expect(writeText(lane, write, "a")).toBe(SUCCESS)
        expect(tryReadA(a, read)).toBe("a")
        await waitForDirectWrite(lane, relays, write)
        const refusal = withDescriptor(lane.wasi.descriptors, write, RIGHT_FD_WRITE, (entry) => {
          expect(a.call("fd_fdstat_set_rights", write, remaining, 0n)).toBe(SUCCESS)
          expect(lane.fs.client.readSlot(write)!.access & SlotAccess.WRITE).toBe(SlotAccess.WRITE)
          return (entry.resource as Stream).tryWrite!([Uint8Array.of(1)])
        })
        expect(refusal).toBe(-ENOTCAPABLE)
        expect(tryReadA(a, read)).toBe(-EAGAIN)
        expect(Atomics.load(lane.fs.client.pinCtrl, WORD_PIN_DESC_ID)).toBe(0)
      } finally {
        lane.dispose()
      }
    })
  },
  TEST_CAP_MS,
)

async function waitForDirectWrite(
  lane: ReturnType<typeof createKernelLane>,
  relays: () => number,
  fd: number,
) {
  const deadline = Date.now() + TEST_CAP_MS
  do {
    await Bun.sleep(1)
    const before = relays()
    const result = withDescriptor(lane.wasi.descriptors, fd, RIGHT_FD_WRITE, (entry) =>
      (entry.resource as Stream).tryWrite!([]),
    )
    expect(result).toBe(0)
    if (relays() === before) return
  } while (Date.now() < deadline)
  throw new Error("no direct write mapping")
}

test(
  "a late attachment cannot fill the cache and a lost slot pin evicts its view",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity } = lanes
      const { write } = lanes.pipe()
      const fork = await attachFork(sharedFs, identity, LANES_ROOT)
      const connection = sharedFs.connect(fork)
      const { lane } = await guest(lanes, connection)
      const map = connection.initialPipeMaps!.find((entry) => entry.fd === write)!
      const cache = new DirectPipeCache(
        connection.attachGeneration,
        connection.bootstrapClaim,
        true,
      )
      const slot = { fd: write, incarnation: map.slotIncarnation }
      try {
        cache.receive({ ...map, attachGeneration: map.attachGeneration + 1 })
        expect(cache.get(write, slot.incarnation)).toBeUndefined()
        cache.receive(map)
        expect(cache.get(write, slot.incarnation)).toBeDefined()
        const client = lane.fs.client
        const result = withDescriptor(lane.wasi.descriptors, write, RIGHT_FD_WRITE, () => {
          client.closeFdSync(write, slot.incarnation)
          return cache.tryIo(client, slot, EndpointIoOp.WRITE, [Uint8Array.of(1)], true)
        })
        expect(result).toBeUndefined()
        expect(cache.get(write, slot.incarnation)).toBeUndefined()
        cache.receive(map)
        cache.clear()
        expect(cache.get(write, slot.incarnation)).toBeUndefined()
      } finally {
        lane.dispose()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "a direct poll-only writer reports the same hangup as the relay",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, b, control } = lanes
      const { read, write } = lanes.pipe({ writeBase: RIGHT_POLL_FD_READWRITE })
      expect(a.call("fd_close", read)).toBe(SUCCESS)
      const cold = await b.run(RelayLaneOp.GRANTED_POLL, write)
      expect(cold).toEqual({ readable: false, writable: true, hangup: true, nbytes: 0 })
      await warmPipe(lanes, write)
      const count = Atomics.load(control, RelayControl.ENDPOINT_IO)
      expect(await b.run(RelayLaneOp.GRANTED_POLL, write)).toEqual(cold)
      expect(Atomics.load(control, RelayControl.ENDPOINT_IO)).toBe(count)
    })
  },
  TEST_CAP_MS,
)

test(
  "missing status cells omit only their own launch map",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity, cells, postedCells } = lanes
      const { read, write } = lanes.pipe()
      cells.withdrawn(postedCells[1]!)
      const child = await attachFork(sharedFs, identity, LANES_ROOT)
      const connection = sharedFs.connect(child)
      expect(connection.initialPipeMaps?.map((map) => map.fd)).toEqual([read])
      const { lane, relays } = await guest(lanes, connection)
      try {
        expect(writeText(lane, write, "x")).toBe(SUCCESS)
        expect(relays()).toBe(1)
        await eventually(() => tryReadA(lanes.a, read), "x")
      } finally {
        lane.dispose()
      }
    })
  },
  TEST_CAP_MS,
)
