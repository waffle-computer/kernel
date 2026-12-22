/** What programs may do to the rows of terminals that others need. Each of these fails without its change. */
import { expect, test } from "bun:test"
import { Worker } from "node:worker_threads"
import { setpgid, setsid } from "../../combined/kernel/jobs.ts"
import { Kernel, WaitFor } from "../../combined/kernel/kernel.ts"
import { Access, Errno, F, FILE_ACCESS, G, Kept, MAX_PROCS, MAX_TERMINALS, P, PAGE_OWNER, ProcState, T } from "../../combined/kernel/layout.ts"
import { bufferOf, newMemory, storeLayout } from "../../combined/kernel/memory.ts"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { Master, Terminals } from "../kernel/tty.ts"
import type { SettingsPlan } from "./settings-worker.ts"

const layout = storeLayout(64)
const LIMIT_MS = 60_000
const ROWS = 24
const COLUMNS = 80
function world(): { memory: WebAssembly.Memory; kernel: Kernel; terminals: Terminals } {
  const memory = newMemory(layout)
  SharedStore.format(bufferOf(memory), layout, false)
  const kernel = new Kernel(memory, layout, PAGE_OWNER)
  return { memory, kernel, terminals: new Terminals(kernel) }
}
const newTerminal = ({ kernel, terminals }: ReturnType<typeof world>): number => kernel.update(() => terminals.create(Master.PAGE, ROWS, COLUMNS))

function endAndCollect(kernel: Kernel, child: number, parent: number): void {
  const pid = kernel.proc(child, P.Pid)
  kernel.end(child, 0)
  expect(kernel.wait(parent, WaitFor.Pid, pid, false, new Int32Array(2))).toBe(0)
  expect(kernel.proc(child, P.State)).toBe(ProcState.Free)
}

/** The number of a new process when the numbers have begun again and `pid` is the next one. */
function numberAfter(kernel: Kernel, parent: number, pid: number): number {
  kernel.words[G.PidsAgain] = 1
  kernel.words[G.NextPid] = pid
  const slot = kernel.fork(parent)
  const got = kernel.proc(slot, P.Pid)
  endAndCollect(kernel, slot, parent)
  return got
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
  // Both are collected too, so no row has their numbers but that of `last`.
  endAndCollect(kernel, member, leader)
  endAndCollect(kernel, leader, page)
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
  endAndCollect(kernel, job, leader)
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

const TURNS = 100_000
/** Two Workers that set the same terminal. Answers how often one of them read words of both. */
async function mixedReads(plan: Pick<SettingsPlan, "memory" | "terminal"> & { slots: readonly number[]; files: readonly number[] }): Promise<number> {
  const { memory, terminal, slots, files } = plan
  const start = new Int32Array(new SharedArrayBuffer(4))
  const workers = slots.map((slot, worker) => {
    const workerData: SettingsPlan = { memory, layout, worker, slot, terminal, file: files[worker]!, turns: TURNS, start }
    return new Worker(new URL("settings-worker.ts", import.meta.url), { workerData })
  })
  const said = await Promise.all(workers.map((worker) => new Promise<number>((resolve, reject) => void worker.once("message", resolve).once("error", reject))))
  await Promise.all(workers.map((worker) => worker.terminate()))
  return said.reduce((sum, one) => sum + one, 0)
}
test("two programs that set a plain terminal at once never mix their settings", async () => {
  const { memory, kernel } = world()
  const slots = [kernel.createHost(0), kernel.createHost(1)]
  expect(await mixedReads({ memory, terminal: kernel.createTerminal(0, 0, ROWS, COLUMNS), slots, files: [-1, -1] })).toBe(0)
}, LIMIT_MS)

test("nor those of a terminal with all rules", async () => {
  const made = world()
  const { memory, kernel, terminals } = made
  const slots = [kernel.createHost(0), kernel.createHost(1)]
  const terminal = newTerminal(made)
  const files = slots.map((slot) => kernel.file(slot, kernel.update(() => terminals.open(slot, terminal, (Access.Read | Access.Write) << FILE_ACCESS, 0, false))))
  expect(files.every((file) => kernel.fileWord(file, F.Object) === terminal)).toBe(true)
  expect(await mixedReads({ memory, terminal, slots, files })).toBe(0)
}, LIMIT_MS)
