/** When a Worker that sleeps without hearing messages has to go back to its event loop. The tables say it. */
import { afterAll, expect, test } from "bun:test"
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { WorkerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { DISK_OWNER, Errno, LANES } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { PAGE } from "../../core/mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import { Scene, SIZE } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

/** A disk Worker that sleeps: what the page posts waits until the test lets it in. */
function asleep(scene: Scene) {
  const waiting: FromPage[] = []
  const disk = scene.join(DISK_OWNER, (mail) => waiting.push(mail))
  const hear = (): void => {
    for (const mail of waiting.splice(0)) disk.local.receive(mail)
  }
  return { ...disk, waiting, hear }
}

inRust("it is due from the page's mark until it has the buffer, and again to drop it", async () => {
  const scene = new Scene({ stored: true })
  const { local, waiting, hear } = asleep(scene)
  expect(local.isDue()).toBe(false)
  const a = scene.begin()
  expect(local.isDue()).toBe(false)
  expect(await scene.page.request(a.part)).toBe(0)
  expect(waiting).toHaveLength(1)
  expect(scene.woken).toEqual([DISK_OWNER])
  expect(local.isDue()).toBe(true)
  const heard = local.heard()
  hear()
  await heard
  expect(local.isDue()).toBe(false)
  // It can stay mapped for as long as it likes.
  expect(await scene.page.request(a.part)).toBe(0)
  expect(local.isDue()).toBe(false)
  scene.rollback(a)
  expect(local.isDue()).toBe(true)
  scene.page.leaving(a.part)
  while (waiting.length === 0) await Bun.sleep(1)
  expect(waiting).toEqual([{ forgetPart: a.part }])
  expect(scene.woken).toEqual([DISK_OWNER, DISK_OWNER])
  hear()
  expect(local.isDue()).toBe(false)
  await scene.freed(a.part)
  expect(local.isDue()).toBe(false)
})

inRust("what others have on its way is nothing to it", async () => {
  const scene = new Scene({ stored: true, budget: 2 * SIZE })
  const { local, hear } = asleep(scene)
  const program = scene.join(LANES, () => {})
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  hear()
  expect(program.local.isDue()).toBe(true)
  expect(local.isDue()).toBe(false)
  const b = scene.begin(PAGE)
  expect(await scene.page.request(b.part)).toBe(0)
  expect(local.isDue()).toBe(true)
  hear()
  expect(local.isDue()).toBe(false)
  scene.page.leave()(true)
})

inRust("without storage it is never due, whatever is mapped", async () => {
  const scene = new Scene()
  const { local, waiting } = asleep(scene)
  const program = scene.join(scene.core.worker)
  const a = scene.begin()
  expect(await program.local.request(a.part)).toBe(0)
  expect(local.isDue()).toBe(false)
  scene.rollback(a)
  expect(local.isDue()).toBe(false)
  program.local.leaving(a.part)
  await scene.freed(a.part)
  expect(waiting).toEqual([])
  expect(scene.woken).not.toContain(DISK_OWNER)
})

inRust("a post that fails wakes it only after its mark is gone", async () => {
  const scene = new Scene({ stored: true })
  const error = new Error("failed post")
  const states: boolean[] = []
  const { local } = scene.join(DISK_OWNER, () => {
    // It can look in this moment, and then it stays in its event loop.
    states.push(local.isDue())
    throw error
  })
  scene.onWake = () => states.push(local.isDue())
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  expect(scene.errors).toEqual([error])
  expect(states).toEqual([true, false])
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})

inRust("it stays due while a drop waits for the lock", async () => {
  const scene = new Scene({ stored: true })
  const { local, waiting, hear } = asleep(scene)
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  hear()
  scene.rollback(a)
  scene.page.leaving(a.part)
  while (waiting.length === 0) await Bun.sleep(1)
  const { mutex } = scene.world.kernel
  mutex.take()
  let dropped: Promise<void>
  try {
    hear()
    expect(local.get(a.part)).toBeUndefined()
    expect(local.isDue()).toBe(true)
    dropped = local.heard()
  } finally {
    mutex.drop()
  }
  await dropped
  expect(local.isDue()).toBe(false)
  await scene.freed(a.part)
})

inRust("its own request keeps it due until there is an answer", async () => {
  const scene = new Scene({ stored: true })
  const a = scene.begin()
  const local = new WorkerBuffers(scene.forWorker(DISK_OWNER), () => {})
  const wanted = local.request(a.part)
  expect(local.isDue()).toBe(true)
  local.receive({ answeredPart: a.part, request: 1, errno: Errno.IO })
  expect(await wanted).toBe(Errno.IO)
  expect(local.isDue()).toBe(false)
  const again = local.request(a.part)
  local.close()
  expect(await again).toBe(Errno.IO)
  expect(local.isDue()).toBe(false)
})
