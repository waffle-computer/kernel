import wabt from "wabt"
import { RebootCommand } from "../../core/control/boot-types.js"
import { EINVAL, ENOSYS } from "../../core/control/errno.ts"
import { NET_DOMAIN_UNIX, NET_TYPE_STREAM } from "../../browser/net/socket-lane-layout.js"
import { SigchldCode } from "../../proc/directory/admission.js"
import { Signal, WaitIdOptions, WaitIdType } from "../../proc/types.js"
import { consoleWriterWat, Ending, QUEUE } from "./console-writer.js"

const ENCODER = new TextEncoder()
const FD_ROOT = 3
const INVALID_REBOOT_CMD = 0xdeadbeef

export const BOOT_GUEST_PATHS = Object.freeze({
  initOpfsSync: "/sbin/init-opfs-sync",
  initLifecycle: "/sbin/init-lifecycle",
  initHalt: "/sbin/init-halt",
  initCrash: "/sbin/init-crash",
  initConsoleOutput: "/sbin/init-console-output",
  initLocalCreds: "/sbin/init-local-creds",
  initLocalCredsNext: "/sbin/init-local-creds-next",
  localCredsChild: "/bin/local-creds-child",
  midparent: "/bin/midparent",
  orphan: "/bin/orphan",
  sleeper: "/bin/sleeper",
  broadcaster: "/bin/broadcaster",
  libraryCheck: "/bin/library-check",
} as const)

export const BOOT_LOCAL_SOCKET_NAME = "boot-host.sock"

export type BootBrowserGuests = Record<string, Uint8Array<ArrayBuffer>>

function watEscape(text: string): string {
  let out = ""
  for (const byte of ENCODER.encode(text)) {
    out += `\\${byte.toString(16).padStart(2, "0")}`
  }
  return out
}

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

function initOpfsSyncWat(): string {
  const consolePath = "dev/console"
  const procStatusPath = "proc/self/status"
  const persistPath = "persisted.txt"
  const persistPayload = "synced-via-pid1\n"
  const consoleBanner = "opfs-console-ok\n"
  return `(module
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_fs" "sync" (func $sync (result i32)))
    (import "runtime_proc" "process_id" (func $getpid (result i32)))
    (import "runtime_proc" "parent_process_id" (func $getppid (result i32)))
    (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "${watEscape(consolePath)}")
    (data (i32.const 1120) "${watEscape(procStatusPath)}")
    (data (i32.const 1216) "${watEscape(persistPath)}")
    (data (i32.const 1312) "${watEscape(persistPayload)}")
    (data (i32.const 1408) "${watEscape(consoleBanner)}")
    (func (export "_start")
      (local $fd i32)
      (if (i32.ne (call $getpid) (i32.const 1)) (then (call $proc_exit (i32.const 11))))
      (if (i32.ne (call $getppid) (i32.const 0)) (then (call $proc_exit (i32.const 12))))

      ;; Read /proc/1/status and verify non-empty bytes (RIGHT_FD_READ = 2)
      (if (i32.ne
        (call $path_open
          (i32.const ${FD_ROOT}) (i32.const 1)
          (i32.const 1120) (i32.const ${procStatusPath.length})
          (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0)
          (i32.const 2048))
        (i32.const 0))
        (then (call $proc_exit (i32.const 13))))
      (local.set $fd (i32.load (i32.const 2048)))
      (i32.store (i32.const 2064) (i32.const 4096))
      (i32.store (i32.const 2068) (i32.const 512))
      (if (i32.ne (call $fd_read (local.get $fd) (i32.const 2064) (i32.const 1) (i32.const 2080)) (i32.const 0))
        (then (call $proc_exit (i32.const 14))))
      (drop (call $fd_close (local.get $fd)))
      (if (i32.le_u (i32.load (i32.const 2080)) (i32.const 16))
        (then (call $proc_exit (i32.const 15))))

      ;; Open and overwrite /persisted.txt (oflags = TRUNC = 8, RIGHT_FD_WRITE = 64)
      (if (i32.ne
        (call $path_open
          (i32.const ${FD_ROOT}) (i32.const 1)
          (i32.const 1216) (i32.const ${persistPath.length})
          (i32.const 8) (i64.const 64) (i64.const 0) (i32.const 0)
          (i32.const 2048))
        (i32.const 0))
        (then (call $proc_exit (i32.const 16))))
      (local.set $fd (i32.load (i32.const 2048)))
      (i32.store (i32.const 2064) (i32.const 1312))
      (i32.store (i32.const 2068) (i32.const ${persistPayload.length}))
      (if (i32.ne (call $fd_write (local.get $fd) (i32.const 2064) (i32.const 1) (i32.const 2088)) (i32.const 0))
        (then (call $proc_exit (i32.const 17))))
      (drop (call $fd_close (local.get $fd)))

      ;; Sync filesystem to OPFS via runtime_fs.sync()
      (if (i32.ne (call $sync) (i32.const 0)) (then (call $proc_exit (i32.const 18))))

      ;; Open /dev/console and write banner + /proc/1/status snapshot (RIGHT_FD_READ|RIGHT_FD_WRITE = 66)
      (if (i32.ne
        (call $path_open
          (i32.const ${FD_ROOT}) (i32.const 1)
          (i32.const 1024) (i32.const ${consolePath.length})
          (i32.const 0) (i64.const 66) (i64.const 0) (i32.const 0)
          (i32.const 2048))
        (i32.const 0))
        (then (call $proc_exit (i32.const 19))))
      (local.set $fd (i32.load (i32.const 2048)))
      (i32.store (i32.const 2064) (i32.const 1408))
      (i32.store (i32.const 2068) (i32.const ${consoleBanner.length}))
      (i32.store (i32.const 2072) (i32.const 4096))
      (i32.store (i32.const 2076) (i32.load (i32.const 2080)))
      (drop (call $fd_write (local.get $fd) (i32.const 2064) (i32.const 2) (i32.const 2084)))
      (drop (call $fd_close (local.get $fd)))

      (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
      (call $proc_exit (i32.const 0))
    )
  )`
}

function initLifecycleWat(): string {
  const spawnMid = JSON.stringify({
    executable: BOOT_GUEST_PATHS.midparent,
    argv: [BOOT_GUEST_PATHS.midparent],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  const spawnSleeper = JSON.stringify({
    executable: BOOT_GUEST_PATHS.sleeper,
    argv: [BOOT_GUEST_PATHS.sleeper],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  const spawnBroadcaster = JSON.stringify({
    executable: BOOT_GUEST_PATHS.broadcaster,
    argv: [BOOT_GUEST_PATHS.broadcaster],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  return `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "${watEscape(spawnMid)}")
    (data (i32.const 1536) "${watEscape(spawnSleeper)}")
    (data (i32.const 2048) "${watEscape(spawnBroadcaster)}")
    (func (export "_start")
      (local $mid i32)
      (local $sleeper i32)
      (local $broadcaster i32)
      ;; Invalid reboot returns -EINVAL
      (if (i32.ne (call $reboot (i32.const ${INVALID_REBOOT_CMD | 0})) (i32.const ${-EINVAL}))
        (then (call $proc_exit (i32.const 21))))

      ;; Spawn midparent -> orphan, reap both
      (local.set $mid (call $spawn (i32.const 1024) (i32.const ${spawnMid.length})))
      (if (i32.le_s (local.get $mid) (i32.const 0)) (then (call $proc_exit (i32.const 22))))
      (if (i32.ne
        (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $mid) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 3072))
        (i32.const 0))
        (then (call $proc_exit (i32.const 23))))
      ;; Reap reparented orphan via waitid(P_ALL)
      (if (i32.ne
        (call $waitid (i32.const ${WaitIdType.P_ALL}) (i32.const 0) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 3072))
        (i32.const 0))
        (then (call $proc_exit (i32.const 24))))
      (if (i32.ne (i32.load (i32.const 3076)) (i32.const ${SigchldCode.CLD_EXITED}))
        (then (call $proc_exit (i32.add (i32.const 200) (i32.load (i32.const 3076))))))
      (if (i32.ne (i32.load (i32.const 3080)) (i32.const 77))
        (then (call $proc_exit (i32.add (i32.const 100) (i32.load (i32.const 3080))))))

      ;; Spawn sleeper + broadcaster; broadcaster sends kill(-1, SIGTERM)
      (local.set $sleeper (call $spawn (i32.const 1536) (i32.const ${spawnSleeper.length})))
      (if (i32.le_s (local.get $sleeper) (i32.const 0)) (then (call $proc_exit (i32.const 26))))
      (local.set $broadcaster (call $spawn (i32.const 2048) (i32.const ${spawnBroadcaster.length})))
      (if (i32.le_s (local.get $broadcaster) (i32.const 0)) (then (call $proc_exit (i32.const 27))))
      (if (i32.ne
        (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $broadcaster) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 3072))
        (i32.const 0))
        (then (call $proc_exit (i32.const 28))))
      (if (i32.ne
        (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $sleeper) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 3072))
        (i32.const 0))
        (then (call $proc_exit (i32.const 29))))
      ;; sleeper must be killed by SIGTERM (code=CLD_KILLED, status=SIGTERM)
      (if (i32.ne (i32.load (i32.const 3076)) (i32.const ${SigchldCode.CLD_KILLED})) (then (call $proc_exit (i32.const 30))))
      (if (i32.ne (i32.load (i32.const 3080)) (i32.const ${Signal.SIGTERM})) (then (call $proc_exit (i32.const 31))))

      (drop (call $reboot (i32.const ${RebootCommand.AUTOBOOT | 0})))
      (call $proc_exit (i32.const 0))
    )
  )`
}

function initHaltWat(): string {
  return `(module
    (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (drop (call $reboot (i32.const ${RebootCommand.HALT_SYSTEM | 0})))
    )
  )`
}

function initCrashWat(): string {
  const spawnSleeper = JSON.stringify({
    executable: BOOT_GUEST_PATHS.sleeper,
    argv: [BOOT_GUEST_PATHS.sleeper],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  return `(module
    (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "${watEscape(spawnSleeper)}")
    (func (export "_start")
      (drop (call $spawn (i32.const 1024) (i32.const ${spawnSleeper.length})))
      ${sleepMsWat(40)}
      unreachable
    )
  )`
}

function midparentWat(): string {
  const spawnOrphan = JSON.stringify({
    executable: BOOT_GUEST_PATHS.orphan,
    argv: [BOOT_GUEST_PATHS.orphan],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  return `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "${watEscape(spawnOrphan)}")
    (func (export "_start")
      (if (i32.le_s (call $spawn (i32.const 1024) (i32.const ${spawnOrphan.length})) (i32.const 0))
        (then (call $proc_exit (i32.const 1))))
      (call $proc_exit (i32.const 0))
    )
  )`
}

function orphanWat(): string {
  return `(module
    (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "parent_process_id" (func $getppid (result i32)))
    (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
    (import "runtime_proc" "probe_process" (func $probe (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (local $i i32)
      (block $done
        (loop $spin
          (br_if $done (i32.eq (call $getppid) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (if (i32.ge_u (local.get $i) (i32.const 400)) (then (call $proc_exit (i32.const 51))))
          ${sleepMsWat(10)}
          (br $spin)
        )
      )
      (if (i32.ne (call $probe (i32.const 1)) (i32.const 0)) (then (call $proc_exit (i32.const 52))))
      (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGKILL})) (i32.const 0))
        (then (call $proc_exit (i32.const 53))))
      (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGTERM})) (i32.const 0))
        (then (call $proc_exit (i32.const 54))))
      (if (i32.ne (call $kill (i32.const 1) (i32.const ${Signal.SIGSTOP})) (i32.const 0))
        (then (call $proc_exit (i32.const 55))))
      (call $proc_exit (i32.const 77))
    )
  )`
}

const SLEEPER_WAT = `(module
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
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

const BROADCASTER_WAT = `(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (if (i32.ne (call $kill (i32.const -1) (i32.const ${Signal.SIGTERM})) (i32.const 0))
      (then (call $proc_exit (i32.const 61))))
    (call $proc_exit (i32.const 0))
  )
)`

const LIBRARY_CHECK_WAT = `(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_fs" "sync" (func $sync (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (if (i32.ne (call $sync) (i32.const 0)) (then (call $proc_exit (i32.const 71))))
    (if (i32.ne (call $kill (i32.const -1) (i32.const 0)) (i32.const ${-ENOSYS}))
      (then (call $proc_exit (i32.const 72))))
    (if (i32.ne (call $kill (i32.const -1) (i32.const ${Signal.SIGTERM})) (i32.const ${-ENOSYS}))
      (then (call $proc_exit (i32.const 73))))
    (if (i32.ne (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})) (i32.const ${-ENOSYS}))
      (then (call $proc_exit (i32.const 74))))
    (call $proc_exit (i32.const 0))
  )
)`

function localCredsGuests(): Record<string, string> {
  const sockPath = `/${BOOT_LOCAL_SOCKET_NAME}`
  const wireHex = `\\${NET_DOMAIN_UNIX.toString(16).padStart(2, "0")}${watEscape(sockPath)}`
  const wireLen = 1 + sockPath.length
  const dialSnippet = (errBase: number) => `
    (if (i32.ne (call $socket (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const 32)) (i32.const 0))
      (then (call $proc_exit (i32.const ${errBase}))))
    (if (i32.ne (call $connect (i32.load (i32.const 32)) (i32.const 128) (i32.const ${wireLen})) (i32.const 0))
      (then (call $proc_exit (i32.const ${errBase + 1}))))
    (drop (call $fd_close (i32.load (i32.const 32))))
  `
  const spawnChild = JSON.stringify({
    executable: BOOT_GUEST_PATHS.localCredsChild,
    argv: [BOOT_GUEST_PATHS.localCredsChild],
    env: {},
    cwd: "/",
    job: -1,
    fds: [],
  })
  const execNext = JSON.stringify({
    executable: BOOT_GUEST_PATHS.initLocalCredsNext,
    argv: [BOOT_GUEST_PATHS.initLocalCredsNext],
    env: {},
    cwd: "/",
    exactDescriptors: true,
  })
  return {
    [BOOT_GUEST_PATHS.localCredsChild]: `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 128) "${wireHex}")
      (func (export "_start") ${dialSnippet(81)} (call $proc_exit (i32.const 0)))
    )`,
    [BOOT_GUEST_PATHS.initLocalCreds]: `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 128) "${wireHex}")
      (data (i32.const 512) "${watEscape(spawnChild)}")
      (data (i32.const 1024) "${watEscape(execNext)}")
      (func (export "_start")
        (local $child i32)
        ${dialSnippet(83)}
        (local.set $child (call $spawn (i32.const 512) (i32.const ${spawnChild.length})))
        (if (i32.le_s (local.get $child) (i32.const 1)) (then (call $proc_exit (i32.const 85))))
        (if (i32.ne (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $child) (i32.const ${WaitIdOptions.WEXITED}) (i32.const 2048)) (i32.const 0))
          (then (call $proc_exit (i32.const 86))))
        (drop (call $exec (i32.const 1024) (i32.const ${execNext.length})))
        (call $proc_exit (i32.const 87))
      )
    )`,
    [BOOT_GUEST_PATHS.initLocalCredsNext]: `(module
      (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
      (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 128) "${wireHex}")
      (func (export "_start")
        ${dialSnippet(88)}
        (drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))
        (call $proc_exit (i32.const 0))
      )
    )`,
  }
}

export async function compilePid1BootBrowserGuests(): Promise<BootBrowserGuests> {
  const compiler = await wabt()
  const sources: Record<string, string> = {
    [BOOT_GUEST_PATHS.initOpfsSync]: initOpfsSyncWat(),
    [BOOT_GUEST_PATHS.initLifecycle]: initLifecycleWat(),
    [BOOT_GUEST_PATHS.initHalt]: initHaltWat(),
    [BOOT_GUEST_PATHS.initCrash]: initCrashWat(),
    [BOOT_GUEST_PATHS.initConsoleOutput]: consoleWriterWat(QUEUE, Ending.EXIT),
    ...localCredsGuests(),
    [BOOT_GUEST_PATHS.midparent]: midparentWat(),
    [BOOT_GUEST_PATHS.orphan]: orphanWat(),
    [BOOT_GUEST_PATHS.sleeper]: SLEEPER_WAT,
    [BOOT_GUEST_PATHS.broadcaster]: BROADCASTER_WAT,
    [BOOT_GUEST_PATHS.libraryCheck]: LIBRARY_CHECK_WAT,
  }
  const compiled: BootBrowserGuests = {}
  for (const [path, source] of Object.entries(sources)) {
    const parsed = compiler.parseWat(path, source)
    try {
      const binary = parsed.toBinary({}).buffer
      compiled[path] = Uint8Array.from(binary)
    } finally {
      parsed.destroy()
    }
  }
  return compiled
}
