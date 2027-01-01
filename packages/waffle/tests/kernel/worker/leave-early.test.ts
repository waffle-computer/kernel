/** A forked process whose next program is not compiled yet: its parent goes on in the instance that they share. */
import { WorkerJobs } from "../worker-jobs.ts"
import { afterAll, afterEach, beforeAll, expect } from "bun:test"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "./driver.ts"
import { limitMemories } from "./fork-scene.ts"
import { fullEngine } from "./full-engine.ts"
import type { SlotLimits } from "../../../kernel/worker/instances/slots.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import type { Compiled } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import type { SystemImage } from "../../../kernel/late/system-image.ts"
import { bootReleased, releasedPrograms } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { auditKernel } from "../audit/kernel.ts"

type Instead = (signal: AbortSignal) => Promise<Compiled>

interface Given {
  /** Before the script begins. */
  readonly prepare?: (host: SuspendHost) => void
  readonly instead?: Instead
  /** One more Worker may come once a process asks for its next program. */
  readonly hasRoomThen?: boolean
  /** The page's limit has room for no more shared memory. */
  readonly isFull?: boolean
  /** What the Worker keeps. */
  readonly kept?: SlotLimits
  /** The same, and from the moment that `cat` is asked for the engine has no memory left. */
  readonly withoutMemory?: SlotLimits
}
/** Takes all memory as soon as somebody asks for `cat`. */
class LastChanceHost extends SuspendHost {
  override exec(...given: Parameters<SuspendHost["exec"]>): number {
    const [, { executable }] = given
    if (executable.endsWith("/cat")) engine.isFull = true
    return super.exec(...given)
  }
}
const engine = fullEngine({ beforeAll, afterEach, afterAll })
class RoomyHost extends SuspendHost {
  override exec(...given: Parameters<SuspendHost["exec"]>): number {
    new WorkerJobs(this.kernel).setRoom(1)
    return super.exec(...given)
  }
}

/** The next copy of a whole program of the image finds no memory. */
function failCopyOnce(image: SystemImage, name: string): void {
  const number = image.entries.findIndex((entry) => entry.name === name)
  const bytesOf = image.bytesOf.bind(image)
  let hasFailed = false
  image.bytesOf = (index) => {
    const bytes = bytesOf(index)
    if (index !== number) return bytes
    const slice = bytes.slice.bind(bytes)
    bytes.slice = (from, end) => {
      if (hasFailed || from !== undefined) return slice(from, end)
      hasFailed = true
      throw new RangeError("Out of memory")
    }
    return bytes
  }
}

/** Runs a script on a new kernel where something else happens when `cat` is compiled. */
async function run(
  script: string,
  { prepare, instead, hasRoomThen, isFull, kept, withoutMemory }: Given = {},
) {
  const rows = await releasedPrograms(RELEASE)
  const admission = { admitter: () => Promise.reject(new Error("no program comes from outside")) }
  const host = await bootReleased({
    diagnostic: () => {},
    // The shell gets an instance of its own when a turn ends, and on a busy computer that can be before `cat` is compiled.
    ...(hasRoomThen
      ? { Host: RoomyHost, spread: Spread.BUSY }
      : { spread: Spread.NONE, sliceMs: Infinity }),
    ...(kept && { kept }),
    ...(withoutMemory && { Host: LastChanceHost, kept: withoutMemory }),
    compile: (id, source, checked, signal) =>
      instead && rows[id]?.id === "cat"
        ? instead(signal)
        : compile(id, source, admission, checked, signal),
  })
  if (isFull) limitMemories(host.kernel, 0)
  prepare?.(host)
  const { out, status } = await sh(host, script)
  expect(auditKernel(host.kernel)).toEqual([])
  return { host, out, status }
}

testReleased("the first pipeline needs no second instance of the shell", async () => {
  const { host, out } = await run("echo hello | cat | cat | wc -c")
  expect(out).toBe("6\n")
  expect(host.counters.splits).toBe(0)
})
testReleased("the shell goes on when that program can't be compiled", async () => {
  const { out, status } = await run("cat </dev/null; echo $?; echo a | wc -c", {
    instead: () => Promise.reject(new RangeError("no memory")),
  })
  expect({ out, status }).toEqual({ out: "137\n2\n", status: 0 })
})
testReleased("it stays when its program may need more than the page has", async () => {
  const { out } = await run("cat </dev/null; echo $?", {
    instead: () => Promise.reject(new RangeError("no memory")),
    isFull: true,
  })
  // So the shell's child could still hear that there is none.
  expect(out).toBe("126\n")
})
const KEPT: SlotLimits = { slots: 12, pages: 480, grown: 64 }
testReleased("without more memory it begins in what its Worker has kept", async () => {
  // The shell is idle once, and an empty memory is made ahead.
  const { out } = await run("sleep 0.1; cat </dev/null; echo $?", { withoutMemory: KEPT })
  expect(out).toBe("0\n")
})
testReleased("with more memory it begins in none that another program has left", async () => {
  // The shell starts the last one without a fork.
  const { host } = await run("cat </dev/null; wc </dev/null; :", { kept: { ...KEPT, ahead: 0 } })
  expect(host.slots.counts).toMatchObject({ made: 3, passedOn: 0 })
})
testReleased("and when nothing is kept, only the shell's child ends", async () => {
  const { out } = await run("cat </dev/null; echo $?", {
    withoutMemory: { ...KEPT, slots: 0, pages: 0, own: 0 },
  })
  expect(out).toBe("137\n")
})
testReleased("the process can be killed while its program is compiled", async () => {
  let isGivenUp = false
  const instead: Instead = (signal) => {
    signal.addEventListener("abort", () => void (isGivenUp = true))
    return new Promise(() => {})
  }
  const { out } = await run("cat & kill $!; wait $!; echo $?", { instead })
  expect(out).toBe("143\n")
  expect(isGivenUp).toBe(true)
})
testReleased("it ends when there is no memory for the copy that is compiled", async () => {
  const { out } = await run("echo a >x; cat x & wait $!; echo $?; cat x; echo $?", {
    prepare: ({ image }) => failCopyOnce(image, "cat"),
  })
  expect(out).toBe("137\na\n0\n")
})
testReleased("it goes to another Worker only once its program is compiled", async () => {
  // The first job computes here until the second one is over, however long that takes to compile. The page can start another
  // Worker just before the second one becomes `cat`.
  const script =
    "echo a >x; (while :; do :; done) & job=$!; cat x & wait $!; kill $job; wait $job || :"
  const { host, out } = await run(script, { hasRoomThen: true })
  expect(out).toBe("a\n")
  expect(host.counters.sent).toBe(1)
})
