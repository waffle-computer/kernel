/** The memory of a program that has run only once goes to the next new program, when memories come from outside. */
import { expect } from "bun:test"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"

const admission = {
  admitter: () => Promise.reject(new Error("no program comes from outside")),
  outside: true,
}
const boot = () =>
  bootReleased({
    checked: true,
    compile: (id, source, checked, signal) => compile(id, source, admission, checked, signal),
  })
const CLEARED = "\u001b[H\u001b[2J\u001b[3J"

testReleased("a new program begins in the memory of one that has ended", async () => {
  const host = await boot()
  expect((await sh(host, "echo hello | cat")).out).toBe("hello\n")
  expect((await sh(host, "bash -c 'echo hello'")).out).toBe("hello\n")
  expect(host.slots.counts).toMatchObject({ passedOn: 1, dropped: 0, wrong: [] })
  expect(host.slots.counts.checked).toBeGreaterThan(0)
  // `bash` needs more than `cat` had, and that is counted as well.
  host.slots.makeRoom()
  expect(host.kernel.memoryHeld()).toBe(0)
  expect(host.kernel.audit()).toEqual([])
})
testReleased("a script that runs the same programs again and again keeps them all", async () => {
  const host = await boot()
  const loop = (times: number) =>
    sh(host, `for i in $(seq ${times}); do clear; echo a | cat; seq 1; echo b | wc -c; done`)
  await loop(2)
  const { made } = host.slots.counts
  const { out } = await loop(3)
  expect(out).toBe(`${CLEARED}a\n1\n2\n`.repeat(3))
  expect(host.slots.counts.made).toBe(made)
  expect(host.slots.counts.wrong).toEqual([])
})
