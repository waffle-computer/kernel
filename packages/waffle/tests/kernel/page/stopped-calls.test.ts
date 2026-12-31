/** What a system without a volume does when it is stopped while somebody has the lock. Nobody has told this one of an end that begins before. */
import { inTypeScript } from "../../../kernel/page/own/files-in-typescript.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { chosenCore } from "./systems.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

let restore = (): void => {}
beforeEach(() => {
  restore = playNoPrograms()
})
afterEach(() => restore())

const LIMIT_MS = 50
/** Somebody has the lock and never gives it back. */
const STUCK = 99

async function booted(): Promise<System> {
  const worker = new PlayedWorker()
  const booting = System.boot({
    ...chosenCore,
    locks: new PlayedLocks(),
    saveLimitMs: LIMIT_MS,
    sources: { program: () => worker as unknown as Worker },
  })
  while (!worker.onmessage) await Bun.sleep(1)
  worker.onmessage({ data: { ready: true } })
  return booting
}
test("a call that waits for a lock that never comes ends a while after its system was stopped", async () => {
  const system = await booted()
  const { files } = system
  Atomics.store(files.w, Head.LOCK, STUCK)
  const path = "/nothing"
  const call = new Steps(files)
    .attempt(
      () => inTypeScript(files).unlink(ROOT_INO, path),
      undefined,
      (rust, acts) => rust.unlink(path, { acts }),
    )
    .catch((error: unknown) => (isVfsErrnoError(error) ? error.errno : error))
  // While the system runs, a call waits for as long as it takes.
  expect(await Promise.race([call, Bun.sleep(4 * LIMIT_MS)])).toBeUndefined()
  await system.stop()
  expect(await call).toBe(Errno.ECANCELED)
})
test("a system whose files are only in memory has saved all that there was to save, also when somebody keeps the lock", async () => {
  const system = await booted()
  Atomics.store(system.files.w, Head.LOCK, STUCK)
  expect(await system.stop()).toBe(true)
  // It did end without the lock.
  expect(system.isCutShort).toBe(true)
})
