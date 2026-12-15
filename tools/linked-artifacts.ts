import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { verifyRouteType } from "./program-fork-wasm.ts"
import { linkedImports } from "./linked-imports.ts"
import { CWD_ROUTE_IMPORT, WasmImportModule, WasiThreads, WasmJsKind } from "./wasm-format.ts"
import {
  verifyStandaloneWasiModule,
  verifyWasiGuest,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "./program-build-tools.ts"

export interface LinkedRoute {
  readonly id: string
  readonly packageName: string
  readonly commands: readonly string[]
  readonly target?: WasiTarget
  readonly sharedMemory?: boolean
  readonly admission?: string
}

export interface LinkedRouteSetOptions {
  readonly routes?: readonly LinkedRoute[]
  readonly imports?: ReadonlyMap<string, readonly string[]>
}

export const KERNEL_LINKED_ARTIFACTS: readonly LinkedRoute[] = [
  {
    id: "waffle-proof-c-command-cwd",
    packageName: "waffle",
    commands: ["command-cwd-c", "command-cwd-c-opt"],
  },
  {
    id: "waffle-libc-posix-wiring-fixture",
    packageName: "waffle",
    commands: [
      "libc-posix-wiring",
      "libc-proc",
      "libc-pipe-fstat",
      "libc-descriptor-io",
      "libc-socket-poll",
      "libc-socket-unconnected",
      "libc-socket-refused-connect",
      "libc-poll-fd-state",
    ],
  },
  {
    id: "waffle-proof-rust-command-cwd",
    packageName: "waffle",
    commands: ["command-cwd-rust", "command-cwd-rust-opt"],
  },
  {
    id: "waffle-rust-thread-sysroot-fixture",
    packageName: "waffle",
    commands: ["threads-waffle"],
    target: "wasm32-wasip1-threads",
  },
  {
    id: "waffle-c-thread-fixture",
    packageName: "waffle",
    commands: ["c-threads"],
    target: "wasm32-wasip1-threads",
  },
  {
    id: "waffle-pthread-conformance",
    packageName: "waffle",
    commands: ["sync", "io", "process"],
    target: "wasm32-wasip1-threads",
  },
  { id: "waffle-proof-c-posix-modes", packageName: "waffle", commands: ["posix-modes"] },
  {
    id: "waffle-libc-mmap-shared",
    packageName: "waffle",
    commands: ["libc-mmap-shared"],
    sharedMemory: true,
  },
  { id: "waffle-abort-command", packageName: "waffle", commands: ["abort-command"] },
  {
    id: "waffle-libc-fork-s2q",
    packageName: "waffle",
    commands: [
      "libc-fork-s2q",
      "libc-fork-s2q-O0",
      "libc-fork-s2q-O0-opt",
      "libc-fork-s2q-O2",
      "libc-fork-s2q-O2-opt",
      "libc-fork-s2q-Oz-lto",
      "libc-fork-s2q-Oz-lto-opt",
    ],
  },
  {
    id: "waffle-threaded-continuation",
    packageName: "waffle",
    commands: ["continuation-threaded"],
    target: WASI_THREADS_TARGET,
  },
  {
    id: "waffle-continuation-fork",
    packageName: "waffle",
    commands: ["continuation-fork", "continuation-fork-fixed"],
  },
  {
    id: "waffle-libc-fork-start-command",
    packageName: "waffle",
    commands: ["libc-fork-start-command", "libc-fork-proc", "libc-fork-self", "procfs-comm"],
  },
  {
    id: "waffle-libc-sockets",
    packageName: "waffle",
    commands: ["libc-sockets", "libc-udp", "libc-udp-egress", "libc-dns", "libc-udp-relay"],
  },
  { id: "waffle-s1b-signal-dispatch", packageName: "waffle", commands: ["s1b-signal-dispatch"] },
  { id: "waffle-s2a-sigchld-waitid", packageName: "waffle", commands: ["s2a-sigchld-waitid"] },
  { id: "waffle-s2b-sigpipe", packageName: "waffle", commands: ["s2b-sigpipe"] },
  { id: "waffle-s3-timers-sleep", packageName: "waffle", commands: ["s3-timers-sleep"] },
  {
    id: "waffle-libc-process",
    packageName: "waffle",
    commands: [
      "libc-process",
      "process-groups",
      "tty-libc",
      "job-control-shell",
      "libc-posix-spawn-exec",
      "libc-spawn-startup-obs",
    ],
  },
  { id: "waffle-tty-rust-layout", packageName: "waffle", commands: ["tty-rust-layout"] },
  { id: "waffle-libc-device-plain", packageName: "waffle", commands: ["libc-device-plain"] },
  {
    id: "waffle-libc-pthreads",
    packageName: "waffle",
    commands: ["libc-proc-threads", "libc-device"],
    target: "wasm32-wasip1-threads",
  },
  { id: "waffle-libc-egress-spawner", packageName: "waffle", commands: ["libc-egress-spawner"] },
  {
    id: "waffle-libc-fork-sockets",
    packageName: "waffle",
    commands: ["s1b-fork-sendmsg", "libc-fork-udp", "libc-egress"],
  },
  {
    id: "waffle-libc-fork-controls",
    packageName: "waffle",
    commands: [
      "libc-fork-single-opt",
      "libc-fork-wrapper-O2",
      "libc-fork-wrapper-Oz-lto-opt",
      "libc-fork-legacy",
      "libc-fork-bad-join",
      "libc-fork-bad-helper-boundary",
      "libc-fork-bad-eh-alloca",
    ],
  },
  {
    id: "waffle-process-only",
    packageName: "waffle",
    commands: ["kill-only", "kill-only-reordered"],
  },
  {
    id: "waffle-thread-signal-mask",
    packageName: "waffle",
    commands: ["thread-signal-mask"],
    target: "wasm32-wasip1-threads",
  },
  {
    id: "waffle-signal-pthreads",
    packageName: "waffle",
    commands: ["signal-pthreads"],
    target: "wasm32-wasip1-threads",
  },
  {
    id: "waffle-signal-controls",
    packageName: "waffle",
    commands: ["signal-members", "s3-sleep-stock", "s3-sleep-waffle"],
  },
  {
    id: "waffle-libc-sockets-pair-only",
    packageName: "waffle",
    commands: ["libc-sockets-pair-only"],
  },
  {
    id: "waffle-libc-plain-controls",
    packageName: "waffle",
    commands: ["posix-modes-plain", "spawn-builders-stock", "libc-sjlj", "libc-sjlj-legacy"],
    admission: "patched-libc-capped",
  },
  {
    id: "waffle-reactor-cwd-control",
    packageName: "waffle",
    commands: ["reactor-cwd"],
    admission: "patched-libc-capped",
  },
  {
    id: "waffle-preopen-guest",
    packageName: "waffle",
    commands: ["patched", "patched-start", "stock", "stock-start"],
    admission: "stock-wasi-no-runtime-proc",
  },
  {
    id: "waffle-libc-cloexec-stock-control",
    packageName: "waffle",
    commands: ["libc-cloexec-stock"],
    admission: "patched-libc-capped",
  },
  {
    id: "waffle-libc-sockets-stock-control",
    packageName: "waffle",
    commands: ["libc-sockets-stock", "libc-sockets-gc-unused"],
    admission: "patched-libc-capped",
  },
  {
    id: "waffle-preview1-socket-guest",
    packageName: "waffle",
    commands: ["socket"],
    admission: "patched-libc-capped",
  },
  {
    id: "waffle-abort-guest",
    packageName: "waffle",
    commands: ["abort-guest"],
    admission: "patched-libc-capped",
  },
  {
    id: "waffle-signal-guest",
    packageName: "waffle",
    commands: ["signal-guest"],
    admission: "patched-libc-signals",
  },
  { id: "waffle-command-abi-probe", packageName: "waffle", commands: ["wasi-command-guest"] },
  {
    id: "waffle-vfs-benchmark-guest",
    packageName: "waffle",
    commands: ["vfs-guest"],
    admission: "stock-wasi-no-runtime-proc",
  },
  {
    id: "waffle-gpu-fixtures",
    packageName: "waffle",
    commands: ["triangle", "scene", "async"],
    admission: "stock-wasi-no-runtime-proc",
  },
  { id: "waffle-memory-group-fixture", packageName: "waffle", commands: ["memory-group-member"] },
  {
    id: "waffle-network-wasm",
    packageName: "waffle",
    commands: ["network"],
    admission: "stock-wasi-no-runtime-proc",
  },
]

export const PROGRAM_LINKED_ARTIFACTS: readonly LinkedRoute[] = [
  { id: "tar-libarchive-c", packageName: "tar", commands: ["tar"] },
  { id: "git-wasi-upstream-c", packageName: "git-wasi", commands: ["git"] },
  { id: "grep-freebsd-c", packageName: "grep", commands: ["grep"] },
  { id: "awk-onetrueawk-c", packageName: "awk", commands: ["awk"] },
  { id: "diffutils-gnu-c", packageName: "diffutils", commands: ["diff", "cmp"] },
  { id: "python-cpython-c", packageName: "python", commands: ["python"] },
  {
    id: "coreutils-utilities-crate-rust",
    packageName: "coreutils",
    commands: ["cat", "head", "mkdir", "seq", "tail"],
  },
  {
    id: "coreutils-dd-threads-rust",
    packageName: "coreutils",
    commands: ["dd"],
    target: "wasm32-wasip1-threads",
  },
  {
    id: "coreutils-file-ops-rust",
    packageName: "coreutils",
    commands: ["cp", "mv", "nl", "rm", "touch"],
  },
  { id: "coreutils-ls-rust", packageName: "coreutils", commands: ["ls"] },
  { id: "coreutils-sort-uniq-rust", packageName: "coreutils", commands: ["sort", "uniq"] },
  { id: "coreutils-which-rust", packageName: "coreutils", commands: ["which"] },
  { id: "coreutils-env-rust", packageName: "coreutils", commands: ["env"] },
  {
    id: "coreutils-checksums-crate-rust",
    packageName: "coreutils",
    commands: [
      "b2sum",
      "cksum",
      "md5sum",
      "sha1sum",
      "sha224sum",
      "sha256sum",
      "sha384sum",
      "sha512sum",
      "sum",
    ],
  },
  { id: "coreutils-cut-crate-rust", packageName: "coreutils", commands: ["cut"] },
  { id: "coreutils-wc-crate-rust", packageName: "coreutils", commands: ["wc"] },
  { id: "coreutils-date-crate-rust", packageName: "coreutils", commands: ["date"] },
  { id: "coreutils-clear-ncurses-c", packageName: "coreutils", commands: ["clear"] },
  { id: "coreutils-stateless-crates-rust", packageName: "coreutils", commands: ["echo", "tr"] },
  { id: "findutils-find-rust", packageName: "findutils", commands: ["find"] },
  { id: "findutils-xargs-rust", packageName: "findutils", commands: ["xargs"] },
  { id: "sed-uutils-rust", packageName: "sed", commands: ["sed"] },
  { id: "ripgrep-rust", packageName: "ripgrep", commands: ["rg"] },
  {
    id: "ripgrep-threads-rust",
    packageName: "ripgrep",
    commands: ["rg"],
    target: "wasm32-wasip1-threads",
  },
  { id: "jq-upstream-c", packageName: "jq", commands: ["jq"] },
]

export const LINKED_ARTIFACTS: readonly LinkedRoute[] =
  KERNEL_LINKED_ARTIFACTS.concat(PROGRAM_LINKED_ARTIFACTS)

/** The libc cache includes optimized variants and a second copy of the Rust command. */
export function libcFixtureRoute(
  file: string,
  routes: readonly LinkedRoute[] = KERNEL_LINKED_ARTIFACTS,
): LinkedRoute {
  const command = basename(file, ".wasm")
  const matches = routes.filter(
    (route) => route.packageName === "waffle" && route.commands.includes(command),
  )
  assert.equal(matches.length, 1, `${file}: expected exactly one libc artifact contract`)
  return matches[0]!
}

/**
 * Check every cached link, including fork rejection cases and pthread fixtures with their own
 * memory limits. The producer's existing admission checks still verify each full profile.
 */
export function verifyLibcFixtureImports(
  directory: string,
  files: readonly string[],
  options: LinkedRouteSetOptions = {},
): void {
  const routes = options.routes ?? KERNEL_LINKED_ARTIFACTS
  const imports = options.imports ?? linkedImports
  for (const file of files) {
    if (file.endsWith(".wasm"))
      verifyFixtureImports(libcFixtureRoute(file, routes), resolve(directory, file), imports)
  }
}

function verifyFixtureImports(
  route: LinkedRoute,
  file: string,
  expectedImports: ReadonlyMap<string, readonly string[]> = linkedImports,
): void {
  const bytes = readFileSync(file)
  const module = new WebAssembly.Module(bytes)
  const declarations = WebAssembly.Module.imports(module)
  const imports = declarations.filter((entry) => entry.kind === WasmJsKind.Function)
  const other = declarations.filter((entry) => entry.kind !== WasmJsKind.Function)
  const importedMemory =
    route.target === WASI_THREADS_TARGET ||
    route.sharedMemory === true ||
    basename(file).endsWith("-start.wasm")
  const expectedMemory = { module: WasmImportModule.Env, name: "memory", kind: WasmJsKind.Memory }
  assert.deepEqual(other, importedMemory ? [expectedMemory] : [], "non-function imports of " + file)
  const command = route.commands.length === 1 ? route.commands[0]! : basename(file, ".wasm")
  const key = route.packageName === "waffle" ? command : route.id + "/" + command
  const expected = expectedImports.get(key)
  assert.ok(expected, "missing import contract for " + key)
  const actual = imports.map((entry) => entry.module + "." + entry.name)
  assert.deepEqual(actual.sort(), expected, "retained function imports of " + key)
  if (
    imports.some(
      (entry) => entry.module === WasmImportModule.RuntimeFs && entry.name === CWD_ROUTE_IMPORT,
    )
  )
    verifyRouteType(file, bytes)
  const threaded = imports.some(
    ({ module, name }) => module === WasiThreads.Module && name === WasiThreads.Spawn,
  )
  assert.equal(
    threaded,
    route.target === WASI_THREADS_TARGET,
    `${file}: wasi.thread-spawn import disagrees with ${route.id}`,
  )
  if (threaded) {
    assert.ok(
      WebAssembly.Module.exports(module).some(
        (entry) => entry.kind === WasmJsKind.Function && entry.name === WasiThreads.Start,
      ),
      `${file}: missing ${WasiThreads.Start} for ${route.id}`,
    )
  }
}

export function verifyProgramImports(
  family: string,
  name: string,
  path: string,
  target?: WasiTarget,
  options: LinkedRouteSetOptions = {},
) {
  const routes = options.routes ?? LINKED_ARTIFACTS
  const route = routes.find(
    (entry) =>
      entry.packageName === family && entry.commands.includes(name) && entry.target === target,
  )
  assert.ok(route, "unknown program contract " + family + "/" + name)
  verifyFixtureImports(route, path, options.imports ?? linkedImports)
}

export interface LinkedInventoryArtifact {
  readonly routeId: string
  readonly wasmPath: string
  readonly filesystemAdapter?: string
}

export function verifyLinkedInventoryArtifacts(
  artifacts: readonly LinkedInventoryArtifact[],
  options: LinkedRouteSetOptions & { readonly sdk?: string } = {},
) {
  const routes = options.routes ?? LINKED_ARTIFACTS
  const expectedImports = options.imports ?? linkedImports
  for (const artifact of artifacts) {
    const route = routes.find((r) => r.id === artifact.routeId)
    assert.ok(route, "unknown linked artifact " + artifact.routeId)
    const path = artifact.wasmPath
    if (route.admission === "stock-wasi-no-runtime-proc") {
      verifyStandaloneWasiModule(path)
      continue
    }
    verifyFixtureImports(route, path, expectedImports)
    if (route.packageName === "waffle" && route.target === WASI_THREADS_TARGET) continue
    const stock = route.admission !== undefined
    const checks = stock
      ? ({
          runtimeProc: route.admission === "patched-libc-signals" ? "signals" : "none",
          runtimeNet: "none",
        } as const)
      : {}
    verifyWasiGuest(path, {
      sdk: options.sdk,
      filesystemAdapter: artifact.filesystemAdapter,
      profile: stock ? "none" : "shared",
      ...checks,
      ...(route.target ? { target: route.target } : {}),
      ...(route.sharedMemory ? { sharedMemory: true } : {}),
    })
  }
}
