/** A forked process whose next program is not compiled yet: its parent goes on in the instance that they share. */
import { expect } from "bun:test"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import {
  makeAllowance,
  SharedAllowance,
} from "../../../kernel/worker/instances/shared-allowance.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import type { Compiled } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import type { SystemImage } from "../../../kernel/late/system-image.ts"
import { bootReleased, releasedPrograms } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"

type Instead = (signal: AbortSignal) => Promise<Compiled>

interface Given {
  /** Before the script begins. */
  readonly prepare?: (host: SuspendHost) => void
  readonly instead?: Instead
  /** One more Worker may come once a process asks for its next program. */
  readonly hasRoomThen?: boolean
  /** The page's limit has room for no more shared memory. */
  readonly isFull?: boolean
}
class RoomyHost extends SuspendHost {
  override exec(...given: Parameters<SuspendHost["exec"]>): number {
    this.kernel.room = 1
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
async function run(script: string, { prepare, instead, hasRoomThen, isFull }: Given = {}) {
  const rows = await releasedPrograms(RELEASE)
  const admission = { admitter: () => Promise.reject(new Error("no program comes from outside")) }
  const host = await bootReleased({
    diagnostic: () => {},
    ...(isFull && { allowance: new SharedAllowance(makeAllowance()) }),
    // The shell gets an instance of its own when a turn ends, and on a busy computer that can be before `cat` is compiled.
    ...(hasRoomThen
      ? { Host: RoomyHost, spread: Spread.BUSY }
      : { spread: Spread.NONE, sliceMs: Infinity }),
    compile: (id, source, checked, signal) =>
      instead && rows[id]?.id === "cat"
        ? instead(signal)
        : compile(id, source, admission, checked, signal),
  })
  prepare?.(host)
  const { out, status } = await sh(host, script)
  expect(host.kernel.audit()).toEqual([])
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
testReleased("it stays when its program might need memory that the page has no room for", async () => {
  const { out } = await run("cat </dev/null; echo $?", {
    instead: () => Promise.reject(new RangeError("no memory")),
    isFull: true,
  })
  // So the shell's child could still hear that there is none.
  expect(out).toBe("126\n")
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
