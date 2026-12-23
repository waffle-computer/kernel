/** Processes that are given to a Worker at the moment it takes another one from the queue. Usage: bun handover.ts */
import { packState, unpackState } from "./host.ts"
import { Kernel } from "./kernel/kernel.ts"
import { Job, NONE, P, ProcState } from "./kernel/layout.ts"
import { kernelLayout, newMemory } from "./kernel/memory.ts"
import { Task } from "./task.ts"

const BUSY = 1
const IDLE = 2
const MODULE = 0
const results: Record<string, boolean> = {}

function setup() {
  const at = kernelLayout()
  const memory = newMemory(at)
  const [busy, idle] = [BUSY, IDLE].map((worker) => new Kernel(memory, at, worker)) as [Kernel, Kernel]
  for (const kernel of [busy, idle]) kernel.addModule(MODULE, Job.Exec)
  const shell = busy.createHost(BUSY)
  const send = (): number => {
    const slot = busy.fork(shell)
    busy.dispatchJob(slot, { kind: Job.Exec, module: MODULE, block: busy.reserve(slot, 1), value: 0, bytes: 1, arena: 0, from: 0 }, true)
    return slot
  }
  return { busy, idle, send }
}
{
  const { busy, idle, send } = setup()
  const first = send()
  idle.begin()
  const taken = idle.nextJob()
  const second = send()
  results["a Worker that took a queued job is given no other"] = taken === first && busy.proc(second, P.State) === ProcState.Ready && busy.proc(second, P.Worker) === NONE
}
{
  const { busy, idle, send } = setup()
  const queued = send()
  idle.begin()
  const given = send()
  results["a given job comes before a queued one"] = busy.proc(given, P.Worker) === IDLE && idle.nextJob() === given && busy.proc(queued, P.State) === ProcState.Ready
}
{
  // `exec` and `fork` in another Worker, whose clock began at another time.
  const [from, to] = [new Task(0, 1), new Task(0, 1)]
  Object.assign(from, { alarm: 5000, alarmEvery: 250, entry: { number: 3, argument: 9 } })
  from.limits.set(7, [100, Infinity])
  const rest = unpackState(new Uint8Array([...packState(from), 1, 2]), to)
  results["an alarm, limits and how a thread began come along"] =
    to.alarm === 5000 && to.alarmEvery === 250 && to.entry?.number === 3 && to.entry.argument === 9 && String(to.limits.get(7)) === "100,Infinity" && String(rest) === "1,2"
}
console.log(JSON.stringify(results, null, 1))
process.exit(Object.values(results).every(Boolean) ? 0 : 1)
