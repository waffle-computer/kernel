import { afterEach, expect, test } from "bun:test"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import {
  threadExec,
  threadExecWithTerminal,
  execSuccessor,
  successorCode,
  successorPath,
  terminalSuccessor,
  wakingSiblingExec,
} from "./fixtures/thread-exec.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js"

const program = new ThreadedProgram()
afterEach(() => program.dispose())

for (const secondary of [false, true]) {
  test(`a ${secondary ? "secondary" : "main"} caller replaces every image including a parked sibling`, async () => {
    const command = await program.start(threadExec(secondary), undefined, [
      { path: successorPath, source: async () => execSuccessor() },
    ])
    const result = await program.settled(command)
    expect(result.exit).toMatchObject({ kind: "exited", code: successorCode })
  }, 30000)
}

test("a sibling that keeps waking from short waits does not end the process an exec replaces", async () => {
  const command = await program.start(wakingSiblingExec(), undefined, [
    { path: successorPath, source: async () => execSuccessor() },
  ])
  const result = await program.settled(command)
  expect(result.exit).toMatchObject({ kind: "exited", code: successorCode })
}, 30000)

test("a parked main replaces three sleeping siblings and returns only the successor's status", async () => {
  const { parkedExec } = await import("./fixtures/parked-exec.js")
  expect(await parkedExec(3, () => () => true)).toBe(true)
}, 30000)

test("a secondary's exact exec keeps a terminal the former main opened and never shared", async () => {
  const rights = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE
  const command = await program.start(threadExecWithTerminal(rights), undefined, [
    { path: successorPath, source: async () => terminalSuccessor() },
  ])
  const result = await program.settled(command)
  expect(result.exit).toMatchObject({ kind: "exited", code: successorCode })
}, 30000)
