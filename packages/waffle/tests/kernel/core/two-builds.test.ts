/** Which code times each of the two builds. What the times are worth is for whoever reads them. */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { kernelOfAnotherBuild } from "../page/old-kernel.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { FOLDER_FOR_PAGES } from "./builds.ts"

const folder = await mkdtemp(join(tmpdir(), "waffle-two-builds-"))
afterAll(() => rm(folder, { recursive: true }))
function compare(before: string, after: string) {
  const script = join(import.meta.dir, "two-builds.ts")
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, script, before, after, "1"])
  return { exitCode, out: stdout.toString(), err: stderr.toString() }
}
/** A checkout whose code says that a call takes so long, and which folder it was given. */
async function checkoutThatTakes(time: number): Promise<string> {
  const checkout = join(folder, `takes-${time}`)
  const text = `console.log(JSON.stringify({ [process.argv[3]]: ${time} }))`
  await Bun.write(join(checkout, "packages/waffle/tests/kernel/core/two-builds.ts"), text)
  return checkout
}
test("the code of a checkout times the build that was made in it", async () => {
  const [before, after] = [await checkoutThatTakes(2), await checkoutThatTakes(3)]
  const { exitCode, out } = compare(`calls@${before}`, `calls@${after}`)
  expect(out).toContain("| calls | 2.0 | 3.0 | 1.500 |")
  expect(exitCode).toBe(0)
})
test("a build of another checkout that nobody has named is refused, with what to write", async () => {
  await Bun.write(join(folder, FOLDER_FOR_PAGES, CORE_FILE), await kernelOfAnotherBuild())
  const { exitCode, err } = compare(folder, folder)
  expect(err).toContain("the kernel's module is of another build")
  expect(err).toContain(`${folder}@CHECKOUT`)
  expect(exitCode).not.toBe(0)
})
