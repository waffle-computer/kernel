import { afterEach, expect, test } from "bun:test"
import wabt from "wabt"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js"
import { createRuntime } from "../runtime.js"

// The page keeps a spawn's receipt until the process exits. `exec` gives the process a new image,
// and the exit of that image must still drop the receipt: it holds the process's directory, pipe
// registry and first filesystem lane.

const HANG_MS = 30_000
const PROGRAMS = { exits: "/bin/exits", execs: "/bin/execs", execsTwice: "/bin/execs-twice" }
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanups.splice(0).toReversed()) await step()
})

const exits = `(module (memory (export "memory") 1) (func (export "_start")))`

/** Replaces itself with `executable`, and traps when `exec` returns. */
function execs(executable: string): string {
  const request = JSON.stringify({ executable, argv: [executable], env: {}, cwd: "/", fds: [] })
  return `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 64) "${request.replaceAll('"', "\\22")}")
    (func (export "_start")
      (drop (call $exec (i32.const 64) (i32.const ${request.length})))
      unreachable))`
}

async function compile(wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const module = (await wabt()).parseWat("guest.wat", wat)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}

async function fixture() {
  let broker!: BrowserProcessBroker
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    processHost: (options) => (broker = new BrowserProcessBroker(options)),
  })
  cleanups.push(() => runtime.dispose())
  const guests = {
    [PROGRAMS.exits]: exits,
    [PROGRAMS.execs]: execs(PROGRAMS.exits),
    [PROGRAMS.execsTwice]: execs(PROGRAMS.execs),
  }
  for (const [path, wat] of Object.entries(guests))
    await runtime.filesystem.writeFile(path, await compile(wat), { mode: 0o755 })
  return {
    runtime,
    receipts: () => (Reflect.get(broker, "owners") as OwnerRoots).receipts.size,
  }
}

async function until(condition: () => boolean): Promise<boolean> {
  const deadline = performance.now() + HANG_MS / 2
  while (!condition() && performance.now() < deadline) await Bun.sleep(2)
  return condition()
}

for (const [name, path] of Object.entries(PROGRAMS))
  test(
    `the exit of a program that ${name} drops its spawn receipt`,
    async () => {
      const { runtime, receipts } = await fixture()
      for (let run = 0; run < 2; run++)
        expect((await runtime.run(path)).exit).toEqual({ kind: "exited", code: 0, status: 0 })
      await until(() => receipts() === 0)
      expect(receipts()).toBe(0)
    },
    HANG_MS,
  )
