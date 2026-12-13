import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import {
  WASI_COMMAND_STARTUP_INVENTORY,
  libcFixtureRoute,
  verifyLibcFixtureStartup,
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
  type WasiCommandStartupRoute,
} from "./wasi-command-startup-inventory.ts"
import { guestFixture } from "../packages/waffle/tooling/vfs-guest.ts"
import {
  cachedFixtureFiles,
  nativeComparedFixtures,
} from "../packages/waffle/tooling/libc/fixtures.ts"

const repoRoot = resolve(import.meta.dirname, "..")

test("startup inventory covers every workspace package and matches live sources", () => {
  verifyWasiCommandStartupInventory(repoRoot)
  const byId = new Map(WASI_COMMAND_STARTUP_INVENTORY.map((route) => [route.id, route]))
  assert.equal(byId.get("git-js-interpreter")?.status, "non-wasi-runtime")
  assert.equal(byId.get("waffle-vfs-benchmark-guest")?.status, "standalone-stock-wasi")
  assert.equal(byId.get("waffle-reactor-cwd-control")?.status, "standalone-stock-wasi")
  assert.equal(byId.get("waffle-proof-c-command-cwd")?.status, "shared-crt")
  assert.equal(byId.get("waffle-proof-rust-command-cwd")?.status, "shared-crt")
  for (const id of ["tar-libarchive-c", "git-wasi-upstream-c"]) {
    const route = byId.get(id)
    assert.equal(route?.producer, "c-command", id)
    assert.ok(route?.status === "shared-crt", id)
    assert.equal(route.linkedAdmission, "waffle-command-cwd.o", id)
  }
  for (const id of [
    "coreutils-utilities-crate-rust",
    "coreutils-file-ops-rust",
    "coreutils-ls-rust",
    "coreutils-sort-uniq-rust",
    "coreutils-which-rust",
    "coreutils-env-rust",
    "coreutils-checksums-crate-rust",
    "coreutils-cut-crate-rust",
    "coreutils-wc-crate-rust",
    "coreutils-date-crate-rust",
    "coreutils-clear-ncurses-c",
    "coreutils-stateless-crates-rust",
  ]) {
    assert.equal(byId.get(id)?.status, "shared-crt", id)
  }
  assert.equal(byId.get("coreutils-clear-ncurses-c")?.producer, "c-command")
  assert.deepEqual(byId.get("coreutils-stateless-crates-rust")?.commands, ["echo", "tr"])
  for (const draftId of [
    "coreutils-tee-crate-rust",
    "coreutils-sleep-crate-rust",
    "coreutils-du-crate-rust",
    "coreutils-df-probe-rust",
  ]) {
    assert.equal(byId.get(draftId)?.status, "blocked-source-draft", draftId)
  }
  assert.deepEqual(
    WASI_COMMAND_STARTUP_INVENTORY.filter(
      (route) => route.packageName === "coreutils" && route.status === "pending-cutover",
    ),
    [],
    "no coreutils route should remain silently pending-cutover",
  )
  assert.equal(byId.get("jq-upstream-c")?.producer, "c-command")
  assert.equal(byId.get("jq-upstream-c")?.status, "shared-crt")
  assert.equal(byId.get("grep-freebsd-c")?.status, "shared-crt")
  assert.equal(byId.get("awk-onetrueawk-c")?.status, "shared-crt")
  assert.equal(byId.get("diffutils-gnu-c")?.status, "shared-crt")
  assert.equal(byId.get("python-cpython-c")?.status, "shared-crt")
  assert.equal(byId.get("findutils-find-rust")?.status, "shared-crt")
  assert.equal(byId.get("findutils-xargs-rust")?.status, "shared-crt")
  assert.equal(byId.get("sed-uutils-rust")?.status, "shared-crt")
  const packaged = byId.get("ripgrep-rust")
  assert.equal(packaged?.status, "shared-crt")
  assert.equal(packaged.target, undefined)
  for (const id of ["ripgrep-threads-rust", "coreutils-dd-threads-rust"]) {
    const route = byId.get(id)
    assert.equal(route?.status, "shared-crt")
    assert.equal(route.target, "wasm32-wasip1-threads")
  }
})

test("each cached libc Wasm fixture has one startup route, including controls", () => {
  for (const file of cachedFixtureFiles()) {
    if (file.endsWith(".wasm")) libcFixtureRoute(file)
  }
  for (const name of nativeComparedFixtures)
    assert.equal(libcFixtureRoute(name).status, "shared-crt", name)
  for (const name of ["thread-signal-mask", "kill-only", "kill-only-reordered", "s3-sleep-waffle"])
    assert.equal(libcFixtureRoute(name).status, "fixture-control", name)
  for (const name of ["reactor-cwd", "stock", "libc-cloexec-stock"])
    assert.equal(libcFixtureRoute(name).status, "standalone-stock-wasi", name)
  assert.throws(() => libcFixtureRoute("unknown.wasm"), /expected exactly one libc startup route/)
})

test("the startup inventory distinguishes plain and threaded fixture links", () => {
  for (const name of [
    "threads-waffle",
    "c-threads",
    "sync",
    "io",
    "process",
    "libc-device",
    "libc-proc-threads",
  ]) {
    const route = libcFixtureRoute(name)
    assert.equal(route.status, "shared-crt", name)
    assert.equal(route.target, "wasm32-wasip1-threads", name)
  }
  const plain = libcFixtureRoute("libc-device-plain")
  assert.equal(plain.status, "shared-crt")
  assert.equal(plain.target, undefined)
})

test("inventory rejects a shared-crt route that retains a redundant per-program cwd adapter", () => {
  const parent = resolve(repoRoot, ".build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-inventory-test-"))
  try {
    mkdirSync(resolve(root, "packages/sample"), { recursive: true })
    writeFileSync(resolve(root, "packages/sample/build.ts"), "export {};\n")
    writeFileSync(
      resolve(root, "packages/sample/main.c"),
      '__attribute__((import_module("runtime_proc"), import_name("cwd"))) extern int cwd(char *, unsigned);\n',
    )
    const routes: readonly WasiCommandStartupRoute[] = [
      {
        id: "sample-c",
        packageName: "sample",
        producer: "c-command",
        commands: ["sample"],
        buildRoute: "packages/sample/build.ts",
        status: "shared-crt",
        linkedAdmission: "waffle-command-cwd.o",
        sourceFiles: ["packages/sample/main.c"],
        note: "negative control",
      },
    ]
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, routes),
      /redundant per-program C runtime_proc\.cwd import/,
    )
    writeFileSync(
      resolve(root, "packages/sample/main.rs"),
      '#[link(wasm_import_module = "runtime_proc")]\nunsafe extern "C" { fn cwd(p: *mut u8, n: usize) -> i32; }\n',
    )
    const rustCwdRoutes: readonly WasiCommandStartupRoute[] = [
      {
        id: "sample-rust-cwd",
        packageName: "sample",
        producer: "rust-command",
        commands: ["sample"],
        buildRoute: "packages/sample/build.ts",
        status: "shared-crt",
        linkedAdmission: "waffle-command-cwd.o",
        sourceFiles: ["packages/sample/main.rs"],
        note: "negative control",
      },
    ]
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, rustCwdRoutes),
      /redundant per-program Rust runtime_proc\.cwd import/,
    )
    writeFileSync(
      resolve(root, "packages/sample/main.rs"),
      'fn main() { if let Ok(p) = std::env::var("PWD") { let _ = std::env::set_current_dir(p); } }\n',
    )
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, rustCwdRoutes),
      /redundant per-program Rust PWD set_current_dir adapter/,
    )
    writeFileSync(
      resolve(root, "packages/sample/main.rs"),
      '#[link(wasm_import_module = "runtime_proc")]\nunsafe extern "C" { fn pipe(output: *mut u8) -> i32; }\n',
    )
    verifyWasiCommandStartupInventory(root, rustCwdRoutes)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("inventory rejects stale pending-cutover evidence and uninventoried packages", () => {
  const parent = resolve(repoRoot, ".build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-inventory-stale-"))
  try {
    mkdirSync(resolve(root, "packages/alpha"), { recursive: true })
    mkdirSync(resolve(root, "packages/beta"), { recursive: true })
    writeFileSync(resolve(root, "packages/alpha/main.rs"), "fn main() {}\n")
    const stale: readonly WasiCommandStartupRoute[] = [
      {
        id: "alpha",
        packageName: "alpha",
        producer: "rust-command",
        commands: ["alpha"],
        buildRoute: "packages/alpha/main.rs",
        status: "pending-cutover",
        legacyAdapter: "legacy-pwd-adapter",
        legacyEvidence: [
          {
            file: "packages/alpha/main.rs",
            pattern: /std::env::var\("PWD"\)/,
            description: "PWD read",
          },
        ],
        cutoverNote: "negative control",
      },
    ]
    assert.throws(() => verifyWasiCommandStartupInventory(root, stale), /stale inventory entry/)

    const missingPackage: readonly WasiCommandStartupRoute[] = [
      {
        id: "alpha",
        packageName: "alpha",
        producer: "host-command",
        commands: ["alpha"],
        buildRoute: "packages/alpha/main.rs",
        status: "non-wasi-runtime",
        reason: "fixture",
      },
    ]
    assert.throws(
      () => verifyWasiCommandStartupInventory(root, missingPackage),
      /packages\/beta is missing/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("inventory stock route admits the actual VFS benchmark guest and rejects runtime_proc.cwd", () => {
  const parent = resolve(repoRoot, ".build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-inventory-vfs-"))
  try {
    const vfsPath = resolve(root, "vfs-guest.wasm")
    writeFileSync(vfsPath, guestFixture())
    verifyLinkedInventoryArtifacts([{ routeId: "waffle-vfs-benchmark-guest", wasmPath: vfsPath }])

    // A stock artifact that imports runtime_proc.cwd must be rejected on the VFS stock route.
    const encoder = new TextEncoder()
    const encodeText = (value: string) => [value.length].concat(Array.from(encoder.encode(value)))
    const importBody = [1].concat(encodeText("runtime_proc"), encodeText("cwd"), [0, 0])
    const forged = Uint8Array.from(
      [0, 97, 115, 109, 1, 0, 0, 0]
        .concat([1, 4, 1, 0x60, 0, 0])
        .concat([2, importBody.length], importBody),
    )
    writeFileSync(resolve(root, "kill-only.wasm"), forged)
    writeFileSync(resolve(root, "libc-proc-threads.wasm"), forged)
    writeFileSync(resolve(root, "libc-device-plain.wasm"), guestFixture())
    assert.throws(() => verifyLibcFixtureStartup(root, ["kill-only.wasm"]), /runtime_proc\.cwd/)
    assert.throws(
      () => verifyLibcFixtureStartup(root, ["libc-device-plain.wasm"]),
      /runtime_proc\.cwd/,
    )
    assert.throws(() => verifyLibcFixtureStartup(root, ["libc-proc-threads.wasm"]), /thread-spawn/)
    // The linked check must use the fixture's startup contract rather than program admission.
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([
          {
            routeId: libcFixtureRoute("libc-proc-threads").id,
            wasmPath: resolve(root, "libc-proc-threads.wasm"),
          },
        ]),
      /thread-spawn/,
    )
    const forgedPath = resolve(root, "forged-vfs.wasm")
    writeFileSync(forgedPath, forged)
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([
          { routeId: "waffle-vfs-benchmark-guest", wasmPath: forgedPath },
        ]),
      /must not import runtime_proc\.cwd/,
    )
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([{ routeId: "coreutils-df-probe-rust", wasmPath: vfsPath }]),
      /blocked source draft cannot admit a linked Wasm artifact/,
    )

    // Stock patched-libc-* inventory routes must also reject runtime_net imports.
    const netImport = [1].concat(encodeText("runtime_net"), encodeText("socket"), [0, 0])
    const memorySection = [5, 5, 1, 1, 1, 0x80, 0x20]
    const forgedNet = Uint8Array.from(
      [0, 97, 115, 109, 1, 0, 0, 0]
        .concat([1, 4, 1, 0x60, 0, 0])
        .concat([2, netImport.length], netImport)
        .concat(memorySection),
    )
    const forgedNetPath = resolve(root, "forged-net.wasm")
    writeFileSync(forgedNetPath, forgedNet)
    assert.throws(
      () =>
        verifyLinkedInventoryArtifacts([
          { routeId: "waffle-libc-sockets-stock-control", wasmPath: forgedNetPath },
        ]),
      /must not import runtime_net\.socket;/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
