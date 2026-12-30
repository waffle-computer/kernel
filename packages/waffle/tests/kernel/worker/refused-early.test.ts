/** A copy of a prepared program that somebody starts before the page vouches for these bytes. */
import { expect } from "bun:test"
import { sourceOf } from "../../../kernel/late/source.ts"
import { sh } from "./driver.ts"
import { bootWith } from "../check.ts"
import { SOURCE_WORDS } from "../../../kernel/tables/files.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

testReleased("a Worker looks again at what it refused once the page vouches for more", async () => {
  const said: string[] = []
  const host = await bootWith(
    [{ id: "dash", path: "/usr/bin/dash", aliases: [] }],
    () => `${RELEASE}/dash.wasm`,
    undefined,
    { diagnostic: (text) => void said.push(text) },
  )
  const { image } = host
  const { root } = await sceneOf(host)
  const bytes = await Bun.file(`${RELEASE}/grep.wasm`).bytes()
  root.put("/tmp/copy", bytes, 0o755)
  const search = async (): Promise<string> =>
    (await sh(host, "echo alpha | /tmp/copy a 2>/dev/null")).out
  expect([await search(), await search()]).toEqual(["", ""])
  // It compiled the file only once, because nothing had changed.
  expect(said).toHaveLength(1)
  image.vouched.add(new Int32Array(SOURCE_WORDS).fill(1), bytes.length)
  expect(await search()).toBe("")
  expect(said).toHaveLength(2)
  image.vouched.add(await sourceOf(bytes), bytes.length)
  expect(await search()).toBe("alpha\n")
  expect(said).toHaveLength(2)
  expect(auditKernel(host.kernel)).toEqual([])
})
