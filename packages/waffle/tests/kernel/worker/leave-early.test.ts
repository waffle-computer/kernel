/** A forked process whose next program is not compiled yet: its parent goes on in the instance that they share. */
import { expect } from "bun:test"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import type { Compiled } from "../../../kernel/worker/program.ts"
import { bootReleased, releasedPrograms } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"

type Instead = (signal: AbortSignal) => Promise<Compiled>

interface Given {
  readonly instead?: Instead
  /** One more Worker may come once the kernel traces such a call. */
  readonly roomFrom?: string
}

/** Runs a script on a new kernel where something else happens when `cat` is compiled. */
async function run(script: string, { instead, roomFrom }: Given = {}) {
  const rows = await releasedPrograms(RELEASE)
  const admission = { admitter: () => Promise.reject(new Error("no program comes from outside")) }
  const trace = (line: string): void => {
    if (roomFrom && line.startsWith(roomFrom)) host.kernel.room = 1
  }
  const host = await bootReleased({
    diagnostic: () => {},
    spread: roomFrom ? Spread.BUSY : Spread.NONE,
    trace,
    compile: (id, source, checked, signal) =>
      instead && rows[id]?.id === "cat"
        ? instead(signal)
        : compile(id, source, admission, checked, signal),
  })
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
testReleased("it goes to another Worker only once its program is compiled", async () => {
  // The first job computes here, and the page can start another Worker just before the second one becomes `cat`.
  const count = "i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done"
  const script = `echo a >x; (${count}) & cat x & wait`
  const { host, out } = await run(script, { roomFrom: "0/3 getcwd" })
  expect(out).toBe("a\n")
  expect(host.counters.sent).toBe(1)
})
