/**
 * Names are bytes. A string of the page has a character of its own for each byte that is no text, `U+DC00` and the byte,
 * and every name has one spelling (`docs/vfs.md`). Tests that need a call which the new kernel's page doesn't have yet are
 * marked as failing, and the run says so once one passes.
 */
import { afterEach, expect, test } from "bun:test"
import { codeOf, start, stopAll } from "./start.ts"

const BYTE_FF = "\uDCFF"
const NAMES = ["plain", "\uFEFFplain", "\uFFFD", BYTE_FF, `${BYTE_FF}\uDCFE-mixed`]
/** Two names that a careless decoder makes one. */
const PAIRS = [
  ["link", "\uFEFFlink"],
  ["\uFFFD", BYTE_FF],
] as const
const WRONG = {
  "an escape pair that spells é": "\uDCC3\uDCA9",
  "escapes that spell U+FFFD": "\uDCEF\uDCBF\uDCBD",
  "escapes that spell a letter of four bytes": "\uDCF0\uDC9F\uDC99\uDC82",
  "an escape for an ASCII byte": "\uDC41",
  "half of a pair": "\uD800",
}

afterEach(stopAll)

test("each name has a file of its own, and removing one leaves the others", async () => {
  const { filesystem } = start()
  await filesystem.mkdirp("/round")
  for (const [at, name] of NAMES.entries()) await filesystem.writeFile(`/round/${name}`, `${at}`)
  for (const [at, name] of NAMES.entries())
    expect(await filesystem.readText(`/round/${name}`)).toBe(`${at}`)
  expect(await filesystem.remove("/round/\uFEFFplain")).toBe(true)
  expect(await filesystem.readText("/round/\uFEFFplain")).toBeUndefined()
  expect(await filesystem.readText("/round/plain")).toBe("0")
})
test.failing("they are listed, looked up and moved as they are", async () => {
  const { filesystem } = start()
  await filesystem.mkdirp("/round")
  for (const [at, name] of NAMES.entries()) await filesystem.writeFile(`/round/${name}`, `${at}`)
  const paths = NAMES.map((name) => `/round/${name}`)
  expect((await filesystem.listFiles("/round")).toSorted()).toEqual(paths.toSorted())
  const folder = await filesystem.lookup("/round")
  if (folder?.kind !== "dir") throw new Error("no folder")
  expect(Array.from(folder.children.keys()).toSorted()).toEqual(NAMES.toSorted())
  for (const name of NAMES)
    expect(folder.children.get(name)).toEqual(await filesystem.lookup(`/round/${name}`))
  await filesystem.mkdirp("/moved")
  await filesystem.move(`/round/${BYTE_FF}`, `/moved/${BYTE_FF}`)
  expect(await filesystem.listFiles("/moved")).toEqual([`/moved/${BYTE_FF}`])
  expect(await filesystem.readText(`/moved/${BYTE_FF}`)).toBe("3")
  expect(await filesystem.readText("/round/\uFFFD")).toBe("2")
})
test.failing("links whose names look alike have their own numbers and targets", async () => {
  for (const names of PAIRS) {
    const { filesystem } = start()
    await filesystem.mkdirp("/dir")
    const root = await filesystem.root("/dir")
    for (const name of names) await root.symlink(`${name}-target`, name)
    const found = await Promise.all(
      names.map((name) => filesystem.stat(`/dir/${name}`, { follow: false })),
    )
    for (const [at, name] of names.entries()) {
      const link = { kind: "symlink", target: `${name}-target` } as const
      expect(found[at]).toMatchObject(link)
      expect(await filesystem.lookup(`/dir/${name}`)).toMatchObject({
        ...link,
        ino: found[at]?.ino,
      })
      expect(await filesystem.resolvePath(`/dir/${name}`)).toEqual({
        path: `/dir/${name}`,
        ...link,
      })
    }
    expect(found[0]?.ino).not.toBe(found[1]?.ino)
    await root.close()
    expect(await filesystem.remove("/dir")).toBe(true)
  }
})
for (const [what, name] of Object.entries(WRONG)) {
  test.failing(`${what}: refused before anything is made`, async () => {
    const { filesystem } = start()
    await filesystem.mkdirp("/new")
    expect(await codeOf(filesystem.writeFile(`/new/${name}`, "x"))).toBe("EINVAL")
    expect(await codeOf(filesystem.mkdirp(`/new/${name}`))).toBe("EINVAL")
    expect(await codeOf(filesystem.mkdirp(`/new/on-the-way/${name}`))).toBe("EINVAL")
    expect(await codeOf(filesystem.readText(`/new/${name}`))).toBe("EINVAL")
    expect(await filesystem.listFiles("/new")).toEqual([])
    expect(await filesystem.lookup("/new/on-the-way")).toBeUndefined()
  })
}
