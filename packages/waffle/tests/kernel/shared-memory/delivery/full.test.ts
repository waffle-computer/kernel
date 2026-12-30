import { afterAll, expect, test } from "bun:test"
import { Busy, MappingCalls, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { WorkerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { Errno, LANES } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { PAGE } from "../../core/mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import { Scene, SIZE } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const STORE_PAGE = 4096
const PAGES_PER_PIECE = 4

inRust("a later Worker gets a Full part, then a committed unmap returns its charge", async () => {
  const scene = new Scene()
  const { local } = scene.join(scene.core.worker)
  const { first, part } = scene.begin()
  const calls = new MappingCalls(scene.core)
  const caller = scene.core.caller(scene.world.seat.proc.slot)
  expect(await local.request(part)).toBe(0)
  const home = new Uint8Array(local.get(part)!)
  expect(home.byteLength).toBe(SIZE)
  expect(calls.call("mapping_busy", caller, part, Busy.Take)).toBe(0)
  try {
    for (let at = 0; at < PAGE / STORE_PAGE; at += 2) {
      expect(calls.call("mapping_pages", caller, part, Pages.Load, at, 2, 0n)).toBe(2)
      home.set(calls.stage, at * STORE_PAGE)
      if ((at + 2) % PAGES_PER_PIECE === 0)
        expect(calls.call("mapping_pages", caller, part, Pages.Load, at + 2, 0, 0n)).toBe(0)
    }
    expect(calls.call("mapping_fill", caller, first)).toBe(0)
  } finally {
    expect(calls.call("mapping_busy", caller, part, Busy.Release)).toBe(0)
  }
  expect(scene.state(part)).toBe(PartState.Full)
  const late = scene.join(LANES)
  expect(await late.local.request(part)).toBe(0)
  expect(late.local.get(part)).toBe(home.buffer)
  scene.commitAndUnmap(first)
  scene.retire(part)
  late.local.leaving(part)
  await scene.freed(part)
  expect(await local.request(part)).toBe(Errno.AGAIN)
  expect(scene.errors).toEqual([])
})

inRust("an unsent request fails without leaving a waiter or a charge", async () => {
  const scene = new Scene()
  const a = scene.begin()
  const local = new WorkerBuffers(scene.core, () => {
    throw new Error("no channel")
  })
  expect(await local.request(a.part)).toBe(Errno.IO)
  expect(scene.state(a.part)).toBe(PartState.Asked)
  expect(scene.ledger.snapshot().reservedBytes).toBe(0)
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})

inRust(
  "a native allocation failure refuses the part and leaves no provisional charge",
  async () => {
    let attempts = 0
    const scene = new Scene(
      {},
      {
        buffer() {
          attempts++
          throw new RangeError("allocation refused")
        },
        memory() {
          throw new Error("unexpected Wasm memory")
        },
      },
    )
    const { local, messages } = scene.join(scene.core.worker)
    const a = scene.begin()
    expect(await local.request(a.part)).toBe(Errno.NOMEM)
    expect(attempts).toBe(1)
    expect(messages.some((message) => "home" in message)).toBe(false)
    expect(scene.state(a.part)).toBe(PartState.Refused)
    expect(scene.ledger.snapshot().contradictions).toHaveLength(1)
    expect(scene.ledger.snapshot().reservedBytes).toBe(0)
    scene.rollback(a)
    scene.page.leaving(a.part)
    await scene.freed(a.part)
  },
)
