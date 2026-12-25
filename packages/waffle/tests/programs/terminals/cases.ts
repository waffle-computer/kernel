/** What a person does at a terminal. */
import { BASH, DASH, PROMPT, type TerminalCase } from "../case.ts"

/** So that the program is not only at the start of its loop. */
const COMPUTES_MS = 300
const INTERRUPTED = 130
const CTRL_C = "\x03"
/** One alone may come at a moment when the handler can run. */
const PRESSES = 20

/**
 * Lets a line run for a while, presses Ctrl-C, and wants a prompt, the status, and a shell that still works.
 * The program itself says that it has begun. Ctrl-C while a shell still starts it can leave it running, on Linux too.
 */
function interrupted(
  name: string,
  argv: readonly string[],
  line: string,
  { first = "go", python = false } = {},
): TerminalCase {
  return {
    name: `Ctrl-C ${name}`,
    argv,
    python,
    async talk(terminal) {
      await terminal.see(PROMPT)
      await terminal.type(`${line}\n`)
      await terminal.see(`${first}\r\n`)
      await new Promise((resolve) => setTimeout(resolve, COMPUTES_MS))
      await terminal.type(CTRL_C)
      await terminal.see(PROMPT)
      await terminal.type("echo status $?\n")
      await terminal.see(`status ${INTERRUPTED}\r\n`)
      await terminal.type("(echo a fork) | cat\n")
      await terminal.see("a fork\r\n")
    },
  }
}
const FIBONACCI = "f = lambda n: n if n < 2 else f(n-1) + f(n-2)"
const cases: readonly TerminalCase[] = [
  interrupted("in a loop of dash", DASH, "echo go; while :; do :; done"),
  interrupted("in a loop of bash", BASH, "echo go; while :; do :; done"),
  interrupted("in a pipeline that computes", DASH, "echo a | sed -u 's/a/go/p;:a;ba'"),
  interrupted("in a fork of bash", BASH, "(echo go; while :; do :; done)"),
  interrupted("while a program reads", DASH, "(echo go; exec cat)"),
  interrupted(
    "in a loop of Python",
    DASH,
    "python3 -c 'print(\"in\", flush=True)\nwhile True: pass'",
    {
      first: "in",
      python: true,
    },
  ),
  interrupted("deep in Python", BASH, `python3 -c '${FIBONACCI}\nprint("in", flush=True); f(60)'`, {
    first: "in",
    python: true,
  }),
  {
    name: "Ctrl-C while the C library holds its lock",
    async talk(terminal) {
      await terminal.see(PROMPT)
      await terminal.type(`fills-memory ${PRESSES}; echo status $?\n`)
      for (let press = 0; press < PRESSES; press++) {
        await terminal.see(`pressed ${press}\r\n`)
        await terminal.type(CTRL_C)
      }
      await terminal.see(`pressed ${PRESSES}\r\nstatus 0\r\n`)
    },
  },
]
export default cases
