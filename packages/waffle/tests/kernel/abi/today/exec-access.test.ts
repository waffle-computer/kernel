/** `exec_access` waits for a file that is on its way, and ends for the same signals as `exec` does. */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../../kernel/abi/calls.ts"
import { makeImports } from "../../../../kernel/abi/imports.ts"
import { Jspi, jspiPlacement, newSeat } from "../../../../kernel/abi/placement.ts"
import { EINTR, FT_FILE, Guest, type Stat, writeByteString } from "../../../../kernel/abi/wire.ts"

type Nobody = object
const PATH = "/late/tool"
const [PATH_AT, CWD_AT] = [100, 200]
const MAY_RUN = 0o755
/** What the C library answers for a handler without SA_RESTART. */
const RAN = 1

/** The file is there at the second look. In between a signal comes that asks the program to end, or another one. */
async function ask(asksToEnd: boolean): Promise<unknown> {
  let looks = 0
  let isDue = false
  const calls = {
    gone: () => false,
    spent: () => false,
    tick: () => 0,
    deliverable: () => isDue,
    handling: () => () => asksToEnd,
    stat(_p: Nobody, _dirfd: number, _path: string, _follow: boolean, out: Stat) {
      if (++looks === 1) return BLOCK
      Object.assign(out, { type: FT_FILE, mode: MAY_RUN })
      return 0
    },
  } as unknown as Calls<Nobody>
  const seat = newSeat<Nobody>({})
  seat.dispatch = async () => {
    isDue = false
    return RAN
  }
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1 }))
  writeByteString(PATH, guest.bytes, PATH_AT)
  writeByteString("/", guest.bytes, CWD_AT)
  const wait = async (): Promise<void> => void (isDue = true)
  const name = { module: "runtime_proc", name: "exec_access" }
  const imports = makeImports([name], seat, guest, calls, jspiPlacement(calls, wait))
  return Jspi.promising(imports[name.module]![name.name])(PATH_AT, PATH.length, CWD_AT, 1)
}

test("it goes on after a signal that doesn't ask the program to end", async () => {
  expect(await ask(false)).toBe(0)
})
test("it ends for one that does", async () => {
  expect(await ask(true)).toBe(-EINTR)
})
