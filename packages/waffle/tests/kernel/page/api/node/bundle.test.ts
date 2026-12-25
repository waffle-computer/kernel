/** A bundle for a page has nothing of Node, and one for Node or Bun has the threads. */
import { join } from "node:path"
import { expect, test } from "bun:test"

const PACKAGE = join(import.meta.dir, "../../../../..")
const START = join(PACKAGE, "kernel/page/api/start.ts")
const THREADS = /node:worker_threads|class (HostWorker|Folders)/

async function codeFor(target: "browser" | "bun"): Promise<string> {
  const { outputs } = await Bun.build({ entrypoints: [START], target, splitting: true })
  return (await Promise.all(outputs.map((output) => output.text()))).join("\n")
}
test("a page's bundle names nothing of Node", async () => {
  expect(await codeFor("browser")).not.toMatch(THREADS)
  expect(await codeFor("bun")).toMatch(THREADS)
})
