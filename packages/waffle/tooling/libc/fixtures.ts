import { join } from "node:path"
import { rustSysrootFixtureFiles } from "../../scripts/build-rust-sysroot-fixtures.ts"
import { forkCachedArtifacts, forkProcFixtures } from "../../tests/fork-libc-tooling.ts"
import { threadFixtures } from "./threads.ts"

// C fixtures built natively and as Waffle commands; both must print fixtures/<name>.expected.
export const nativeComparedFixtures = [
  "libc-posix-wiring",
  "libc-proc",
  "libc-pipe-fstat",
  "libc-descriptor-io",
  "libc-socket-poll",
  "libc-socket-unconnected",
  "libc-socket-refused-connect",
  "libc-poll-fd-state",
] as const

// Built by buildSplitLtoSjljFixtures from one -flto object, then verified on cold and warm runs.
export const sjljFixture = "libc-sjlj"
export const sjljLegacyArtifact = `${sjljFixture}-legacy.wasm`
export const s1bSignalFixture = "s1b-signal-dispatch"
export const s2aSignalFixture = "s2a-sigchld-waitid"
export const s2bSignalFixture = "s2b-sigpipe"
export const s3TimersFixture = "s3-timers-sleep"

/** The receipted Rust bundle's directory inside the fixture set, cached and verified whole. */
export const rustSysrootBundle = "rust-sysroot-fixtures"

export const nativeOracles = (nativeComparedFixtures as readonly string[]).concat(
  forkProcFixtures,
  threadFixtures.native,
  [sjljFixture, s1bSignalFixture, s2aSignalFixture, s2bSignalFixture, s3TimersFixture],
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
    "kill-only-cwd.wasm",
    sjljLegacyArtifact,
  ].concat(
    rustSysrootFixtureFiles().map((name) => join(rustSysrootBundle, name)),
    forkCachedArtifacts,
    threadFixtures.files,
    [`${s2bSignalFixture}-native`, "s3-sleep-waffle.wasm", "s3-sleep-stock.wasm"],
    (nativeComparedFixtures as readonly string[])
      .concat([sjljFixture, s1bSignalFixture, s2aSignalFixture, s3TimersFixture])
      .flatMap((name) => [`${name}.wasm`, `${name}-native`]),
  )
}
