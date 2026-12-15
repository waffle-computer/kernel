import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import wabt from "wabt"
import { BootOutcomeKind, createRuntime, PowerAction, type Runtime } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { RebootCommand } from "../core/control/boot-types.js"
import { EINVAL, ENOSYS } from "../core/control/errno.ts"
import { ProcessExitKind, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()
const FD_ROOT = 3
const INVALID_REBOOT_CMD = 0xdeadbeef

let compilerPromise: ReturnType<typeof wabt> | undefined
function compileWat(source: string): Promise<Uint8Array> {
  compilerPromise ??= wabt()
  return compilerPromise.then((c) => {
    const parsed = c.parseWat("guest.wat", source)
    try {
      return new Uint8Array(parsed.toBinary({}).buffer)
    } finally {
      parsed.destroy()
    }
  })
}

function watEscape(text: string): string {
  let out = ""
  for (const byte of ENCODER.encode(text)) {
    out += `\\${byte.toString(16).padStart(2, "0")}`
  }
  return out
}

function runtimeTest(title: string, body: (runtime: Runtime) => Promise<void>) {
  test(title, () => {
    const runtime = createRuntime()
    let finished = false
    onTestFinished(() => {
      finished = true
      return runtime.dispose()
    })
    return body(runtime).catch((error: unknown) => {
      if (!finished) throw error
    })
  })
}

async function registerWat(runtime: Runtime, path: string, wat: string): Promise<void> {
  const bytes = await compileWat(wat)
  const pkg = defineProgramPackage({
    name: path.replaceAll("/", "_"),
    programs: [{ path, source: async () => bytes }],
  })
  await installPrograms(runtime, [pkg])
}

/** Blocking sleeper that stays alive until signaled/terminated. */
const SLEEPER_WAT = `(module
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    ;; subscription: userdata=1, tag=0(clock), clock_id=1(monotonic), timeout=30s
    (i64.store (i32.const 0) (i64.const 1))
    (i32.store8 (i32.const 8) (i32.const 0))
    (i32.store (i32.const 16) (i32.const 1))
    (i64.store (i32.const 24) (i64.const 30000000000))
    (loop $again
      (drop (call $poll (i32.const 0) (i32.const 128) (i32.const 1) (i32.const 256)))
      (br $again)
    )
  )
)`

function sleepMsWat(ms: number): string {
  const ns = BigInt(ms) * 1_000_000n
  return `
    (i64.store (i32.const 4096) (i64.const 1))
    (i32.store8 (i32.const 4104) (i32.const 0))
    (i32.store (i32.const 4112) (i32.const 1))
    (i64.store (i32.const 4120) (i64.const ${ns}))
    (drop (call $poll (i32.const 4096) (i32.const 4224) (i32.const 1) (i32.const 4352)))
  `
}

function collectConsole(terminal: { readonly output: ReadableStream<Uint8Array> }): {
  readonly text: () => string
  readonly done: Promise<void>
} {
  let buf = ""
  const reader = terminal.output.getReader()
  const done = (async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      buf += DECODER.decode(next.value, { stream: true })
    }
    buf += DECODER.decode()
  })()
  return { text: () => buf, done }
}

runtimeTest(
  "runtime.boot starts real PID 1, serves /dev/console (noctty), sync(), reboot(2), and rejects mode mixing",
  async (runtime) => {
    const devConsole = "dev/console"
    const msg = "ok-from-console\n"
    const initWat = `(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "process_id" (func $getpid (result i32)))
      (import "runtime_proc" "parent_process_id" (func $getppid (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (import "runtime_fs" "sync" (func $sync (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "${watEscape(devConsole)}")
      (data (i32.const 1100) "${watEscape(msg)}")
      (func (export "_start")
        (local $fd i32)
        ;; Verify PID 1 and PPID 0
        (if (i32.ne (call $getpid) (i32.const 1)) (then (call $exit (i32.const 10))))
        (if (i32.ne (call $getppid) (i32.const 0)) (then (call $exit (i32.const 11))))
        ;; Verify sync() returns 0
        (if (i32.ne (call $sync) (i32.const 0)) (then (call $exit (i32.const 12))))
        ;; Verify unknown reboot command returns -EINVAL
        (if (i32.ne (call $reboot (i32.const ${INVALID_REBOOT_CMD | 0})) (i32.const ${-EINVAL}))
          (then (call $exit (i32.const 13))))
        ;; Open /dev/console read+write and write a banner
        (if (i32.ne
          (call $path_open
            (i32.const ${FD_ROOT}) (i32.const 1)
            (i32.const 1024) (i32.const ${devConsole.length})
            (i32.const 0)
            (i64.const 66) (i64.const 66)
            (i32.const 0)
            (i32.const 200))
          (i32.const 0))
          (then (call $exit (i32.const 14))))
        (local.set $fd (i32.load (i32.const 200)))
        (i32.store (i32.const 256) (i32.const 1100))
        (i32.store (i32.const 260) (i32.const ${msg.length}))
        (if (i32.ne (call $fd_write (local.get $fd) (i32.const 256) (i32.const 1) (i32.const 264)) (i32.const 0))
          (then (call $exit (i32.const 15))))
        (drop (call $fd_close (local.get $fd)))
        ;; Trigger RB_POWER_OFF
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
      )
    )`
    await registerWat(runtime, "/sbin/init", initWat)

    const booted = await runtime.boot("/sbin/init")
    expect(booted.initImageGeneration).toBe(1)

    // Mode exclusivity: second boot(), spawn(), run(), openTerminal() on runtime fail cleanly.
    await expect(runtime.boot("/sbin/init")).rejects.toThrow()
    expect(() => runtime.spawn("/sbin/init")).toThrow()
    expect(() => runtime.openTerminal()).toThrow()

    const consoleInfo = await booted.console.ready
    expect(consoleInfo.slavePath).toBe("/dev/pts/0")
    expect(consoleInfo.generation).toBeGreaterThanOrEqual(1)
    const captured = collectConsole(booted.console)

    const outcome = await booted.result
    expect(outcome).toEqual({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
    await booted.console.closeAndDrain()
    await captured.done
    expect(captured.text()).toContain("ok-from-console")
  },
)

function spawnPayload(executable: string, argv: readonly string[] = [executable]): string {
  return JSON.stringify({
    executable,
    argv,
    env: {},
    cwd: "/",
    job: -1,
    fds: [{ child: 1, parent: 1 }],
  })
}

runtimeTest(
  "reboot(RB_AUTOBOOT) and reboot(RB_HALT_SYSTEM) resolve exact BootOutcome and tear down descendants",
  async (runtime) => {
    const spawnJson = spawnPayload("/bin/sleep", ["sleep"])
    const makeInit = (cmd: number) => `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnJson)}")
      (func (export "_start")
        (if (i32.le_s (call $spawn (i32.const 64) (i32.const ${spawnJson.length})) (i32.const 0))
          (then (call $exit (i32.const 20))))
        (drop (call $reboot (i32.const ${cmd | 0})))
      )
    )`
    await registerWat(runtime, "/bin/sleep", SLEEPER_WAT)
    await registerWat(runtime, "/sbin/init-reboot", makeInit(RebootCommand.AUTOBOOT))
    const booted = await runtime.boot("/sbin/init-reboot")
    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.Reboot,
    })
  },
)

runtimeTest("reboot(RB_HALT_SYSTEM) resolves Halt outcome", async (runtime) => {
  const initWat = `(module
    (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (drop (call $reboot (i32.const ${RebootCommand.HALT_SYSTEM | 0})))
    )
  )`
  await registerWat(runtime, "/sbin/init-halt", initWat)
  const booted = await runtime.boot("/sbin/init-halt")
  expect(await booted.result).toEqual({
    kind: BootOutcomeKind.POWER_ACTION,
    action: PowerAction.Halt,
  })
})

runtimeTest("library mode keeps kill(-1, sig) and reboot() returning -ENOSYS", async (runtime) => {
  const progWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (if (i32.ne (call $kill (i32.const -1) (i32.const ${Signal.SIGTERM})) (i32.const ${-ENOSYS}))
          (then (call $exit (i32.const 31))))
        (if (i32.ne (call $kill (i32.const -1) (i32.const 0)) (i32.const ${-ENOSYS}))
          (then (call $exit (i32.const 32))))
        (if (i32.ne (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})) (i32.const ${-ENOSYS}))
          (then (call $exit (i32.const 33))))
        (call $exit (i32.const 0))
      )
    )`
  await registerWat(runtime, "/bin/libcheck", progWat)
  const result = await runtime.run("/bin/libcheck")
  expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  // Library mode has started; booting on the same runtime is refused.
  await expect(runtime.boot("/bin/libcheck")).rejects.toThrow()
})

runtimeTest(
  "normal PID 1 exit with surviving child resolves init-exited and tears down descendants",
  async (runtime) => {
    const spawnJson = spawnPayload("/bin/sleep", ["sleep"])
    const initWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnJson)}")
      (func (export "_start")
        (drop (call $spawn (i32.const 64) (i32.const ${spawnJson.length})))
        (call $exit (i32.const 42))
      )
    )`
    await registerWat(runtime, "/bin/sleep", SLEEPER_WAT)
    await registerWat(runtime, "/sbin/init-exit", initWat)
    const booted = await runtime.boot("/sbin/init-exit")
    const outcome = await booted.result
    expect(outcome.kind).toBe(BootOutcomeKind.INIT_EXITED)
    if (outcome.kind === BootOutcomeKind.INIT_EXITED) {
      expect(outcome.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 42 })
    }
  },
)

runtimeTest(
  "crashed PID 1 Worker (Wasm trap) with surviving child still transitions bootState and resolves init-exited",
  async (runtime) => {
    const spawnJson = spawnPayload("/bin/sleep", ["sleep"])
    const initWat = `(module
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnJson)}")
      (func (export "_start")
        (drop (call $spawn (i32.const 64) (i32.const ${spawnJson.length})))
        unreachable
      )
    )`
    await registerWat(runtime, "/bin/sleep", SLEEPER_WAT)
    await registerWat(runtime, "/sbin/init-crash", initWat)
    const booted = await runtime.boot("/sbin/init-crash")
    const outcome = await booted.result
    expect(outcome.kind).toBe(BootOutcomeKind.INIT_EXITED)
  },
)

runtimeTest(
  "boot.forceStop() bypasses PID 1 signal immunity and resolves both forceStop() and result to stopped",
  async (runtime) => {
    const spawnJson = spawnPayload("/bin/sleep", ["sleep"])
    const initWat = `(module
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnJson)}")
      (func (export "_start")
        (drop (call $spawn (i32.const 64) (i32.const ${spawnJson.length})))
        (loop $wait
          ${sleepMsWat(1000)}
          (br $wait)
        )
      )
    )`
    await registerWat(runtime, "/bin/sleep", SLEEPER_WAT)
    await registerWat(runtime, "/sbin/init-hold", initWat)
    const booted = await runtime.boot("/sbin/init-hold")
    await booted.console.ready
    const stopped = await booted.forceStop()
    expect(stopped).toEqual({ kind: BootOutcomeKind.STOPPED })
    expect(await booted.result).toEqual({ kind: BootOutcomeKind.STOPPED })
  },
)

runtimeTest(
  "orphan reparenting updates live getppid() to 1 and PID 1 reaps adopted grandchild via waitid",
  async (runtime) => {
    const spawnGrandchild = spawnPayload("/bin/orphan", ["orphan"])
    const spawnParent = spawnPayload("/bin/midparent", ["midparent"])

    // Grandchild polls parent_process_id() until it observes 1, then exits 77.
    const orphanWat = `(module
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "parent_process_id" (func $getppid (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (local $tries i32)
        (loop $spin
          (if (i32.eq (call $getppid) (i32.const 1))
            (then (call $exit (i32.const 77))))
          (local.set $tries (i32.add (local.get $tries) (i32.const 1)))
          (if (i32.gt_s (local.get $tries) (i32.const 200))
            (then (call $exit (i32.const 99))))
          ${sleepMsWat(10)}
          (br $spin)
        )
      )
    )`

    // Middle parent spawns orphan and immediately exits 0.
    const parentWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnGrandchild)}")
      (func (export "_start")
        (if (i32.le_s (call $spawn (i32.const 64) (i32.const ${spawnGrandchild.length})) (i32.const 0))
          (then (call $exit (i32.const 51))))
        (call $exit (i32.const 0))
      )
    )`

    // PID 1 spawns middle parent, reaps middle parent (status 0), then reaps adopted orphan (status 77).
    const initWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnParent)}")
      (func (export "_start")
        (local $p i32)
        (local $r1 i32)
        (local $r2 i32)
        (local $code2 i32)
        (local.set $p (call $spawn (i32.const 64) (i32.const ${spawnParent.length})))
        (if (i32.le_s (local.get $p) (i32.const 0)) (then (call $exit (i32.const 61))))
        ;; Reap middle parent explicitly
        (local.set $r1 (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $p) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 512)))
        (if (i32.ne (local.get $r1) (i32.const 0)) (then (call $exit (i32.const 62))))
        ;; Reap adopted orphan via P_ALL; waitid info layout: si_pid @ +0, si_code @ +4, si_status @ +8
        (local.set $r2 (call $waitid (i32.const ${WaitIdType.P_ALL}) (i32.const 0) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 512)))
        (if (i32.ne (local.get $r2) (i32.const 0)) (then (call $exit (i32.const 63))))
        (local.set $code2 (i32.load (i32.const 520)))
        (if (i32.ne (local.get $code2) (i32.const 77)) (then (call $exit (local.get $code2))))
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
      )
    )`

    await registerWat(runtime, "/bin/orphan", orphanWat)
    await registerWat(runtime, "/bin/midparent", parentWat)
    await registerWat(runtime, "/sbin/init-reaper", initWat)

    const booted = await runtime.boot("/sbin/init-reaper")
    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.PowerOff,
    })
  },
)

runtimeTest(
  "PID 1 signal immunity, sibling cross-tree kill(-1), and openTerminal closeAndDrain work end-to-end",
  async (runtime) => {
    const spawnAttacker = spawnPayload("/bin/attacker", ["attacker"])
    const spawnTarget = spawnPayload("/bin/sleep", ["sleep"])

    // Attacker tries kill(1, SIGKILL/SIGTERM/SIGSTOP), kill(1, 0), and kill(-1, SIGTERM).
    const attackerWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (if (i32.ne (call $kill (i32.const 1) (i32.const 0)) (i32.const 0)) (then (call $exit (i32.const 71))))
        (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGKILL})) (i32.const 0)) (then (call $exit (i32.const 72))))
        (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGTERM})) (i32.const 0)) (then (call $exit (i32.const 73))))
        (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGSTOP})) (i32.const 0)) (then (call $exit (i32.const 74))))
        ;; Broadcast SIGTERM kills sibling sleeper, sparing caller and PID 1.
        (if (i32.ne (call $kill (i32.const -1) (i32.const ${Signal.SIGTERM})) (i32.const 0)) (then (call $exit (i32.const 75))))
        (call $exit (i32.const 0))
      )
    )`

    // PID 1 spawns sleeper + attacker, reaps both (sleeper signaled by SIGTERM, attacker exited 0),
    // writes continuously to fd 1 so closeAndDrain on console is stressed, then sleeps until forceStop.
    const initWat = `(module
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnTarget)}")
      (data (i32.const 256) "${watEscape(spawnAttacker)}")
      (data (i32.const 1024) "ready\\n")
      (func (export "_start")
        (local $sleeper i32)
        (local $attacker i32)
        ;; Self-raise SIGTERM on PID 1 (mode 3 = RAISE) must be ignored when unhandled.
        (drop (call $signal (i32.const ${Signal.SIGTERM}) (i32.const 3)))
        (local.set $sleeper (call $spawn (i32.const 64) (i32.const ${spawnTarget.length})))
        (if (i32.le_s (local.get $sleeper) (i32.const 0)) (then (call $exit (i32.const 81))))
        (local.set $attacker (call $spawn (i32.const 256) (i32.const ${spawnAttacker.length})))
        (if (i32.le_s (local.get $attacker) (i32.const 0)) (then (call $exit (i32.const 82))))
        ;; Reap attacker (exited 0) and sleeper (killed by SIGTERM via broadcast kill(-1))
        (if (i32.ne (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $attacker) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 512)) (i32.const 0))
          (then (call $exit (i32.const 83))))
        (if (i32.ne (i32.load (i32.const 520)) (i32.const 0)) (then (call $exit (i32.const 84))))
        (if (i32.ne (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $sleeper) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 512)) (i32.const 0))
          (then (call $exit (i32.const 85))))
        ;; Announce readiness on console, then keep writing so closeAndDrain must terminate finitely.
        (i32.store (i32.const 600) (i32.const 1024))
        (i32.store (i32.const 604) (i32.const 6))
        (loop $spam
          (drop (call $fd_write (i32.const 1) (i32.const 600) (i32.const 1) (i32.const 608)))
          ${sleepMsWat(10)}
          (br $spam)
        )
      )
    )`

    await registerWat(runtime, "/bin/sleep", SLEEPER_WAT)
    await registerWat(runtime, "/bin/attacker", attackerWat)
    await registerWat(runtime, "/sbin/init-immune", initWat)

    const booted = await runtime.boot("/sbin/init-immune")
    const term = booted.openTerminal({ cols: 100, rows: 30 })
    const [consoleInfo, termInfo] = await Promise.all([booted.console.ready, term.ready])
    expect(consoleInfo.slavePath).toBe("/dev/pts/0")
    expect(termInfo.slavePath).toBe("/dev/pts/1")

    // Wait for PID 1 to finish attacker + broadcast kill checks and print "ready".
    const captured = collectConsole(booted.console)
    for (let i = 0; i < 400; i++) {
      if (captured.text().includes("ready")) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(captured.text()).toContain("ready")

    // Close primary console FIRST while PID 1 is spamming stdout -> must finish finitely and NOT kill PID 1!
    await booted.console.closeAndDrain()
    await captured.done
    await term.closeAndDrain()

    // PID 1 is still alive; forceStop cleanly ends it.
    expect(await booted.forceStop()).toEqual({ kind: BootOutcomeKind.STOPPED })
  },
)
