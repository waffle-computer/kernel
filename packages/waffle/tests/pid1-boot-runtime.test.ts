import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import wabt from "wabt"
import { BootOutcomeKind, createRuntime, PowerAction, type Runtime } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { RebootCommand } from "../core/control/boot-types.js"
import { ECHILD, EINVAL, ENOSYS, EPIPE } from "../core/control/errno.ts"
import { RuntimeSignalMode } from "../core/control/signal-restart.ts"
import { NET_DOMAIN_UNIX, NET_TYPE_STREAM } from "../browser/net/socket-lane-layout.js"
import type { LocalSocketEvent } from "../browser/net/local-listener.js"
import { SigchldCode } from "../proc/directory/admission.js"
import { ProcessExitKind, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { startOwned } from "../scripts/owned-command.ts"
import { openLocalServiceSession } from "./fixtures/local-listener-session.js"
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

runtimeTest(
  "broken pipe on PID 1 returns EPIPE without killing init under default SIGPIPE, and still runs installed SIGPIPE handler",
  async (runtime) => {
    const initDefaultWat = `(module
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "x")
      (func (export "_start")
        (local $rfd i32)
        (local $wfd i32)
        (if (i32.ne (call $pipe2 (i32.const 64) (i32.const 0)) (i32.const 0))
          (then (call $exit (i32.const 11))))
        (local.set $rfd (i32.load (i32.const 64)))
        (local.set $wfd (i32.load (i32.const 68)))
        (if (i32.ne (call $fd_close (local.get $rfd)) (i32.const 0))
          (then (call $exit (i32.const 12))))
        (i32.store (i32.const 128) (i32.const 1024))
        (i32.store (i32.const 132) (i32.const 1))
        (if (i32.ne (call $fd_write (local.get $wfd) (i32.const 128) (i32.const 1) (i32.const 136)) (i32.const ${EPIPE}))
          (then (call $exit (i32.const 13))))
        (drop (call $fd_close (local.get $wfd)))
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
        (call $exit (i32.const 0))
      )
    )`
    await registerWat(runtime, "/sbin/init-sigpipe-default", initDefaultWat)
    const booted = await runtime.boot("/sbin/init-sigpipe-default")
    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.PowerOff,
    })
  },
)

runtimeTest(
  "broken pipe on PID 1 with an installed SIGPIPE handler runs the handler and returns EPIPE",
  async (runtime) => {
    const initHandledWat = `(module
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "x")
      (func (export "__waffle_signal_dispatch") (result i32)
        (local $sig i32)
        (local.set $sig (call $claim (i32.const 512)))
        (if (i32.eq (local.get $sig) (i32.const ${Signal.SIGPIPE}))
          (then
            (i32.store (i32.const 2048) (i32.add (i32.load (i32.const 2048)) (i32.const 1)))
            (return (i32.const 1))
          )
        )
        (i32.const 0)
      )
      (func (export "_start")
        (local $rfd i32)
        (local $wfd i32)
        (if (i32.lt_s (call $signal (i32.const ${Signal.SIGPIPE}) (i32.const ${RuntimeSignalMode.HANDLE})) (i32.const 0))
          (then (call $exit (i32.const 21))))
        (if (i32.ne (call $pipe2 (i32.const 64) (i32.const 0)) (i32.const 0))
          (then (call $exit (i32.const 22))))
        (local.set $rfd (i32.load (i32.const 64)))
        (local.set $wfd (i32.load (i32.const 68)))
        (drop (call $fd_close (local.get $rfd)))
        (i32.store (i32.const 128) (i32.const 1024))
        (i32.store (i32.const 132) (i32.const 1))
        (if (i32.ne (call $fd_write (local.get $wfd) (i32.const 128) (i32.const 1) (i32.const 136)) (i32.const ${EPIPE}))
          (then (call $exit (i32.const 23))))
        (if (i32.ne (i32.load (i32.const 2048)) (i32.const 1))
          (then (call $exit (i32.const 24))))
        (drop (call $fd_close (local.get $wfd)))
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
        (call $exit (i32.const 0))
      )
    )`
    await registerWat(runtime, "/sbin/init-sigpipe-handled", initHandledWat)
    const booted = await runtime.boot("/sbin/init-sigpipe-handled")
    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.PowerOff,
    })
  },
)

for (const [order, exitDelay] of [
  ["that exits with its leader", ""],
  ["that outlives its leader", sleepMsWat(300)],
] as const)
  runtimeTest(
    `orphan spawned by a processKind: thread member ${order} is reparented to PID 1 and reaped via waitid`,
    async (runtime) => {
      const childWat = `(module
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "parent_process_id" (func $getppid (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (local $i i32)
        (block $done
          (loop $spin
            (br_if $done (i32.eq (call $getppid) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (if (i32.ge_u (local.get $i) (i32.const 400)) (then (call $exit (i32.const 91))))
            ${sleepMsWat(10)}
            (br $spin)
          )
        )
        (call $exit (i32.const 88))
      )
    )`
      const spawnChildJson = JSON.stringify({
        executable: "/bin/thread-orphan-child",
        argv: ["/bin/thread-orphan-child"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
      })
      const threadWat = `(module
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnChildJson)}")
      (data (i32.const 512) "ok")
      (func (export "_start")
        (if (i32.le_s (call $spawn (i32.const 64) (i32.const ${spawnChildJson.length})) (i32.const 0))
          (then (call $exit (i32.const 31))))
        ;; Notify parent leader on inherited pipe fd 4 that child C is spawned, then exit.
        (i32.store (i32.const 520) (i32.const 512))
        (i32.store (i32.const 524) (i32.const 2))
        (drop (call $fd_write (i32.const 4) (i32.const 520) (i32.const 1) (i32.const 528)))
        ;; The leader exits once the pipe closes, so a member that sleeps now outlives it.
        (drop (call $fd_close (i32.const 4)))
        ${exitDelay}
        (call $exit (i32.const 0))
      )
    )`
      const spawnThreadJson = JSON.stringify({
        executable: "/bin/mid-thread",
        processKind: "thread",
        argv: ["/bin/mid-thread"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [{ parent: 5, child: 4 }],
      })
      const midParentWat = `(module
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
      (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnThreadJson)}")
      (func (export "_start")
        (local $rfd i32)
        (local $wfd i32)
        (local $tid i32)
        (if (i32.ne (call $pipe2 (i32.const 256) (i32.const 0)) (i32.const 0))
          (then (call $exit (i32.const 40))))
        (local.set $rfd (i32.load (i32.const 256)))
        (local.set $wfd (i32.load (i32.const 260)))
        (if (i32.ne (call $fd_dup (local.get $wfd) (i32.const 5) (i32.const 0)) (i32.const 5))
          (then (call $exit (i32.const 41))))
        (local.set $tid (call $spawn (i32.const 64) (i32.const ${spawnThreadJson.length})))
        (if (i32.le_s (local.get $tid) (i32.const 0)) (then (call $exit (i32.const 42))))
        ;; Close parent copies of write end; read until thread writes & exits (EOF).
        (drop (call $fd_close (local.get $wfd)))
        (drop (call $fd_close (i32.const 5)))
        (i32.store (i32.const 300) (i32.const 400))
        (i32.store (i32.const 304) (i32.const 16))
        (loop $drain
          (drop (call $fd_read (local.get $rfd) (i32.const 300) (i32.const 1) (i32.const 308)))
          (br_if $drain (i32.gt_u (i32.load (i32.const 308)) (i32.const 0)))
        )
        (drop (call $fd_close (local.get $rfd)))
        (call $exit (i32.const 0))
      )
    )`
      const spawnMidJson = JSON.stringify({
        executable: "/bin/mid-parent-threaded",
        argv: ["/bin/mid-parent-threaded"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
      })
      const initWat = `(module
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(spawnMidJson)}")
      (func (export "_start")
        (local $mid i32)
        (local $reaped i32)
        (local.set $mid (call $spawn (i32.const 64) (i32.const ${spawnMidJson.length})))
        (if (i32.le_s (local.get $mid) (i32.const 0)) (then (call $exit (i32.const 51))))
        (if (i32.ne (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $mid) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 512)) (i32.const 0))
          (then (call $exit (i32.const 52))))
        ;; Reap child C. It becomes a child of PID 1 when the last member of its parent is gone,
        ;; which can be after the leader's exit was reported: until then there is no child.
        (loop $reap
          (local.set $reaped (call $waitid (i32.const ${WaitIdType.P_ALL}) (i32.const 0) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 512)))
          (if (i32.eq (local.get $reaped) (i32.const ${-ECHILD})) (then
            ${sleepMsWat(10)}
            (br $reap))))
        (if (i32.ne (local.get $reaped) (i32.const 0)) (then (call $exit (i32.const 53))))
        (if (i32.ne (i32.load (i32.const 516)) (i32.const ${SigchldCode.CLD_EXITED}))
          (then (call $exit (i32.const 54))))
        (if (i32.ne (i32.load (i32.const 520)) (i32.const 88))
          (then (call $exit (i32.const 55))))
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
        (call $exit (i32.const 0))
      )
    )`

      await registerWat(runtime, "/bin/thread-orphan-child", childWat)
      await registerWat(runtime, "/bin/mid-thread", threadWat)
      await registerWat(runtime, "/bin/mid-parent-threaded", midParentWat)
      await registerWat(runtime, "/sbin/init-thread-orphan", initWat)

      const booted = await runtime.boot("/sbin/init-thread-orphan")
      expect(await booted.result).toEqual({
        kind: BootOutcomeKind.POWER_ACTION,
        action: PowerAction.PowerOff,
      })
    },
  )

runtimeTest(
  "PID 1 can exec a replacement binary, resetting signal handlers while preserving PID 1 immunity and clean exit",
  async (runtime) => {
    const execNextJson = JSON.stringify({
      executable: "/sbin/init-replacement",
      argv: ["/sbin/init-replacement"],
      env: {},
      cwd: "/",
      fds: [],
    })
    const initExecWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(execNextJson)}")
      (func (export "_start")
        ;; Install a SIGTERM handler before exec and verify installation succeeded.
        (if (i32.lt_s (call $signal (i32.const ${Signal.SIGTERM}) (i32.const ${RuntimeSignalMode.HANDLE})) (i32.const 0))
          (then (call $exit (i32.const 98))))
        (if (i32.ne (call $signal (i32.const ${Signal.SIGTERM}) (i32.const ${RuntimeSignalMode.QUERY})) (i32.const ${RuntimeSignalMode.HANDLE}))
          (then (call $exit (i32.const 97))))
        (drop (call $exec (i32.const 64) (i32.const ${execNextJson.length})))
        (call $exit (i32.const 99))
      )
    )`
    const replacementWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "process_id" (func $getpid (result i32)))
      (import "runtime_proc" "parent_process_id" (func $getppid (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (if (i32.ne (call $getpid) (i32.const 1)) (then (call $exit (i32.const 61))))
        (if (i32.ne (call $getppid) (i32.const 0)) (then (call $exit (i32.const 62))))
        ;; Verify exec reset SIGTERM back to SIG_DFL directly, and PID 1 immunity still ignores it.
        (if (i32.ne (call $signal (i32.const ${Signal.SIGTERM}) (i32.const ${RuntimeSignalMode.QUERY})) (i32.const ${RuntimeSignalMode.DEFAULT}))
          (then (call $exit (i32.const 64))))
        (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGTERM})) (i32.const 0))
          (then (call $exit (i32.const 63))))
        (call $exit (i32.const 42))
      )
    )`
    await registerWat(runtime, "/sbin/init-exec", initExecWat)
    await registerWat(runtime, "/sbin/init-replacement", replacementWat)

    const booted = await runtime.boot("/sbin/init-exec")
    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.INIT_EXITED,
      exit: { kind: ProcessExitKind.EXITED, code: 42, status: 42 },
    })
  },
)

runtimeTest(
  "PID 1 exec replacement can trigger reboot(RB_POWER_OFF) and settle BootOutcome cleanly",
  async (runtime) => {
    const execPoweroffJson = JSON.stringify({
      executable: "/sbin/init-exec-poweroff",
      argv: ["/sbin/init-exec-poweroff"],
      env: {},
      cwd: "/",
      fds: [],
    })
    const initExecWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 64) "${watEscape(execPoweroffJson)}")
      (func (export "_start")
        (drop (call $exec (i32.const 64) (i32.const ${execPoweroffJson.length})))
        (call $exit (i32.const 99))
      )
    )`
    const poweroffWat = `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (import "runtime_proc" "process_id" (func $getpid (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (if (i32.ne (call $getpid) (i32.const 1)) (then (call $exit (i32.const 71))))
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
        (call $exit (i32.const 0))
      )
    )`
    await registerWat(runtime, "/sbin/init-exec-2", initExecWat)
    await registerWat(runtime, "/sbin/init-exec-poweroff", poweroffWat)

    const booted = await runtime.boot("/sbin/init-exec-2")
    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.PowerOff,
    })
  },
)

runtimeTest(
  "closeAndDrain resolves promptly on an idle locked reader for both empty and buffered PTYs",
  async (runtime) => {
    const banner = "buffered-before-read\n"
    const markerPath = "console-buffered"
    await runtime.filesystem.writeFile(`/${markerPath}`, new Uint8Array(), { mode: 0o666 })
    const initWat = `(module
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "${watEscape(banner)}")
      (data (i32.const 1152) "${watEscape(markerPath)}")
      (data (i32.const 1216) "ok")
      (func (export "_start")
        (local $mfd i32)
        ;; Write banner to console stdout (fd 1) without anyone reading yet.
        (i32.store (i32.const 128) (i32.const 1024))
        (i32.store (i32.const 132) (i32.const ${banner.length}))
        (drop (call $fd_write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)))
        ;; Signal readiness via /console-buffered so host knows bytes are queued in the PTY.
        (drop (call $path_open
          (i32.const ${FD_ROOT}) (i32.const 1)
          (i32.const 1152) (i32.const ${markerPath.length})
          (i32.const 8) (i64.const 64) (i64.const 0) (i32.const 0)
          (i32.const 200)))
        (local.set $mfd (i32.load (i32.const 200)))
        (i32.store (i32.const 128) (i32.const 1216))
        (i32.store (i32.const 132) (i32.const 2))
        (drop (call $fd_write (local.get $mfd) (i32.const 128) (i32.const 1) (i32.const 140)))
        (drop (call $fd_close (local.get $mfd)))
        (loop $wait
          ${sleepMsWat(500)}
          (br $wait)
        )
      )
    )`
    await registerWat(runtime, "/sbin/init-idle-drain", initWat)
    const booted = await runtime.boot("/sbin/init-idle-drain")

    // 1. Empty secondary PTY with a locked reader and NO pending reader.read() call.
    const emptyTerm = booted.openTerminal({ cols: 80, rows: 24 })
    await emptyTerm.ready
    const emptyReader = emptyTerm.output.getReader()
    await emptyTerm.closeAndDrain()
    expect(await emptyReader.read()).toEqual({ value: undefined, done: true })

    // 2. Buffered console PTY with a locked reader and NO pending reader.read() call.
    let markerReady = false
    for (let i = 0; i < 400; i++) {
      const content = await runtime.filesystem.readFile(`/${markerPath}`)
      if (content && content.byteLength >= 2) {
        markerReady = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(markerReady).toBe(true)

    const consoleReader = booted.console.output.getReader()
    await booted.console.closeAndDrain()
    let drained = ""
    for (;;) {
      const next = await consoleReader.read()
      if (next.done) break
      drained += DECODER.decode(next.value, { stream: true })
    }
    drained += DECODER.decode()
    expect(drained.replaceAll("\r\n", "\n")).toContain(banner)

    expect(await booted.forceStop()).toEqual({ kind: BootOutcomeKind.STOPPED })
  },
)

test("runtime.dispose() physically terminates live init before system.result settles", async () => {
  const preview1Url = new URL("../browser/preview1-worker.ts", import.meta.url).href
  let terminateCompleted = 0
  const runtime = createRuntime({
    workers: {
      preview1: () => {
        const worker = new Worker(preview1Url)
        const originalTerminate = worker.terminate.bind(worker)
        worker.terminate = (() => {
          const stopped = new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              Promise.resolve(originalTerminate()).then(() => {
                terminateCompleted++
                resolve()
              }, reject)
            }, 30)
          })
          return stopped
        }) as unknown as Worker["terminate"]
        return worker
      },
    },
  })
  onTestFinished(() => runtime.dispose())

  const initWat = `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "INIT_READY\\n")
    (func (export "_start")
      (i32.store (i32.const 128) (i32.const 1024))
      (i32.store (i32.const 132) (i32.const 11))
      (drop (call $fd_write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)))
      (loop $wait
        ${sleepMsWat(500)}
        (br $wait)
      )
    )
  )`
  await registerWat(runtime, "/sbin/init-dispose-fence", initWat)
  const booted = await runtime.boot("/sbin/init-dispose-fence")
  const captured = collectConsole(booted.console)
  for (let i = 0; i < 400; i++) {
    if (captured.text().includes("INIT_READY")) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(captured.text()).toContain("INIT_READY")
  expect(terminateCompleted).toBe(0)

  const disposing = runtime.dispose()
  const outcome = await booted.result
  expect(outcome).toEqual({ kind: BootOutcomeKind.STOPPED })
  expect(terminateCompleted).toBeGreaterThanOrEqual(1)
  await disposing
})

test("runtime.dispose() physical termination failure propagates to system.result", async () => {
  const indexUrl = JSON.stringify(new URL("../index.ts", import.meta.url).href)
  const programsUrl = JSON.stringify(new URL("../programs/index.ts", import.meta.url).href)
  const preview1Url = JSON.stringify(new URL("../browser/preview1-worker.ts", import.meta.url).href)
  const initBytes = Array.from(
    await compileWat(`(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "INIT_READY\\n")
      (func (export "_start")
        (i32.store (i32.const 128) (i32.const 1024))
        (i32.store (i32.const 132) (i32.const 11))
        (drop (call $fd_write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)))
        (loop $wait
          ${sleepMsWat(500)}
          (br $wait)
        )
      )
    )`),
  )
  const script = `
    import assert from "node:assert/strict"
    const { createRuntime } = await import(${indexUrl})
    const { defineProgramPackage, installPrograms } = await import(${programsUrl})
    const runtime = createRuntime({
      workers: {
        preview1: () => {
          const worker = new Worker(${preview1Url})
          const originalTerminate = worker.terminate.bind(worker)
          worker.terminate = () => {
            void originalTerminate()
            throw new Error("injected worker terminate failure")
          }
          return worker
        },
      },
    })
    const bytes = new Uint8Array(${JSON.stringify(initBytes)})
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "init-dispose-fail",
        programs: [{ path: "/sbin/init-dispose-fail", source: async () => bytes }],
      }),
    ])
    const booted = await runtime.boot("/sbin/init-dispose-fail")
    const reader = booted.console.output.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    while (!seen.includes("INIT_READY")) {
      const next = await reader.read()
      if (next.done) break
      seen += decoder.decode(next.value, { stream: true })
    }
    assert.ok(seen.includes("INIT_READY"))
    const disposing = runtime.dispose()
    const [resultSettled, disposeSettled] = await Promise.allSettled([booted.result, disposing])
    assert.equal(resultSettled.status, "rejected")
    assert.equal(disposeSettled.status, "rejected")
    assert.match(
      String(resultSettled.reason),
      /injected worker terminate failure|Child physical stop failed|Runtime disposal failed/,
    )
    process.exit(0)
  `
  const run = await startOwned([process.execPath, "-e", script], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
    output: "pipe",
  }).result
  expect(run.stopped).toBe(false)
  expect(run.exitCode, run.stderr).toBe(0)
})

test("forceStop() and system.result reject promptly when Preview 1 terminate() throws without runtime.dispose()", async () => {
  const indexUrl = JSON.stringify(new URL("../index.ts", import.meta.url).href)
  const programsUrl = JSON.stringify(new URL("../programs/index.ts", import.meta.url).href)
  const preview1Url = JSON.stringify(new URL("../browser/preview1-worker.ts", import.meta.url).href)
  const initBytes = Array.from(
    await compileWat(`(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "INIT_READY\\n")
      (func (export "_start")
        (i32.store (i32.const 128) (i32.const 1024))
        (i32.store (i32.const 132) (i32.const 11))
        (drop (call $fd_write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)))
        (loop $wait
          ${sleepMsWat(500)}
          (br $wait)
        )
      )
    )`),
  )
  const script = `
    import assert from "node:assert/strict"
    import { inspect } from "node:util"
    const { createRuntime } = await import(${indexUrl})
    const { defineProgramPackage, installPrograms } = await import(${programsUrl})
    const runtime = createRuntime({
      workers: {
        preview1: () => {
          const worker = new Worker(${preview1Url})
          const originalTerminate = worker.terminate.bind(worker)
          worker.terminate = () => {
            void originalTerminate()
            throw new Error("injected forceStop terminate failure")
          }
          return worker
        },
      },
    })
    const bytes = new Uint8Array(${JSON.stringify(initBytes)})
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "init-forcestop-fail",
        programs: [{ path: "/sbin/init-forcestop-fail", source: async () => bytes }],
      }),
    ])
    const booted = await runtime.boot("/sbin/init-forcestop-fail")
    const reader = booted.console.output.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    while (!seen.includes("INIT_READY")) {
      const next = await reader.read()
      if (next.done) break
      seen += decoder.decode(next.value, { stream: true })
    }
    assert.ok(seen.includes("INIT_READY"))
    // Do NOT call runtime.dispose(): both forceStop() and booted.result must reject promptly.
    const [stopSettled, resultSettled] = await Promise.allSettled([
      booted.forceStop(),
      booted.result,
    ])
    assert.equal(stopSettled.status, "rejected")
    assert.equal(resultSettled.status, "rejected")
    assert.match(inspect(stopSettled.reason, { depth: 5 }), /injected forceStop terminate failure/)
    assert.match(inspect(resultSettled.reason, { depth: 5 }), /injected forceStop terminate failure/)
    process.exit(0)
  `
  const run = await startOwned([process.execPath, "-e", script], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
    output: "pipe",
  }).result
  expect(run.stopped).toBe(false)
  expect(run.exitCode, run.stderr).toBe(0)
})

test("process service fault rejects system.result, makes forceStop() return a rejected promise, and is not masked by runtime.dispose()", async () => {
  const indexUrl = JSON.stringify(new URL("../index.ts", import.meta.url).href)
  const programsUrl = JSON.stringify(new URL("../programs/index.ts", import.meta.url).href)
  const processOwnerUrl = JSON.stringify(
    new URL("../browser/process-owner-worker.ts", import.meta.url).href,
  )
  const initBytes = Array.from(
    await compileWat(`(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "INIT_READY\\n")
      (func (export "_start")
        (i32.store (i32.const 128) (i32.const 1024))
        (i32.store (i32.const 132) (i32.const 11))
        (drop (call $fd_write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)))
        (loop $wait
          ${sleepMsWat(500)}
          (br $wait)
        )
      )
    )`),
  )
  const script = `
    import assert from "node:assert/strict"
    const { createRuntime } = await import(${indexUrl})
    const { defineProgramPackage, installPrograms } = await import(${programsUrl})
    let ownerWorker
    const runtime = createRuntime({
      workers: {
        processOwner: () => {
          ownerWorker = new Worker(${processOwnerUrl})
          return ownerWorker
        },
      },
    })
    const bytes = new Uint8Array(${JSON.stringify(initBytes)})
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "init-owner-fault",
        programs: [{ path: "/sbin/init-owner-fault", source: async () => bytes }],
      }),
    ])
    const booted = await runtime.boot("/sbin/init-owner-fault")
    const reader = booted.console.output.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    while (!seen.includes("INIT_READY")) {
      const next = await reader.read()
      if (next.done) break
      seen += decoder.decode(next.value, { stream: true })
    }
    assert.ok(seen.includes("INIT_READY"))
    assert.ok(ownerWorker)
    // Inject a process service error after init readiness.
    ownerWorker.onerror?.({ message: "injected process service loss" })
    const resultSettled = await Promise.allSettled([booted.result])
    assert.equal(resultSettled[0].status, "rejected")
    assert.match(String(resultSettled[0].reason), /injected process service loss/)
    // forceStop() must return a rejected promise and never throw synchronously.
    let stopPromise
    assert.doesNotThrow(() => {
      stopPromise = booted.forceStop()
    })
    const stopSettled = await Promise.allSettled([stopPromise])
    assert.equal(stopSettled[0].status, "rejected")
    assert.match(String(stopSettled[0].reason), /injected process service loss/)
    // Subsequent runtime disposal must not mask the service failure as stopped.
    await runtime.dispose().catch(() => {})
    const afterDispose = await Promise.allSettled([booted.result])
    assert.equal(afterDispose[0].status, "rejected")
    assert.match(String(afterDispose[0].reason), /injected process service loss/)
    process.exit(0)
  `
  const run = await startOwned([process.execPath, "-e", script], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
    output: "pipe",
  }).result
  expect(run.stopped).toBe(false)
  expect(run.exitCode, run.stderr).toBe(0)
})

function unixWireBytes(path: string): string {
  const domainHex = `\\${NET_DOMAIN_UNIX.toString(16).padStart(2, "0")}`
  return `${domainHex}${watEscape(path)}`
}

async function nextAccepted(
  session: Awaited<ReturnType<typeof openLocalServiceSession>>,
  bootedResult: Promise<unknown>,
): Promise<Extract<LocalSocketEvent, { op: "accepted" }>> {
  const event = await Promise.race([
    session.nextEvent(),
    bootedResult.then((outcome) => {
      throw new Error(`Booted system exited before socket accept: ${JSON.stringify(outcome)}`)
    }),
  ])
  if (event.op !== "accepted") {
    throw new Error(`Expected accepted event, got ${event.op}`)
  }
  return event
}

function copyFileWat(
  srcOffset: number,
  srcLen: number,
  dstOffset: number,
  dstLen: number,
  errBase: number,
): string {
  return `
    (if (i32.ne
      (call $path_open (i32.const ${FD_ROOT}) (i32.const 1)
        (i32.const ${srcOffset}) (i32.const ${srcLen})
        (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 512))
      (i32.const 0))
      (then (call $exit (i32.const ${errBase}))))
    (local.set $rfd (i32.load (i32.const 512)))
    (i32.store (i32.const 528) (i32.const 8192))
    (i32.store (i32.const 532) (i32.const 4096))
    (if (i32.ne (call $fd_read (local.get $rfd) (i32.const 528) (i32.const 1) (i32.const 536)) (i32.const 0))
      (then (call $exit (i32.const ${errBase + 1}))))
    (drop (call $fd_close (local.get $rfd)))
    (if (i32.ne
      (call $path_open (i32.const ${FD_ROOT}) (i32.const 1)
        (i32.const ${dstOffset}) (i32.const ${dstLen})
        (i32.const 8) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 512))
      (i32.const 0))
      (then (call $exit (i32.const ${errBase + 2}))))
    (local.set $wfd (i32.load (i32.const 512)))
    (i32.store (i32.const 528) (i32.const 8192))
    (i32.store (i32.const 532) (i32.load (i32.const 536)))
    (if (i32.ne (call $fd_write (local.get $wfd) (i32.const 528) (i32.const 1) (i32.const 540)) (i32.const 0))
      (then (call $exit (i32.const ${errBase + 3}))))
    (drop (call $fd_close (local.get $wfd)))
  `
}

runtimeTest(
  "PID 1 connects to RuntimeLocalListener with credentials.pid=1, reads /proc/self/status, spawns child with childPid, and preserves pid=1 across exec",
  async (runtime) => {
    const socketName = "waffle-host.sock"
    const socketPath = `/${socketName}`
    const wireAddr = unixWireBytes(socketPath)
    const wireAddrLen = 1 + socketPath.length
    const session = await openLocalServiceSession(runtime, socketName)
    onTestFinished(() => session.close())

    const childWat = `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 256) "${wireAddr}")
      (func (export "_start")
        (if (i32.ne (call $socket (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const 64)) (i32.const 0))
          (then (call $exit (i32.const 11))))
        (if (i32.ne (call $connect (i32.load (i32.const 64)) (i32.const 256) (i32.const ${wireAddrLen})) (i32.const 0))
          (then (call $exit (i32.const 12))))
        (drop (call $fd_close (i32.load (i32.const 64))))
        (call $exit (i32.const 0))
      )
    )`

    const procSelfStatus = "proc/self/status"
    const procSelfCmdline = "proc/self/cmdline"
    const proc1Status = "proc/1/status"
    const beforeStatusOut = "before-self-status.txt"
    const childPidOut = "child-pid.bin"
    const afterStatusOut = "after-self-status.txt"
    const afterCmdlineOut = "after-self-cmdline.txt"
    const afterProc1Out = "after-proc1-status.txt"
    const spawnChildJson = JSON.stringify({
      executable: "/bin/sock-child",
      argv: ["/bin/sock-child"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
    })
    const execNextJson = JSON.stringify({
      executable: "/sbin/init-sock-next",
      argv: ["/sbin/init-sock-next", "--after-exec"],
      env: {},
      cwd: "/",
      exactDescriptors: true,
    })

    await runtime.filesystem.writeFile(`/${beforeStatusOut}`, new Uint8Array(), { mode: 0o666 })
    await runtime.filesystem.writeFile(`/${childPidOut}`, new Uint8Array(), { mode: 0o666 })
    await runtime.filesystem.writeFile(`/${afterStatusOut}`, new Uint8Array(), { mode: 0o666 })
    await runtime.filesystem.writeFile(`/${afterCmdlineOut}`, new Uint8Array(), { mode: 0o666 })
    await runtime.filesystem.writeFile(`/${afterProc1Out}`, new Uint8Array(), { mode: 0o666 })

    const initWat = `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 256) "${wireAddr}")
      (data (i32.const 1024) "${watEscape(procSelfStatus)}")
      (data (i32.const 1120) "${watEscape(beforeStatusOut)}")
      (data (i32.const 1216) "${watEscape(childPidOut)}")
      (data (i32.const 1280) "${watEscape(spawnChildJson)}")
      (data (i32.const 1600) "${watEscape(execNextJson)}")
      (func (export "_start")
        (local $rfd i32)
        (local $wfd i32)
        (local $child i32)
        ;; 1. PID 1 connects to RuntimeLocalListener
        (if (i32.ne (call $socket (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const 64)) (i32.const 0))
          (then (call $exit (i32.const 21))))
        (if (i32.ne (call $connect (i32.load (i32.const 64)) (i32.const 256) (i32.const ${wireAddrLen})) (i32.const 0))
          (then (call $exit (i32.const 22))))
        (drop (call $fd_close (i32.load (i32.const 64))))
        ;; 2. Read /proc/self/status and save it
        ${copyFileWat(1024, procSelfStatus.length, 1120, beforeStatusOut.length, 30)}
        ;; 3. Spawn child connecting to the same listener, record its pid, and reap it
        (local.set $child (call $spawn (i32.const 1280) (i32.const ${spawnChildJson.length})))
        (if (i32.le_s (local.get $child) (i32.const 1)) (then (call $exit (i32.const 40))))
        (if (i32.ne
          (call $path_open (i32.const ${FD_ROOT}) (i32.const 1)
            (i32.const 1216) (i32.const ${childPidOut.length})
            (i32.const 8) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 512))
          (i32.const 0))
          (then (call $exit (i32.const 43))))
        (local.set $wfd (i32.load (i32.const 512)))
        (i32.store (i32.const 560) (local.get $child))
        (i32.store (i32.const 528) (i32.const 560))
        (i32.store (i32.const 532) (i32.const 4))
        (if (i32.ne (call $fd_write (local.get $wfd) (i32.const 528) (i32.const 1) (i32.const 540)) (i32.const 0))
          (then (call $exit (i32.const 44))))
        (drop (call $fd_close (local.get $wfd)))
        (if (i32.ne (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $child) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 600)) (i32.const 0))
          (then (call $exit (i32.const 41))))
        (if (i32.ne (i32.load (i32.const 608)) (i32.const 0)) (then (call $exit (i32.const 42))))
        ;; 4. Exec replacement PID 1
        (drop (call $exec (i32.const 1600) (i32.const ${execNextJson.length})))
        (call $exit (i32.const 49))
      )
    )`

    const initNextWat = `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 256) "${wireAddr}")
      (data (i32.const 1024) "${watEscape(procSelfStatus)}")
      (data (i32.const 1120) "${watEscape(afterStatusOut)}")
      (data (i32.const 1216) "${watEscape(procSelfCmdline)}")
      (data (i32.const 1312) "${watEscape(afterCmdlineOut)}")
      (data (i32.const 1408) "${watEscape(proc1Status)}")
      (data (i32.const 1504) "${watEscape(afterProc1Out)}")
      (func (export "_start")
        (local $rfd i32)
        (local $wfd i32)
        ;; Post-exec PID 1 connects to the same RuntimeLocalListener
        (if (i32.ne (call $socket (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const 64)) (i32.const 0))
          (then (call $exit (i32.const 51))))
        (if (i32.ne (call $connect (i32.load (i32.const 64)) (i32.const 256) (i32.const ${wireAddrLen})) (i32.const 0))
          (then (call $exit (i32.const 52))))
        (drop (call $fd_close (i32.load (i32.const 64))))
        ${copyFileWat(1024, procSelfStatus.length, 1120, afterStatusOut.length, 60)}
        ${copyFileWat(1216, procSelfCmdline.length, 1312, afterCmdlineOut.length, 70)}
        ${copyFileWat(1408, proc1Status.length, 1504, afterProc1Out.length, 80)}
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
        (call $exit (i32.const 0))
      )
    )`

    await registerWat(runtime, "/bin/sock-child", childWat)
    await registerWat(runtime, "/sbin/init-sock", initWat)
    await registerWat(runtime, "/sbin/init-sock-next", initNextWat)

    const booted = await runtime.boot("/sbin/init-sock")
    const firstAccept = await nextAccepted(session, booted.result)
    expect(firstAccept.credentials.pid).toBe(1)
    expect(firstAccept.generation).toBe(booted.initImageGeneration)

    const childAccept = await nextAccepted(session, booted.result)
    expect(childAccept.credentials.pid).toBeGreaterThan(1)
    expect(childAccept.credentials.uid).toBe(firstAccept.credentials.uid)
    expect(childAccept.credentials.gid).toBe(firstAccept.credentials.gid)

    const execAccept = await nextAccepted(session, booted.result)
    expect(execAccept.credentials.pid).toBe(1)
    expect(execAccept.credentials.uid).toBe(firstAccept.credentials.uid)
    expect(execAccept.credentials.gid).toBe(firstAccept.credentials.gid)
    expect(execAccept.generation).toBeGreaterThan(booted.initImageGeneration)

    expect(await booted.result).toEqual({
      kind: BootOutcomeKind.POWER_ACTION,
      action: PowerAction.PowerOff,
    })

    const childPidBytes = await runtime.filesystem.readFile(`/${childPidOut}`)
    expect(childPidBytes).toBeDefined()
    const childPid = new DataView(
      childPidBytes!.buffer,
      childPidBytes!.byteOffset,
      childPidBytes!.byteLength,
    ).getInt32(0, true)
    expect(childAccept.credentials.pid).toBe(childPid)
    expect(childAccept.credentials.pid).not.toBe(1)

    const beforeStatus = DECODER.decode(await runtime.filesystem.readFile(`/${beforeStatusOut}`))
    expect(beforeStatus).toContain("Pid:\t1\n")
    expect(beforeStatus).toContain("PPid:\t0\n")

    const afterStatus = DECODER.decode(await runtime.filesystem.readFile(`/${afterStatusOut}`))
    expect(afterStatus).toContain("Pid:\t1\n")
    expect(afterStatus).toContain("PPid:\t0\n")

    const afterCmdline = DECODER.decode(await runtime.filesystem.readFile(`/${afterCmdlineOut}`))
    expect(afterCmdline).toBe("/sbin/init-sock-next\0--after-exec\0")

    const afterProc1 = DECODER.decode(await runtime.filesystem.readFile(`/${afterProc1Out}`))
    expect(afterProc1).toContain("Pid:\t1\n")
    expect(afterProc1).toContain("Name:\tinit-sock-next\n")
  },
)

runtimeTest(
  "library mode runtime.run connects to RuntimeLocalListener with its own task pid while synthetic root stays unbound",
  async (runtime) => {
    const socketName = "lib-host.sock"
    const socketPath = `/${socketName}`
    const wireAddr = unixWireBytes(socketPath)
    const wireAddrLen = 1 + socketPath.length
    const session = await openLocalServiceSession(runtime, socketName)
    onTestFinished(() => session.close())

    const clientWat = `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "process_id" (func $getpid (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 256) "${wireAddr}")
      (func (export "_start")
        (if (i32.ne (call $socket (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const 64)) (i32.const 0))
          (then (call $exit (i32.const 11))))
        (if (i32.ne (call $connect (i32.load (i32.const 64)) (i32.const 256) (i32.const ${wireAddrLen})) (i32.const 0))
          (then (call $exit (i32.const 12))))
        (drop (call $fd_close (i32.load (i32.const 64))))
        (call $exit (call $getpid))
      )
    )`
    await registerWat(runtime, "/bin/lib-sock-client", clientWat)
    const runPromise = runtime.run("/bin/lib-sock-client")
    const accepted = await nextAccepted(session, runPromise)
    const result = await runPromise
    expect(result.exit?.kind).toBe(ProcessExitKind.EXITED)
    expect(result.exit?.code).toBeDefined()
    expect(accepted.credentials.pid).toBe(result.exit!.code)
    expect(accepted.credentials.pid).toBeGreaterThan(1)
  },
)
