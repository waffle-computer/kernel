/** A runtime ends also when somebody keeps the kernel's lock for good while files are on their way. */
import { afterAll, expect, test } from "bun:test"
import { PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { errnoOf, fileRuntime } from "../files/file-runtime.ts"
import { bytesOf } from "../rooted/product.ts"
import { optionsFor, stageOf } from "./reader.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

/** How long the calls may still wait once the end has begun. */
const LIMIT_MS = 50
const HANG_MS = 10_000
const TEXT = "never there"

test("a runtime ends although fills, leases and lazy names wait for the lock", async () => {
  const options = { filesystem: { shutdownTimeoutMs: LIMIT_MS } }
  const { runtime, memory, at } = await fileRuntime({ options })
  const { filesystem } = runtime
  const root = await filesystem.root("/")
  await root.createPending("tool", await optionsFor(TEXT))
  const file = await root.stat("tool")
  const stage = await stageOf(root, TEXT)
  const lease = await filesystem.directoryHandle("/tmp")
  const errors: unknown[] = []
  new LockKeeper({ memory, at }, PAGE_OWNER + 3).take()

  const calls = [
    root.fillPending(file, stage, { durability: "visible" }),
    root.createPending("other", await optionsFor(TEXT)),
    filesystem.directoryHandle("/tmp"),
    root.replaceFile("new", bytesOf(TEXT), { durability: "visible", operation: "new" }),
  ].map(errnoOf)
  filesystem.registerLazyPaths({ prefixes: ["/tmp"] }, () => Promise.resolve())
  const watch = filesystem.watch("/tmp", { onError: (error) => void errors.push(error) })
  lease.release()
  expect(await Promise.race([Promise.race(calls), Bun.sleep(LIMIT_MS)])).toBeUndefined()
  // That the lock was never free is what this says then, and right.
  const end = runtime.dispose().catch(() => {})
  const all = Promise.all([Promise.all(calls), watch.closed, end]).then(([answers]) => answers)
  const answers = await Promise.race([all, Bun.sleep(HANG_MS)])
  expect(answers).toEqual(calls.map(() => expect.any(Number)))
  expect(errors).toEqual([])
})
