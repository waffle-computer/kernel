import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { nativeEntry, nativeMain } from "../../testing/page-runner/native.js"
import { storageAdapter } from "../../testing/page-runner/storage-host.js"
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts"
import { RUNNER_TMPDIR_LAYOUT, scratchTemplate } from "../../testing/browser-tmpdir.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test("native CLI rejects relative result paths before allocating anything", async () => {
  expect(await nativeMain(storageAdapter, ["--result", "relative.json"])).toBe(3)
  expect(await nativeMain(storageAdapter, ["chromium"])).toBe(3)
})
test("native precondition and result write failures have distinct exits without native operations", async () => {
  const root = await mkdtemp(scratchTemplate("pr-native-cli-", { layout: RUNNER_TMPDIR_LAYOUT }))
  const noSimulator = { platform: process.platform, udid: undefined }
  const run = (resultPath: string) =>
    nativeEntry(storageAdapter, ["--result", resultPath], {}, noSimulator)
  try {
    const resultPath = join(root, "result.json")
    expect(await run(resultPath)).toBe(3)
    expect((await Bun.file(resultPath).json()).exit).toBe(3)
    expect(await run(join(resultPath, "cannot-create.json"))).toBe(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
