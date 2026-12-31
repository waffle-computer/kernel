/** `exec_access` waits for a file that is on its way, and ends for the same signals as `exec` does. */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../../kernel/abi/calls.ts"
import { hostImports } from "../../../../kernel/abi/imports.ts"
import { Jspi, jspiPlacement, newSeat } from "../../../../kernel/abi/placement.ts"
import { releasedInRust } from "../../../../kernel/abi/today/released.ts"
import { EINTR, Guest, writeByteString } from "../../../../kernel/abi/wire.ts"
import type { HostCalls } from "../../../../kernel/core/host-calls.ts"
import { makeTask, type Task } from "../../../../kernel/worker/task/task.ts"

const PATH = "/late/tool"
const [PATH_AT, CWD_AT] = [100, 200]
const [SLOT, PID] = [0, 1]
/** What the C library answers for a handler without SA_RESTART. */
const RAN = 1

/** The file is there at the third look. Before that a signal comes that asks the program to end, or another one. */
async function ask(asksToEnd: boolean): Promise<unknown> {
  let looks = 0
  let isDue = false
  const calls = {
    gone: () => false,
    spent: () => false,
    tick: () => 0,
    deliverable: () => isDue,
    handling: () => () => asksToEnd,
  } as unknown as Calls<Task>
  const core = {
    findProgram: (_slot: number, path: string) => {
      expect(path).toBe(PATH)
      return ++looks < 3 ? BLOCK : {}
    },
  } as unknown as HostCalls
  const seat = newSeat(makeTask(SLOT, PID))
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
  const released = () => releasedInRust(seat, guest, core, { parkedAt: 0 }, calls)
  const imports = hostImports([name], seat, guest, calls, jspiPlacement(calls, wait), released)
  return Jspi.promising(imports[name.module]![name.name])(PATH_AT, PATH.length, CWD_AT, 1)
}

test("it goes on after a signal that doesn't ask the program to end", async () => {
  expect(await ask(false)).toBe(0)
})
test("it ends for one that does", async () => {
  expect(await ask(true)).toBe(-EINTR)
})
