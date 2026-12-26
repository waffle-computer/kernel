/** Two copies of the package in one page, as when two parts of an app bring one each. A page still has one runtime at a time. */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { RuntimeAvailabilityState as State } from "../../../core/control/page-owner.ts"
import { createRuntime, runtimeAvailability } from "../../../kernel/page/api/start.ts"
import { makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

type Copy = typeof import("../../../kernel/page/api/start.ts")
const START = join(import.meta.dir, "../../../kernel/page/api/start.ts")
const LIVE = /live page runtime/
const folders: string[] = []
afterAll(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true })
})

/** Shares no module with this test. */
async function anotherCopy(): Promise<Copy> {
  const folder = await mkdtemp(join(tmpdir(), "waffle-copy-"))
  folders.push(folder)
  const { outputs } = await Bun.build({
    entrypoints: [START],
    target: "bun",
    format: "esm",
    outdir: folder,
    splitting: true,
  })
  const entry = outputs.find(({ kind }) => kind === "entry-point")!
  return import(pathToFileURL(entry.path).href)
}

test("another copy of the package sees the runtime of this one, and waits for its end", async () => {
  const copy = await anotherCopy()
  expect(copy.createRuntime).not.toBe(createRuntime)
  const { runtime } = makeRuntime({})
  const owner = copy.runtimeAvailability()
  if (owner.state !== State.Held) throw new Error(`the page is ${owner.state} for the copy`)
  expect(Object.keys(owner).toSorted()).toEqual(["changed", "released", "state"])
  expect(() => copy.createRuntime()).toThrow(LIVE)
  const changed = owner.changed(new AbortController().signal)
  await runtime.dispose()
  await changed
  expect(copy.runtimeAvailability().state).toBe(State.Free)
  const { runtime: next } = makeRuntime({})
  // The first one has ended for good, whoever has the page now.
  await owner.released()
  expect(runtimeAvailability().state).toBe(State.Held)
  expect(() => copy.createRuntime()).toThrow(LIVE)
  await next.dispose()
  expect(copy.runtimeAvailability().state).toBe(State.Free)
})
