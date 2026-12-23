/** Which Worker may take a job of which program. One thread plays all Workers. */
import { expect, test } from "bun:test"
import { type ImageEntry, SystemImage } from "../system-image.ts"
import { Kernel } from "./kernel.ts"
import { Job, MAX_PROGRAMS, NONE, PAGE_OWNER } from "./layout.ts"
import { kernelLayout, newMemory } from "./memory.ts"

const [SHELL, KNOWING, OTHER] = [0, 1, 2] as const
/** The first and the last one, and those beside the edge of a word. A mask once had two words. */
const PROGRAMS = [0, 31, 32, 63, 64, 300, MAX_PROGRAMS - 1]
const KINDS = [Job.Exec, Job.Thread, Job.Resume, Job.ResumeWhole]
/** Whoever can start a program can start its threads. */
const isStart = (kind: Job): boolean => kind === Job.Exec || kind === Job.Thread

function setup() {
  const at = kernelLayout()
  const memory = newMemory(at)
  const of = (worker: number): Kernel => new Kernel(memory, at, worker)
  const [shell, knowing, other, page] = [of(SHELL), of(KNOWING), of(OTHER), of(PAGE_OWNER)]
  const host = shell.createHost(SHELL)
  const send = (module: number, kind: Job): number => {
    const slot = shell.fork(host)
    shell.dispatchJob(slot, { kind, module, block: shell.reserve(slot, 1), value: 0, bytes: 1, arena: 0, from: NONE }, true)
    return slot
  }
  return { knowing, other, page, send }
}

test("a job of any program goes to the Worker that can do it, and to no other", () => {
  for (const module of PROGRAMS) {
    for (const kind of KINDS) {
      const { knowing, other, send } = setup()
      knowing.addModule(module, kind)
      // The other one can do that with the program before, and everything else with this one.
      if (module > 0) other.addModule(module - 1, kind)
      for (const more of KINDS.filter((each) => each !== kind && !(isStart(kind) && isStart(each)))) other.addModule(module, more)
      const slot = send(module, kind)
      for (const kernel of [knowing, other]) kernel.begin()
      expect(other.nextJob()).toBe(NONE)
      expect(knowing.nextJob()).toBe(slot)
    }
  }
})

test("a new Worker with an old number knows nothing", async () => {
  const { knowing, page, send } = setup()
  for (const module of PROGRAMS) for (const kind of KINDS) knowing.addModule(module, kind)
  await page.revive(KNOWING)
  for (const module of PROGRAMS) for (const kind of KINDS) send(module, kind)
  knowing.begin()
  expect(knowing.nextJob()).toBe(NONE)
})

test("a system with more programs than there is room for says so at its start", () => {
  const entryOf = (_: unknown, i: number): ImageEntry => ({ name: String(i), source: new Int32Array(8), paths: [], at: 0, size: 0 })
  const image = (length: number): SystemImage => new SystemImage({ entries: Array.from({ length }, entryOf), bytes: new SharedArrayBuffer(0) })
  expect(image(MAX_PROGRAMS).entries.length).toBe(MAX_PROGRAMS)
  expect(() => image(MAX_PROGRAMS + 1)).toThrow("at most 1024")
})
