import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner } from "../browser/display/owner.js"
import { GPU_TERMINAL } from "../browser/gpu/protocol.js"
import { RecordRing } from "../browser/gpu/ring.js"
import { mockDomEnvironment } from "./fixtures/display/mock-display.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

test("service failure ends every open connection before it lets go of their memory", async () => {
  mockDomEnvironment(cleanups)
  const worker = {
    onerror: undefined as (() => void) | undefined,
    postMessage() {},
    terminate() {},
  }
  const owner = createDisplayOwner(() => {}, { worker: () => worker as unknown as Worker })
  cleanups.push(() => owner.dispose())
  const closed: number[] = []
  const ends = (open: ReturnType<typeof graphicsOpen>) => [
    Atomics.load(new Int32Array(open.control), 0),
    Atomics.load(new Int32Array(open.control), 1),
    Atomics.load(new Int32Array(open.arena), 0),
    new RecordRing(open.commands, 8).terminal()?.reason,
    new RecordRing(open.replies, 16).terminal()?.reason,
  ]
  const { service } = GPU_TERMINAL
  const grant = owner.grant({
    closed: (open) => {
      expect(ends(graphicsOpens[open.id - 1]!)).toEqual([-64, service, service, service, service])
      closed.push(open.id)
    },
  })
  const graphicsOpens = [graphicsOpen(1), graphicsOpen(2)]
  for (const open of graphicsOpens) grant.open(open)
  expect(graphicsOpens.map((open) => new RecordRing(open.commands, 8).terminal())).toEqual([
    undefined,
    undefined,
  ])
  worker.onerror!()
  // A program that looks now finds the end already, and its memory is still counted.
  for (const open of graphicsOpens) expect(ends(open)[0]).toBe(-64)
  expect(closed).toEqual([])
  await grant.retired()
  expect(closed).toEqual([1, 2])
})
