/** Calls and options that are not built yet say so. */
import { afterAll, expect, test } from "bun:test"
import type { RuntimeOptions } from "../../../../runtime.ts"
import * as entry from "../../../../kernel/page/api/index.ts"
import { makeRuntime } from "./fake-worker.ts"

const { NotBuiltYet } = entry
const { runtime } = makeRuntime({})
const { filesystem, mounts, programs, sharedMemory } = runtime
afterAll(() => runtime.dispose())

const later: Record<string, () => unknown> = {
  audio: () => runtime.audio(),
  boot: () => runtime.boot("/sbin/init"),
  display: () => runtime.display(),
  media: () => runtime.media(),
  network: () => runtime.network(),
  openTerminal: () => runtime.openTerminal(),
  registerAdapter: () => runtime.registerAdapter("/bin/x", () => Promise.reject(new Error())),
  "filesystem.root": () => filesystem.root("/"),
  "filesystem.stat": () => filesystem.stat("/"),
  "filesystem.state": () => filesystem.state,
  "filesystem.onStateChange": () => (filesystem.onStateChange = () => {}),
  "filesystem.directoryHandle": () => filesystem.directoryHandle("/"),
  "mounts.list": () => mounts.list(),
  "programs.status": () => programs.status(),
  "sharedMemory.snapshot": () => sharedMemory.snapshot(),
  eraseCorrupt: () => entry.images.eraseCorrupt("x"),
  joinWorkspace: () => entry.joinWorkspace("x", { start: () => Promise.reject(new Error()) }),
}
test.each(Object.entries(later))("%s says that it is not built yet", async (name, call) => {
  const error = await Promise.resolve()
    .then(call)
    .catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(NotBuiltYet)
  expect(String(error)).toBe(`Error: ${name} is not built yet`)
})
test("an option that would do nothing is refused at once", async () => {
  expect(() => runtime.spawn("/bin/x", [], { terminal: true })).toThrow(NotBuiltYet)
  // A page has one runtime at a time.
  await runtime.dispose()
  const refused: readonly RuntimeOptions[] = [{ workers: { media: "/media.js" } }, { programs: {} }]
  for (const options of refused) expect(() => entry.createRuntime(options)).toThrow(NotBuiltYet)
})
test("there is no runtime without a page yet", async () => {
  const host = entry.createRuntime()
  await expect(host.run("/bin/x")).rejects.toThrow(NotBuiltYet)
  await host.dispose()
})
