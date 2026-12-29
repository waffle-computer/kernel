/** Both checks used by which can wait for a file from the page. */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../kernel/abi/calls.ts"
import { makeImports } from "../../../kernel/abi/imports.ts"
import { Jspi, jspiPlacement, newSeat } from "../../../kernel/abi/placement.ts"
import { FILESTAT_EXT_BYTES } from "../../../kernel/abi/results.ts"
import { EINTR, Guest, writeByteString } from "../../../kernel/abi/wire.ts"

type Nobody = object
const PATH = "/late/tool"
const PATH_AT = 100
const OUT = 200
const CWD = -2
const FOLLOW = 1
const EXECUTE = 1
/** What the C library answers for a handler without SA_RESTART. */
const RAN = 1
const queries = {
  path_filestat_ext: [CWD, FOLLOW, PATH_AT, PATH.length, OUT, FILESTAT_EXT_BYTES],
  path_access: [CWD, PATH_AT, PATH.length, EXECUTE, FOLLOW],
}

/** The file arrives at the third look. Before that a handler runs during the wait. */
async function ask(name: keyof typeof queries, asksToEnd: boolean): Promise<unknown> {
  let looks = 0
  let isDue = false
  const lookup = (_p: Nobody, _dirfd: number, path: string): number => {
    expect(path).toBe(PATH)
    return ++looks < 3 ? BLOCK : 0
  }
  const calls = {
    gone: () => false,
    spent: () => false,
    tick: () => 0,
    deliverable: () => isDue,
    handling: () => () => asksToEnd,
    takeAskedPage: () => true,
    stat: lookup,
    access: lookup,
  } as unknown as Calls<Nobody>
  const seat = newSeat<Nobody>({})
  seat.dispatch = async () => {
    isDue = false
    return RAN
  }
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1 }))
  writeByteString(PATH, guest.bytes, PATH_AT)
  const wait = async (): Promise<void> => void (isDue = true)
  const module = "runtime_fs"
  const imports = makeImports([{ module, name }], seat, guest, calls, jspiPlacement(calls, wait))
  return Jspi.promising(imports[module]![name])(...queries[name])
}

for (const name of Object.keys(queries) as (keyof typeof queries)[]) {
  test(`${name} retries after a signal that did not ask the program to end`, async () => {
    expect(await ask(name, false)).toBe(0)
  })
  test(`${name} returns EINTR after one that did`, async () => {
    expect(await ask(name, true)).toBe(EINTR)
  })
}
