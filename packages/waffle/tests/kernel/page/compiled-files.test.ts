/** Which programs from files the page tells a Worker of that starts later. */
import { expect, test } from "bun:test"
import { CompiledFiles } from "../../../kernel/page/compiled-files.ts"
import type { CompiledFile } from "../../../kernel/worker/program.ts"

const MODULE = new WebAssembly.Module(Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]))
const first = { pages: 0, from: 0, bytes: new Uint8Array(0), length: 0 }
const kind = {
  outside: undefined,
  again: false,
  shared: false,
  long: false,
  tables: 0,
  fork: undefined,
}
const compiled = { id: 0, module: MODULE, first, ...kind }
const fileOf = (key: string): CompiledFile => ({ key, compiled })
const keysOf = (files: CompiledFiles): readonly string[] => files.all().map(({ key }) => key)

test("a file that is loaded ahead again and again takes one place", () => {
  const files = new CompiledFiles()
  files.add(fileOf("other"))
  const last = fileOf("tool")
  for (const each of Array.from({ length: 40 }, () => fileOf("tool")).concat(last)) files.add(each)
  expect(keysOf(files)).toEqual(["other", "tool"])
  expect(files.all().at(-1)).toBe(last)
})
test("the one that nobody has wanted for longest gives way to the 33rd", () => {
  const files = new CompiledFiles()
  const names = Array.from({ length: 32 }, (_, at) => `${at}`)
  for (const name of names) files.add(fileOf(name))
  files.add(fileOf("0"))
  files.add(fileOf("new"))
  expect(keysOf(files)).toEqual(names.slice(2).concat("0", "new"))
})
