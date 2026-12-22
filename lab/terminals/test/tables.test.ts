/** What programs may do to the rows of terminals that others need. Each of these fails without its change. */
import { expect, test } from "bun:test"
import { setpgid, setsid } from "../../combined/kernel/jobs.ts"
import { Kernel, WaitFor } from "../../combined/kernel/kernel.ts"
import { Access, Errno, FILE_ACCESS, G, Kept, MAX_PROCS, MAX_TERMINALS, P, PAGE_OWNER, ProcState, T } from "../../combined/kernel/layout.ts"
import { bufferOf, newMemory, storeLayout } from "../../combined/kernel/memory.ts"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { Master, Terminals } from "../kernel/tty.ts"

const layout = storeLayout(64)
const ROWS = 24
const COLUMNS = 80
function world(): { kernel: Kernel; terminals: Terminals } {
  const memory = newMemory(layout)
  SharedStore.format(bufferOf(memory), layout, false)
  const kernel = new Kernel(memory, layout, PAGE_OWNER)
  return { kernel, terminals: new Terminals(kernel) }
}
const newTerminal = ({ kernel, terminals }: ReturnType<typeof world>): number => kernel.update(() => terminals.create(Master.PAGE, ROWS, COLUMNS))

/** The number of a new process when the numbers have begun again and `pid` is the next one. */
function numberAfter(kernel: Kernel, parent: number, pid: number): number {
  kernel.words[G.PidsAgain] = 1
  kernel.words[G.NextPid] = pid
  const slot = kernel.fork(parent)
  const got = kernel.proc(slot, P.Pid)
  kernel.end(slot, 0)
  return got
}
function endAll(kernel: Kernel, slots: readonly number[]): void {
  for (const slot of slots) kernel.end(slot, 0)
}

test("a new process never gets the number of a living session or group whose first process has ended", () => {
  const { kernel } = world()
  const page = kernel.createHost(0)
  const leader = kernel.fork(page)
  const session = kernel.proc(leader, P.Pid)
  expect(kernel.update(() => setsid(kernel, leader))).toBe(session)
  const member = kernel.fork(leader)
  expect(kernel.update(() => setpgid(kernel, member, member, 0))).toBe(0)
  const group = kernel.proc(member, P.Pid)
  const last = kernel.fork(member)
  endAll(kernel, [leader, member])
  expect([kernel.proc(last, P.Session), kernel.proc(last, P.Group)]).toEqual([session, group])
  for (const taken of [session, group]) expect(numberAfter(kernel, page, taken)).not.toBe(taken)
  expect(numberAfter(kernel, page, group + 100)).toBe(group + 100)
})

test("nor the number of the group that a terminal has in its foreground, or had when it was taken away", () => {
  const made = world()
  const { kernel, terminals } = made
  const page = kernel.createHost(0)
  const leader = kernel.fork(page)
  kernel.update(() => setsid(kernel, leader))
  const terminal = newTerminal(made)
  const access = (Access.Read | Access.Write) << FILE_ACCESS
  expect(kernel.update(() => terminals.open(leader, terminal, access, 0, true))).toBeGreaterThanOrEqual(0)
  const job = kernel.fork(leader)
  const group = kernel.proc(job, P.Pid)
  kernel.update(() => setpgid(kernel, job, job, 0))
  kernel.setTerminalWord(terminal, T.Foreground, group)
  kernel.end(job, 0)
  kernel.wait(leader, WaitFor.Pid, group, false, new Int32Array(2))
  expect(kernel.proc(job, P.State)).toBe(ProcState.Free)
  expect(numberAfter(kernel, page, group)).not.toBe(group)
  kernel.update(() => terminals.hangUp(terminal))
  expect(kernel.proc(leader, P.Terminal)).toBe(-group)
  expect(numberAfter(kernel, page, group)).not.toBe(group)
})

test("programs that open all terminals leave the page some", () => {
  const made = world()
  const { kernel, terminals } = made
  const program = kernel.fork(kernel.createHost(0))
  const open = Array.from({ length: MAX_TERMINALS + 1 }, () => terminals.openMaster(program, (Access.Read | Access.Write) << FILE_ACCESS, 0))
  expect(open.filter((fd) => fd >= 0)).toHaveLength(MAX_TERMINALS - Kept.Terminals)
  expect(open.at(-1)).toBe(-Errno.NOSPC)
  const own = Array.from({ length: Kept.Terminals + 1 }, () => newTerminal(made))
  expect(own.filter((terminal) => terminal >= 0)).toHaveLength(Kept.Terminals)
  for (let slot = 0; slot < MAX_PROCS; slot++) if (kernel.proc(slot, P.State) !== ProcState.Free) kernel.end(slot, 0)
  expect(terminals.audit()).toEqual([])
})
