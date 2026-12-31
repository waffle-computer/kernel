/** What the page still takes from a Worker that it is ending. Its row may be another part's by then, and its number another Worker's. */
import { afterAll, expect, test } from "bun:test"
import { BufferAction, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { Errno, LANES } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../workers.ts"
import { Scene, SIZE } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

/** What `recover` does for a Worker once it is gone. */
function recover(scene: Scene, part: number, owner: number): void {
  const page = scene.agent.caller(0)
  expect(scene.reader.call("mapping_buffer", page, part, BufferAction.Drop, owner)).toBe(0)
}
/** Two Workers have the buffer. The first one retires the part and is ended, before the page has heard of the part. */
async function retiredByRemoved() {
  const scene = new Scene()
  const gone = scene.join(OTHER)
  const stays = scene.join(LANES)
  const mapping = scene.begin()
  const { part } = mapping
  expect(await scene.page.request(part)).toBe(0)
  expect(gone.local.get(part)).toBe(scene.page.get(part))
  scene.rollback(mapping)
  scene.recipients.delete(OTHER)
  return { scene, gone, stays, part }
}

inRust(
  "a part goes also when the Worker that retired it was removed before its message",
  async () => {
    const { scene, gone, stays, part } = await retiredByRemoved()
    gone.local.leaving(part)
    while (stays.local.get(part)) await Bun.sleep(1)
    expect(stays.messages.at(-1)).toEqual({ forgetPart: part })
    // The removed Worker may still use the buffer, so nothing is given back before it is gone.
    expect(gone.messages.some((mail) => "forgetPart" in mail)).toBe(false)
    expect(scene.state(part)).toBe(PartState.Leaving)
    expect(scene.ledger.snapshot().reservedBytes).toBe(SIZE)
    recover(scene, part, OTHER)
    await scene.freed(part)
    expect(scene.errors).toEqual([])
  },
)

inRust("a late or repeated message changes nothing for the next part in that row", async () => {
  const { scene, gone, stays, part } = await retiredByRemoved()
  gone.local.leaving(part)
  recover(scene, part, OTHER)
  await scene.freed(part)
  const next = scene.begin()
  expect(next.part).toBe(part)
  // The row is only asked for, and then it is ready.
  gone.local.leaving(part)
  expect(await stays.local.request(part)).toBe(0)
  const buffer = scene.page.get(part)
  const told = stays.messages.length
  gone.local.leaving(part)
  expect(await scene.page.request(part)).toBe(0)
  expect(scene.state(part)).toBe(PartState.Ready)
  expect(scene.page.get(part)).toBe(buffer)
  expect(stays.local.get(part)).toBe(buffer)
  expect(stays.messages).toHaveLength(told)
  scene.rollback(next)
  stays.local.leaving(part)
  await scene.freed(part)
})

inRust("a message for a row that was freed and is empty is no error", async () => {
  const { scene, gone, part } = await retiredByRemoved()
  gone.local.leaving(part)
  recover(scene, part, OTHER)
  await scene.freed(part)
  gone.local.leaving(part)
  expect(await scene.page.request(part)).toBe(Errno.AGAIN)
  expect(scene.state(part)).toBe(PartState.None)
  expect(scene.errors).toEqual([])
})

inRust("a removed Worker gets no buffer, and its replacement has to give up its own", async () => {
  const scene = new Scene()
  const gone = scene.join(OTHER)
  const mapping = scene.begin()
  const { part } = mapping
  expect(await scene.page.request(part)).toBe(0)
  // Another one has the number now. The old one's bit is cleared before that.
  recover(scene, part, OTHER)
  const next = scene.join(OTHER)
  expect(await next.local.request(part)).toBe(0)
  const told = gone.messages.length
  scene.page.receive(gone.target, { wantPart: part, request: 1 })
  expect(await scene.page.request(part)).toBe(0)
  expect(gone.messages).toHaveLength(told)
  scene.rollback(mapping)
  gone.local.leaving(part)
  await scene.freed(part)
  expect(next.messages.at(-1)).toEqual({ forgetPart: part })
  expect(next.local.get(part)).toBeUndefined()
  expect(gone.messages).toHaveLength(told)
  expect(scene.errors).toEqual([])
})
