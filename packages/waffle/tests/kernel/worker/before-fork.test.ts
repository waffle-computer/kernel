/**
 * The C library begins `fork` with a part that no signal cuts short. A signal that waits by then is handled before that part begins, as
 * Linux handles it before it makes the child. So the child has the handler's work in its memory, and doesn't get the signal again.
 */
import { afterAll, expect, test } from "bun:test"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { makePlace } from "../../../kernel/worker/program.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { RustCore } from "../core.ts"
import { HostSignals } from "../host-signals.ts"
import { forkProcess } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker } from "../world.ts"
import { dispose, FIRST, mask, type Scene, scene, USR1 } from "./exec-scene.ts"

await chooseForFile(afterAll)

const SIGNAL = { module: "runtime_proc", name: "signal" } as const
/** The first thread runs a handler for a signal, and its import that begins such a part. */
function forking(): Scene & { readonly begin: () => unknown; readonly depths: readonly number[] } {
  const all = scene()
  const { page, pid, slot } = all
  dispose(all, USR1, SignalMode.HANDLE)
  for (const other of [all.second, all.third]) mask(other, USR1)
  const { calls, kernel } = newWorker(page.memory, page.at, FIRST, [makeTask(slot, pid)])
  const placement = parkPlacement(calls, () => {
    throw new Error("nothing here waits")
  })
  const { core } = kernel
  if (!(core instanceof RustCore)) throw new Error("this Worker has no core")
  const memory = new WebAssembly.Memory({ initial: 1 })
  const { guest, imports, seat } = makePlace({ wanted: [SIGNAL] }, calls, placement, core, memory)
  guest.bind(memory)
  seat.proc = makeTask(slot, pid)
  const depths: number[] = []
  seat.dispatch = () => {
    // How deep the program was in such a part when its handler ran.
    if (new HostSignals(kernel).claimSignal(slot) === USR1) depths.push(page.proc(slot, P.Critical))
    return 0
  }
  const call = imports[SIGNAL.module]![SIGNAL.name] as (signal: number, mode: number) => unknown
  return { ...all, depths, begin: () => call(0, SignalMode.CRITICAL_ENTER) }
}

test("a signal for the group that waits when fork begins is handled first, and the child doesn't get it", () => {
  const { begin, depths, first, page, slot } = forking()
  new HostSignals(first.kernel).tryGroup(page.proc(slot, P.Group), USR1)
  expect(page.proc(slot, P.Shared)).not.toBe(0)
  expect(begin()).toBe(0)
  expect(depths).toEqual([0])
  expect(page.proc(slot, P.Critical)).toBe(1)
  const child = forkProcess(first.kernel, slot)
  expect(child).toBeGreaterThan(0)
  expect(page.proc(child, P.Shared) | page.proc(child, P.Pending)).toBe(0)
})
