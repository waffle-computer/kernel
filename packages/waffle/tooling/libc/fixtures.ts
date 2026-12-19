import { join } from "node:path"
import { rustSysrootFixtureFiles } from "../../scripts/build-rust-sysroot-fixtures.ts"
import { continuationCachedArtifacts } from "../../tests/continuation-fork-tooling.ts"
import { forkCachedArtifacts, forkProcFixtures } from "../../tests/fork-libc-tooling.ts"
import { threadFixtures } from "./threads.ts"

// C fixtures built natively and as Waffle commands; both must print fixtures/<name>.expected.
export const nativeComparedFixtures = [
  "libc-posix-wiring",
  "libc-proc",
  "libc-pipe-fstat",
  "libc-fifo-reopen",
  "libc-descriptor-io",
  "libc-pipe-writable",
  "libc-pipe-handoff",
  "libc-socket-poll",
  "libc-socket-unconnected",
  "libc-socket-refused-connect",
  "libc-poll-fd-state",
  "libc-memfd-seals",
  "libc-linux-events",
  "libc-opath-parity",
  "libc-statfs-parity",
  "libc-signals-parity",
  "libc-clock-parity",
  "libc-resource-limits",
  "libc-ppoll",
  "libc-sched-parity",
] as const

// Only the native run is compared here. On Waffle popen-libc.test.ts and its browser runner compare
// the same expected output, because popen needs the program installed as /bin/sh as well.
export const nativeOnlyFixtures: readonly string[] = ["libc-popen"]

// Built by buildSplitLtoSjljFixtures from one -flto object, then verified on cold and warm runs.
export const sjljFixture = "libc-sjlj"
export const sjljLegacyArtifact = `${sjljFixture}-legacy.wasm`
export const s1bSignalFixture = "s1b-signal-dispatch"
export const s2aSignalFixture = "s2a-sigchld-waitid"
export const s2bSignalFixture = "s2b-sigpipe"
export const s3TimersFixture = "s3-timers-sleep"
export const sigtimedwaitFixture = "sigtimedwait-guest"

/** The receipted Rust bundle's directory inside the fixture set, cached and verified whole. */
export const rustSysrootBundle = "rust-sysroot-fixtures"

export const nativeOracles = (nativeComparedFixtures as readonly string[]).concat(
  nativeOnlyFixtures,
  forkProcFixtures,
  threadFixtures.native,
  [
    "libc-mmap-shared",
    sjljFixture,
    s1bSignalFixture,
    s2aSignalFixture,
    s2bSignalFixture,
    s3TimersFixture,
    sigtimedwaitFixture,
  ],
)

export function cachedFixtureFiles(): string[] {
  return [
    "patched.wasm",
    "patched-start.wasm",
    "stock.wasm",
    "stock-start.wasm",
    "socket.wasm",
    "wasi-command-guest.wasm",
    "command-cwd-c.wasm",
    "command-cwd-c-opt.wasm",
    "command-cwd-rust.wasm",
    "command-cwd-rust-opt.wasm",
    "reactor-cwd.wasm",
    "posix-modes.wasm",
    "posix-modes-native",
    "posix-modes-plain.wasm",
    "libc-mmap-shared.wasm",
    "libc-mmap-shared-native",
    "signal-guest.wasm",
    "signal-members.wasm",
    "signal-pthreads.wasm",
    "abort-guest.wasm",
    "abort-command.wasm",
    "libc-process.wasm",
    "libc-process-native",
    "process-groups.wasm",
    "tty-libc.wasm",
    "job-control-shell.wasm",
    "tty-rust-layout.wasm",
    "libc-posix-spawn-exec.wasm",
    "libc-posix-spawn-exec-native",
    "libc-spawn-startup-obs.wasm",
    "spawn-builders-stock.wasm",
    "libc-cloexec-stock.wasm",
    "libc-sockets.wasm",
    "libc-udp.wasm",
    "libc-udp-egress.wasm",
    "libc-dns.wasm",
    "libc-udp-relay.wasm",
    "libc-egress-spawner.wasm",
    "libc-sockets-stock.wasm",
    "libc-sockets-gc-unused.wasm",
    "libc-sockets-pair-only.wasm",
    "kill-only.wasm",
    "kill-only-reordered.wasm",
    sjljLegacyArtifact,
  ].concat(
    rustSysrootFixtureFiles().map((name) => join(rustSysrootBundle, name)),
    forkCachedArtifacts,
    continuationCachedArtifacts,
    threadFixtures.files,
    [
      `${s2bSignalFixture}-native`,
      "s3-sleep-waffle.wasm",
      "s3-sleep-stock.wasm",
      "sigprocmask-only.wasm",
    ],
    nativeOnlyFixtures.map((name) => `${name}-native`),
    (nativeComparedFixtures as readonly string[])
      .concat([
        sjljFixture,
        s1bSignalFixture,
        s2aSignalFixture,
        s3TimersFixture,
        sigtimedwaitFixture,
      ])
      .flatMap((name) => [`${name}.wasm`, `${name}-native`]),
  )
}

/** Representative links that also pass full admission beyond the startup import checks. */
export const linkedInventoryFixtures = [
  "command-cwd-c.wasm",
  "command-cwd-c-opt.wasm",
  "command-cwd-rust.wasm",
  "command-cwd-rust-opt.wasm",
  "reactor-cwd.wasm",
  "posix-modes.wasm",
  "libc-mmap-shared.wasm",
  "libc-posix-wiring.wasm",
  "socket.wasm",
  "libc-cloexec-stock.wasm",
  "patched.wasm",
  "stock.wasm",
  "wasi-command-guest.wasm",
  "signal-guest.wasm",
  "abort-guest.wasm",
  "abort-command.wasm",
  "libc-fork-s2q-O2.wasm",
  "libc-fork-s2q-Oz-lto-opt.wasm",
  "libc-fork-start-command.wasm",
  "libc-sockets.wasm",
  "libc-udp.wasm",
  "libc-udp-egress.wasm",
  "libc-dns.wasm",
  `${s1bSignalFixture}.wasm`,
  `${s2aSignalFixture}.wasm`,
  `${s2bSignalFixture}.wasm`,
  `${s3TimersFixture}.wasm`,
  `${sigtimedwaitFixture}.wasm`,
  "libc-sockets-stock.wasm",
  "libc-sockets-gc-unused.wasm",
  "libc-proc-threads.wasm",
  "tty-edge-events.wasm",
  "libc-device.wasm",
  "libc-device-plain.wasm",
  "thread-signal-mask.wasm",
  "thread-kill-signals.wasm",
  "close-visibility.wasm",
  "pipe-reads.wasm",
  "pipe-short-reads.wasm",
  "pipe-unread-bytes.wasm",
  "libc-ppoll-threads.wasm",
  "libc-memfd-seals.wasm",
  "libc-linux-events.wasm",
  "libc-resource-limits.wasm",
]
