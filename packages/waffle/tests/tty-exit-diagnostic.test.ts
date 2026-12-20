import { BrowserProcessBroker } from "../browser/process-broker.js"
import { expect, onTestFinished, test } from "bun:test"
import { createRuntime, type RuntimeTerminal } from "../index.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.js"

function checkedRuntime() {
  const errors: unknown[] = []
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    processHost: (options) =>
      new BrowserProcessBroker({
        ...options,
        onError(error) {
          errors.push(error)
        },
      }),
  })
  onTestFinished(async () => {
    await runtime.dispose()
    expect(errors).toEqual([])
  })
  return runtime
}
const PROGRAM = "/bin/throw"
const DIAGNOSTIC = "Uncaught WebAssembly.Exception"
const MARKER = "!"

async function transcript(terminal: RuntimeTerminal): Promise<string> {
  // Echo after the result marks the end of the command's output without racing master close.
  expect(terminal.write(new TextEncoder().encode(MARKER))).toBe(1)
  const reader = terminal.output.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.endsWith(MARKER)) {
    const { value, done } = await reader.read()
    if (done) throw new Error("terminal ended before echo")
    text += decoder.decode(value, { stream: true })
  }
  return text
}

for (const [target, memory] of [
  ["single", '(memory (export "memory") 1)'],
  [
    "threads",
    `(import "wasi" "thread-spawn" (func (param i32) (result i32)))
     (import "env" "memory" (memory 2 512 shared))
     (export "memory" (memory 0))
     (func (export "wasi_thread_start") (param i32 i32))`,
  ],
] as const) {
  test(
    `an uncaught Wasm exception reaches both captured stderr and a PTY (${target})`,
    async () => {
      const source = await compileWat(
        "throw.wat",
        `(module ${memory} (tag $error) (func (export "_start") (throw $error)))`,
      )
      const runtime = checkedRuntime()

      await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 })
      const deadlineMs = CHILD_LIMIT_MS
      const captured = await runtime.run(PROGRAM, [], { deadlineMs })
      expect(captured.exit).toMatchObject({ kind: "exited", code: 1 })
      expect(new TextDecoder().decode(captured.stderr.bytes)).toBe(`${DIAGNOSTIC}\n`)

      const terminal = runtime.openTerminal()
      onTestFinished(() => terminal.close())
      const attached = await runtime.run(PROGRAM, [], { terminal, deadlineMs })
      expect(attached.exit).toEqual(captured.exit)
      expect(await transcript(terminal)).toBe(`${DIAGNOSTIC}\r\n${MARKER}`)
    },
    testCap(2),
  )
}

const FIRST = "before"
const BEFORE_THROW = `
  (i32.store (i32.const 8) (i32.const 64))
  (i32.store (i32.const 12) (i32.const ${FIRST.length}))
  (if (call $write (i32.const 2) (i32.const 8) (i32.const 1) (i32.const 16))
    (then unreachable))`

async function runAttached(declarations: string, body: string) {
  const source = await compileWat(
    "attached.wat",
    `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32)(result i32)))
    ${declarations}
    (tag $error)
    (data (i32.const 64) "${FIRST}")
    (func (export "_start") ${body}))`,
  )
  const runtime = checkedRuntime()

  await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 })
  const terminal = runtime.openTerminal()
  onTestFinished(() => terminal.close())
  const result = await runtime.run(PROGRAM, [], { terminal, deadlineMs: CHILD_LIMIT_MS })
  expect(result.exit).toMatchObject({ kind: "exited", code: 1 })
  return { runtime, output: await transcript(terminal) }
}

test(
  "a secondary's first use of stderr is the winning diagnostic, after main's write",
  async () => {
    const { output } = await runAttached(
      `
   (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
   (import "env" "memory" (memory 2 512 shared))
   (export "memory" (memory 0))
   (func (export "wasi_thread_start") (param i32 i32) (throw $error))`,
      `${BEFORE_THROW}
    (if (i32.lt_s (call $spawn (i32.const 0)) (i32.const 1)) (then unreachable))
    (drop (memory.atomic.wait32 (i32.const 0) (i32.const 0) (i64.const -1)))`,
    )
    expect(output).toBe(`${FIRST}${DIAGNOSTIC}\r\n${MARKER}`)
  },
  testCap(),
)

for (const append of [false, true]) {
  test(
    `guest redirection keeps the diagnostic off the PTY (append=${append})`,
    async () => {
      const { runtime, output } = await runAttached(
        `
    (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "fd_renumber" (func $move (param i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "fd_seek" (func $seek (param i32 i64 i32 i32)(result i32)))
    (memory (export "memory") 1)
    (data (i32.const 80) "log")`,
        `
    (if (call $open (i32.const 3) (i32.const 0) (i32.const 80) (i32.const 3) (i32.const 1)
       (i64.const 68) (i64.const 0) (i32.const ${Number(append)}) (i32.const 32)) (then unreachable))
    (if (call $move (i32.load (i32.const 32)) (i32.const 2)) (then unreachable))
    ${BEFORE_THROW}
    (if (call $seek (i32.const 2) (i64.const 0) (i32.const 0) (i32.const 40)) (then unreachable))
    (throw $error)`,
      )
      expect(output).toBe(MARKER)
      const bytes = await runtime.filesystem.readFile("/log")
      expect(new TextDecoder().decode(bytes!)).toBe(`${append ? FIRST : ""}${DIAGNOSTIC}\n`)
    },
    testCap(),
  )
}

test(
  "two threads competing to report exit 1 deliver one diagnostic",
  async () => {
    const { output } = await runAttached(
      `
    (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
    (import "env" "memory" (memory 2 512 shared))
    (export "memory" (memory 0))
    (func $fail
      (drop (i32.atomic.rmw.add (i32.const 0) (i32.const 1)))
      (drop (memory.atomic.notify (i32.const 0) (i32.const 1)))
      (drop (memory.atomic.wait32 (i32.const 0) (i32.const 1) (i64.const -1)))
      (throw $error))
    (func (export "wasi_thread_start") (param i32 i32) (call $fail))`,
      `(if (i32.lt_s (call $spawn (i32.const 0)) (i32.const 1)) (then unreachable))
     (call $fail)`,
    )
    expect(output).toBe(`${DIAGNOSTIC}\r\n${MARKER}`)
  },
  testCap(),
)

for (const turn of ["exit", "exec"]) {
  test(
    "a trap after child " + turn + " uses parent stderr even before local restore",
    async () => {
      const runtime = checkedRuntime()
      const child = "/bin/done"
      const request = JSON.stringify({
        executable: child,
        argv: [child],
        cwd: "/",
        env: {},
        exactDescriptors: true,
      })
      await runtime.filesystem.writeFile(
        child,
        await compileWat(
          "done.wat",
          '(module (memory (export "memory") 1) (func (export "_start")))',
        ),
        { mode: 0o755 },
      )
      const commit =
        turn === "exit"
          ? "(call $exit (i32.const 0))"
          : `(call $exec (i32.const 1024)(i32.const ${request.length}))`
      const source = await compileWat(
        "landing.wat",
        `(module
    (import "runtime_proc" "fork_begin" (func $begin (result i32)))
    (import "runtime_proc" "fork_exit" (func $exit (param i32)(result i32)))
    (import "runtime_proc" "fork_restore" (func $restore (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32)(result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32)(result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 1024) "${request.replaceAll('"', "\\22")}")
    (tag $error)
    (func (export "_start")
      (if (call $begin) (then unreachable))
      (if (call $close (i32.const 2)) (then unreachable))
      (if (i32.ne ${commit} (i32.const 1)) (then unreachable))
      (throw $error)))`,
      )
      await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 })
      const result = await runtime.run(PROGRAM, [], { deadlineMs: CHILD_LIMIT_MS })
      expect(result.exit).toMatchObject({ kind: "exited", code: 1 })
      expect(new TextDecoder().decode(result.stderr.bytes)).toBe(DIAGNOSTIC + "\n")
    },
    testCap(),
  )
}
