/** What a person does at a terminal. */
import { BASH, DASH, PROMPT, type TerminalCase } from "../case.ts"

/** Long enough that the program is in its loop. */
const COMPUTES_MS = 600
const ENDS_WITHIN_MS = 10_000
const INTERRUPTED = 130
const CTRL_C = "\x03"

/** Lets a line run for a while, presses Ctrl-C, and wants a prompt, the status, and a shell that still works. */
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
      await terminal.type(`echo go; ${line}\n`)
      await terminal.see(`${first}\r\n`)
      await new Promise((resolve) => setTimeout(resolve, COMPUTES_MS))
      await terminal.type(CTRL_C)
      await terminal.see(PROMPT, ENDS_WITHIN_MS)
      await terminal.type("echo status $?\n")
      await terminal.see(`status ${INTERRUPTED}\r\n`)
      await terminal.type("(echo a fork) | cat\n")
      await terminal.see("a fork\r\n")
    },
  }
}
const FIBONACCI = "f = lambda n: n if n < 2 else f(n-1) + f(n-2)"
const cases: readonly TerminalCase[] = [
  interrupted("in a loop of dash", DASH, "while :; do :; done"),
  interrupted("in a loop of bash", BASH, "while :; do :; done"),
  interrupted("in a pipeline that computes", DASH, "echo a | sed ':a;ba'"),
  interrupted("in a fork of bash", BASH, "(while :; do :; done)"),
  interrupted("while a program reads", DASH, "cat"),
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
]
export default cases
