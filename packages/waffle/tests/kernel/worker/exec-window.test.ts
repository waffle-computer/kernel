import { expect } from "bun:test"
import { bootWith, releasedPrograms } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { type Image } from "../../../kernel/worker/program.ts"
import { makeTask, NO_STRINGS, type Task } from "../../../kernel/worker/task/task.ts"
import { Op } from "../../../kernel/worker/wasm-code.ts"
import { constant, global } from "./module.ts"
import { exit, threaded } from "./threaded.ts"
import { sh } from "./driver.ts"
import { EXEC_OUTPUT, execPrograms, execWindows } from "./exec-window.ts"

const folder = "/usr/bin"
const initialized = threaded({
  globals: [global(0)],
  first: constant(37).concat(Op.GLOBAL_SET, 0),
  main: exit([Op.GLOBAL_GET, 0]),
  thread: [],
})
const programs: Record<string, Uint8Array> = { ...execPrograms(folder), initialized }
async function boot(Host = SuspendHost) {
  const rows = Object.keys(programs).map((id) => ({ id, path: folder + "/" + id, aliases: [] }))
  return bootWith(
    (await releasedPrograms(RELEASE)).concat(rows),
    (id) => programs[id] ?? `${RELEASE}/${id}.wasm`,
    undefined,
    { Host },
  )
}

for (const { name, script } of execWindows)
  testReleased(
    name,
    async () => {
      const host = await boot()
      const { out, err, status } = await sh(host, `cd ${folder}; ${script}`)
      expect({ out, err, status }).toEqual({ out: EXEC_OUTPUT, err: "", status: 0 })
    },
    30_000,
  )

/** Keep both stacks in hand so that the delayed return happens after reuse, on every run. */
for (const program of ["together", "separate"])
  testReleased(`a late give from ${program} cannot end the next program`, async () => {
    const host = await boot()
    const { shared, instances, kernel } = host
    const {
      seat: { proc },
    } = await sceneOf(host)
    const old = instances.get(await host.programFor(program), proc)
    kernel.changes.useMemory(proc.slot)
    shared.release(old, proc.slot)
    const next = instances.get(await host.programFor("receiver"), proc)
    kernel.changes.useMemory(proc.slot)
    expect(next.number).toBe(old.number)
    expect(() => shared.release(old, proc.slot)).toThrow("other callers")
    instances.give(old)
    const sibling = instances.onShared(next.program, shared.get(next.number))
    expect(sibling.threads).toBe(next.threads)
    expect(() => shared.release(next, proc.slot)).toThrow("other callers")
    instances.give(sibling)
    expect(() => instances.give(sibling)).toThrow("unowned")
    shared.release(next, proc.slot)
    instances.give(next)
  })

class Outcomes extends SuspendHost {
  readonly failures: unknown[] = []
  protected override conclude(_task: Task, cause: unknown): void {
    this.failures.push(cause)
  }
  trap(image: Image): void {
    this.outcome(image, new WebAssembly.RuntimeError("trap"))
  }
}

testReleased(
  "a delayed trap keeps its own cause and poisons the instance until the last return",
  async () => {
    const host = (await boot(Outcomes)) as Outcomes
    const { shared, instances, kernel } = host
    const {
      seat: { proc },
    } = await sceneOf(host)
    const program = await host.programFor("receiver")
    const first = instances.get(program, proc)
    kernel.changes.useMemory(proc.slot)
    const memory = shared.get(first.number)
    const second = instances.onShared(program, memory)
    first.place.seat.proc = proc
    second.place.seat.proc = makeTask(proc.slot + 1, proc.pid, proc.home)
    const seat = first.threads!.image.place.seat
    first.place.seat.enter!()
    const request = { executable: "next", argv: NO_STRINGS, environ: NO_STRINGS }
    seat.request = request
    seat.progress = 14
    seat.deadline = 71
    seat.bridge.asked = true
    seat.bridge.isLeft = true
    const cause = new Error("first")
    seat.broken.value = cause
    second.place.seat.enter!()
    expect(seat.broken.value).toBeUndefined()
    expect(seat.progress).toBe(0)
    expect(seat.request).toBeUndefined()
    expect(seat.bridge.asked).toBe(false)
    seat.broken.value = new Error("second")
    host.trap(first)
    expect(host.failures).toEqual([cause])
    expect(seat.progress).toBe(14)
    expect(seat.deadline).toBe(71)
    expect(seat.request).toBe(request)
    expect(seat.bridge).toEqual({ asked: true, isLeft: true })
    instances.give(first)
    instances.give(second)
    const again = instances.onShared(program, memory)
    expect(again.exports).not.toBe(first.exports)
    shared.release(again, proc.slot)
    instances.give(again)
  },
)

testReleased("the first thread sees the global set by the memory initializer", async () => {
  const host = await boot()
  expect((await sh(host, "initialized")).status).toBe(37)
})
