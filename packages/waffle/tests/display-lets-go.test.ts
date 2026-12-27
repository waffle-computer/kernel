/** What the page still holds of a connection that is over, and how a display ends whose Worker never answers. */
import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner } from "../browser/display/owner.js"
import * as gpu from "../browser/gpu/service.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
const PATIENCE_MS = 20
const CONNECTIONS = 20
/** A collector may miss one that it still sees on the stack. */
const MISSED = 2
const TRIES = 50

type Owner = ReturnType<typeof createDisplayOwner>
/** Opens a connection and closes it. Only the owner can still hold its memory after that. */
async function openAndClose(owner: Owner, id: number): Promise<WeakRef<SharedArrayBuffer>> {
  const closed = Promise.withResolvers<void>()
  const grant = owner.grant({ closed: () => closed.resolve() })
  const open = graphicsOpen(id)
  const commands = new WeakRef(open.commands)
  grant.open(open)
  await Bun.sleep(0)
  grant.close(id)
  await closed.promise
  // A program that lives on keeps its grant, so nothing else may let go of the memory.
  cleanups.push(() => grant.dispose())
  return commands
}

test("the page lets go of the memory of each connection that is closed", async () => {
  mockDomEnvironment(cleanups)
  const bridge = createInProcessDisplayWorker({ root: {}, gpu })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())
  const held: WeakRef<SharedArrayBuffer>[] = []
  for (let id = 1; id <= CONNECTIONS; id++) held.push(await openAndClose(owner, id))
  const left = (): number => held.filter((commands) => commands.deref() !== undefined).length
  for (let tries = 0; tries < TRIES && left() > MISSED; tries++) {
    await Bun.sleep(1)
    Bun.gc(true)
  }
  expect(left()).toBeLessThanOrEqual(MISSED)
})

test("the end doesn't wait for ever for a Worker that never answers", async () => {
  mockDomEnvironment(cleanups)
  let ended = 0
  const silent = { postMessage() {}, terminate: () => void ended++ }
  const owner = createDisplayOwner(() => {}, {
    worker: () => silent as unknown as Worker,
    patienceMs: PATIENCE_MS,
  })
  const over = Promise.withResolvers<void>()
  const grant = owner.grant({ closed: () => over.resolve() })
  grant.open(graphicsOpen(1))
  const failure: unknown = await owner.dispose().catch((error: unknown) => error)
  expect(String(failure)).toContain("The display Worker did not answer")
  // Its connection is over too, so its memory can go.
  await over.promise
  expect(ended).toBeGreaterThan(0)
})
