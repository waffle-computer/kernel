import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import {
  DEFAULT_OPTIMIZER_TIMEOUT_MS,
  MAX_OPTIMIZER_TIMEOUT_MS,
  rustProcessLink,
  stageProgram,
  verifyStandaloneWasiModule,
  verifyWasiGuest,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  wasiCargoEnvironment,
  wasiSysrootCommand,
  ForkProfileMode,
  type WasiBuildRecipe,
} from "./program-build-tools.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "./shared-memory-limits.ts"
import { PAGE_BYTES } from "../packages/waffle/memory/wasm-pages.ts"
import { fixtureArchives } from "./wasi-sysroot-fixture.ts"
import {
  parseWasiLibcPin,
  WASI_TARGETS,
  WASI_THREADS_TARGET,
  wasiSysrootOutputs,
} from "./wasi-libc-install.ts"
import {
  expectedCompileFlags,
  expectedCLinkFlags,
  expectedSjljLinkFlags,
  writeFixtureSdk,
} from "./wasi-sjlj-flags-fixture.ts"

const realPinJson = readFileSync(
  resolve(import.meta.dirname, "../packages/waffle/scripts/wasi-libc.json"),
  "utf8",
)

/** A fake installer: writes each target's output contract under the requested triple. */
function fixtureBuilderScript(extra = ""): string {
  const outputs = wasiSysrootOutputs("wasm32-wasip1").map((rel) =>
    rel.replace("/wasm32-wasip1/", "/$target/"),
  )
  const outputLines = outputs
    .map((rel) => {
      const base = rel.split("/").at(-1)!
      const body = base === "libc.a" ? "fixture archive" : `fixture ${base}`
      return `[[ "\${OMIT_OBJECT:-}" == ${JSON.stringify(base)} ]] || { mkdir -p "$(dirname "$1/${rel}")"; printf ${JSON.stringify(body)} > "$1/${rel}"; }`
    })
    .concat(
      `mkdir -p "$1/share/$target" && printf '%s\\n' ${outputs.map((rel) => `"${rel}"`).join(" ")} > "$1/share/$target/sysroot-outputs.txt"`,
    )
    .join("\n")
  return `#!/bin/bash\nset -eu\n[[ "$1" == --target ]]\ntarget=$2\nshift 2\n[[ ! -e "$1" ]]\nprintf 'build\\n' >> "$PWD/builds"\n${extra}\n${outputLines}\n`
}

function fixture(run: (root: string, recipe: WasiBuildRecipe) => void) {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-tooling-test-"))
  try {
    const put = (path: string, contents: string) => {
      mkdirSync(dirname(resolve(root, path)), { recursive: true })
      writeFileSync(resolve(root, path), contents)
    }
    writeFixtureSdk(resolve(root, "sdk"))
    put("waffle/scripts/wasi-libc.json", realPinJson)
    put("waffle/scripts/build-wasi-libc.sh", fixtureBuilderScript())
    run(root, {
      root,
      waffle: resolve(root, "waffle"),
      env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, WASI_SDK_PATH: resolve(root, "sdk") },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("final Rust link uses patched WASI sysroot, clang target, no bundled libc, and memory cap", () => {
  fixture((root, recipe) => {
    const env = recipe.env
    assert.ok(env)
    env.RUSTFLAGS = "wrong libc flags"
    env.CARGO_ENCODED_RUSTFLAGS = "wrong encoded flags"
    env.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS = "wrong target flags"
    const config = wasiBuildConfiguration(recipe)
    const result = wasiBuildEnvironment(recipe, ".build/guest")
    assert.equal(result.CARGO_TARGET_DIR, resolve(root, ".build/guest"))
    assert.equal(result.CARGO_TARGET_WASM32_WASIP1_LINKER, resolve(root, "sdk/bin/clang"))
    assert.deepEqual(result.CARGO_ENCODED_RUSTFLAGS?.split("\x1f"), [
      "-C",
      "link-self-contained=no",
      "-C",
      "linker-flavor=gcc",
      "-C",
      `linker=${resolve(root, "sdk/bin/clang")}`,
      "-C",
      "link-arg=--target=wasm32-wasip1",
      "-C",
      `link-arg=--sysroot=${config.sysroot}`,
      "-C",
      "link-arg=-Wl,--max-memory=268435456",
      "-C",
      "no-redzone=yes",
      "-C",
      "link-arg=-Wl,-mllvm,-wasm-enable-sjlj",
      "-C",
      "link-arg=-Wl,-mllvm,-wasm-use-legacy-eh=false",
      "-C",
      "link-arg=-lsetjmp",
    ])
    assert.equal(result.RUSTFLAGS, undefined)
    assert.equal(result.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS, undefined)
    assert.equal(result.CC_wasm32_wasip1, result.CARGO_TARGET_WASM32_WASIP1_LINKER)
    assert.equal(
      result.CFLAGS_wasm32_wasip1,
      `--target=wasm32-wasip1 --sysroot=${config.sysroot} ` +
        "-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false -Xclang -disable-red-zone",
    )
    assert.deepEqual(config.cFlags, expectedCompileFlags)
    wasiBuildEnvironment(recipe, ".build/another-guest")
    assert.equal(readFileSync(resolve(root, "builds"), "utf8"), "build\n")
    assert.match(
      readFileSync(resolve(config.sysroot, "lib/wasm32-wasip1/libc.a"), "utf8"),
      /fixture archive/,
    )
  })
})

test("changing the pinned wasi-libc manifest builds a fresh output instead of accepting stale libc", () => {
  fixture((root, recipe) => {
    const previous = wasiBuildConfiguration(recipe)
    wasiBuildEnvironment(recipe, ".build/guest")
    const parsed = JSON.parse(realPinJson) as Record<string, unknown>
    const updated = { ...parsed, tag: "waffle-v0.1.99" }
    writeFileSync(
      resolve(root, "waffle/scripts/wasi-libc.json"),
      `${JSON.stringify(updated, null, 2)}\n`,
    )
    const changed = wasiBuildConfiguration(recipe)
    assert.notEqual(previous.sysroot, changed.sysroot)
    wasiBuildEnvironment(recipe, ".build/guest")
    assert.equal(readFileSync(resolve(root, "builds"), "utf8"), "build\nbuild\n")
  })
})

test("a threads recipe installs the pinned threads sysroot into its own cache entry", () => {
  fixture((root, recipe) => {
    const single = wasiBuildConfiguration(recipe)
    const threadsRecipe: WasiBuildRecipe = { ...recipe, target: "wasm32-wasip1-threads" }
    const threads = wasiBuildConfiguration(threadsRecipe, { profile: true })
    assert.notEqual(threads.identity, single.identity)
    assert.equal(
      threads.processObject,
      resolve(threads.sysroot, "lib/wasm32-wasip1-threads/waffle-process.o"),
    )
    const [command, args] = wasiSysrootCommand(threadsRecipe)
    execFileSync(command, args, { cwd: root, env: recipe.env, stdio: "pipe" })
    assert.equal(
      readFileSync(resolve(threads.sysroot, "lib/wasm32-wasip1-threads/libc.a"), "utf8"),
      "fixture archive",
    )
    assert.ok(!existsSync(single.sysroot))
    const cargo = wasiCargoEnvironment(threadsRecipe, ".build/guest")
    assert.equal(cargo.CARGO_TARGET_WASM32_WASIP1_THREADS_LINKER, threads.linker)
    assert.equal(cargo.CC_wasm32_wasip1_threads, threads.linker)
    assert.equal(
      cargo.CFLAGS_wasm32_wasip1_threads,
      [`--target=wasm32-wasip1-threads`, `--sysroot=${threads.sysroot}`]
        .concat(threads.cFlags)
        .join(" "),
    )
    assert.equal(
      cargo.CARGO_TARGET_WASM32_WASIP1_LINKER,
      recipe.env?.CARGO_TARGET_WASM32_WASIP1_LINKER,
    )
    assert.ok(cargo.CARGO_ENCODED_RUSTFLAGS?.includes("link-arg=--target=wasm32-wasip1-threads"))
  })
})

test("opting into libc profile appends waffle-process.o to C and Rust link args", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe)
    const shared = wasiBuildConfiguration(recipe, { profile: true })
    assert.equal(stock.sysroot, shared.sysroot)
    assert.deepEqual(stock.cLinkFlags, expectedCLinkFlags)
    assert.ok(!stock.cFlags.includes("--no-wasm-opt"))
    assert.ok(!stock.rustflags.includes("link-arg=--no-wasm-opt"))
    assert.deepEqual(shared.cLinkFlags, [shared.processObject].concat(expectedCLinkFlags))
    assert.ok(!stock.rustflags.includes(`link-arg=${rustProcessLink}`))
    assert.ok(shared.rustflags.includes(`link-arg=${rustProcessLink}`))
    // Cargo's final link runs LTO code generation and pulls libsetjmp.
    for (const flag of expectedSjljLinkFlags) {
      assert.ok(stock.rustflags.includes(`link-arg=${flag}`), flag)
    }
    const env = wasiBuildEnvironment(recipe, ".build/guest", { profile: true })
    assert.ok(env.CARGO_ENCODED_RUSTFLAGS?.includes(`link-arg=${rustProcessLink}`))
  })
})

test("opting into fork profile appends -D_WAFFLE_FORK_PROFILE, waffle-process.o and waffle-fork.o", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe)
    const forked = wasiBuildConfiguration(recipe, { profile: true, forkProfile: true })
    assert.equal(stock.sysroot, forked.sysroot)
    assert.deepEqual(forked.cFlags, expectedCompileFlags.concat("-D_WAFFLE_FORK_PROFILE"))
    assert.deepEqual(
      forked.cLinkFlags,
      [forked.processObject, forked.forkObject].concat(expectedCLinkFlags),
    )
  })
})

test("opting into sockets appends waffle-sockets.o to cLinkFlags and rustflags", () => {
  fixture((_root, recipe) => {
    const stock = wasiBuildConfiguration(recipe)
    const withSockets = wasiBuildConfiguration(recipe, { profile: true, sockets: true })
    assert.equal(stock.sysroot, withSockets.sysroot)
    assert.ok(!stock.cLinkFlags.includes(stock.socketsObject))
    assert.deepEqual(
      withSockets.cLinkFlags,
      [withSockets.processObject, withSockets.socketsObject].concat(expectedCLinkFlags),
    )
    assert.ok(withSockets.rustflags.includes(`link-arg=${withSockets.socketsObject}`))
  })
})

test("idle sleep links its object beside the continuation fork, and only there", () => {
  fixture((_root, recipe) => {
    const forkProfile = ForkProfileMode.Continuation
    const config = wasiBuildConfiguration(recipe, { forkProfile, idleSleep: true })
    const { processObject, forkObject, idleSleepObject } = config
    const link = [processObject, forkObject, idleSleepObject].concat(expectedCLinkFlags)
    assert.deepEqual(config.cLinkFlags, link)
    assert.ok(config.rustflags.includes(`link-arg=${idleSleepObject}`))
    const awake = wasiBuildConfiguration(recipe, { forkProfile })
    assert.ok(!awake.cLinkFlags.includes(idleSleepObject))
    const refused = /needs the continuation fork profile/
    for (const fork of [undefined, true] as const) {
      const options = { forkProfile: fork, idleSleep: true }
      assert.throws(() => wasiBuildConfiguration(recipe, options), refused)
    }
    const threads = { ...recipe, target: WASI_THREADS_TARGET }
    assert.throws(() => wasiBuildConfiguration(threads, { forkProfile, idleSleep: true }), refused)
  })
})

for (const object of [
  "waffle-process.o",
  "waffle-locks.o",
  "waffle-continuation-fork.o",
  "waffle-fork.o",
  "waffle-idle-sleep.o",
  "waffle-sockets.o",
  "libsetjmp.a",
  "libwasi-emulated-signal.a",
]) {
  test(`a sysroot without ${object} publishes nothing and leaves no receipt`, () => {
    fixture((_root, recipe) => {
      const config = wasiBuildConfiguration(recipe)
      recipe.env!.OMIT_OBJECT = object
      // The guarded prepare step runs in a child process; its stderr names the missing output.
      assert.throws(() => wasiBuildEnvironment(recipe, ".build/guest"), /--prepare/)
      assert.ok(!existsSync(config.directory))
      assert.ok(!existsSync(config.sysroot))
      assert.ok(!existsSync(resolve(config.directory, "recipe.sha256")))
    })
  })
}

test("an interrupted cold sysroot build publishes nothing and the next build recovers cleanly", async () => {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-tooling-interrupt-"))
  const put = (path: string, contents: string) => {
    mkdirSync(dirname(resolve(root, path)), { recursive: true })
    writeFileSync(resolve(root, path), contents)
  }
  let childPid: number | undefined
  try {
    const startedMarker = resolve(root, "started")
    writeFixtureSdk(resolve(root, "sdk"))
    put("waffle/scripts/wasi-libc.json", realPinJson)
    put(
      "waffle/scripts/build-wasi-libc.sh",
      fixtureBuilderScript(
        `if [[ "\${HANG_FIRST:-}" == "1" ]]; then\n  mkdir -p "$1/lib/wasm32-wasip1"\n  printf 'partial archive' > "$1/lib/wasm32-wasip1/libc.a"\n  printf 'started' > ${JSON.stringify(startedMarker)}\n  sleep 60\nfi`,
      ),
    )
    const recipe: WasiBuildRecipe = {
      root,
      waffle: resolve(root, "waffle"),
      env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, WASI_SDK_PATH: resolve(root, "sdk") },
    }
    const config = wasiBuildConfiguration(recipe)
    const [command, args] = wasiSysrootCommand(recipe)
    const child = spawn(command, args, {
      cwd: root,
      env: { ...recipe.env, HANG_FIRST: "1" },
      detached: true,
      stdio: "ignore",
    })
    childPid = child.pid
    const deadline = Date.now() + 10_000
    while (!existsSync(startedMarker) && Date.now() < deadline) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 10))
    }
    assert.ok(existsSync(startedMarker), "cold sysroot builder did not reach staging write")
    assert.ok(childPid !== undefined)
    process.kill(-childPid, "SIGKILL")
    await new Promise<void>((resolveExit) => child.once("close", () => resolveExit()))
    childPid = undefined

    // Hard kill during staging must not have published config.directory or sysroot.
    assert.ok(!existsSync(config.directory))
    assert.ok(!existsSync(config.sysroot))

    // Next invocation cleans stale staging directories and publishes atomically.
    wasiBuildEnvironment(recipe, ".build/guest")
    assert.ok(existsSync(resolve(config.directory, "recipe.sha256")))
    assert.ok(existsSync(resolve(config.sysroot, "lib/wasm32-wasip1/waffle-locks.o")))
    const cacheEntries = readdirSync(dirname(config.directory))
    assert.ok(!cacheEntries.some((name) => name.includes(".staging.")))
  } finally {
    killIfAlive(childPid === undefined ? undefined : -childPid)
    rmSync(root, { recursive: true, force: true })
  }
})

/** Waits for what a shell writes to a file. The shell creates the file first, so it can be empty for a moment. */
async function writtenTo(path: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  const read = () => (existsSync(path) ? readFileSync(path, "utf8") : "")
  let text = read()
  while (text === "" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
    text = read()
  }
  assert.notEqual(text, "", `timed out waiting for ${path}`)
  return text
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPidGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 10))
  }
}

function killIfAlive(target: number | undefined): void {
  if (target === undefined) return
  try {
    process.kill(target, "SIGKILL")
  } catch {}
}

test("killing only the JS helper preserves a live Bash writer's staging dir until it exits, then warm cleanup removes it", async () => {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-staging-orphan-"))
  const helperPidFile = resolve(root, "helper.pid")
  const bashPidFile = resolve(root, "bash.pid")
  const releaseFile = resolve(root, "release")
  const doneFile = resolve(root, "bash.done")
  let flockPid: number | undefined
  let bashPid: number | undefined
  try {
    const put = (path: string, contents: string) => {
      const full = resolve(root, path)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, contents)
    }
    writeFixtureSdk(resolve(root, "sdk"))
    put("waffle/scripts/wasi-libc.json", realPinJson)
    put(
      "waffle/scripts/build-wasi-libc.sh",
      fixtureBuilderScript(
        `if [[ "\${BLOCK_WRITER:-}" == "1" ]]; then\n  mkdir -p "$1/lib/wasm32-wasip1"\n  printf 'partial archive' > "$1/lib/wasm32-wasip1/libc.a"\n  printf '%s' "$$" > ${JSON.stringify(bashPidFile)}\n  printf '%s' "$PPID" > ${JSON.stringify(helperPidFile)}\n  while [[ ! -f ${JSON.stringify(releaseFile)} ]]; do sleep 0.02; done\n  printf 'late write' > "$1/late.txt"\n  printf 'done' > ${JSON.stringify(doneFile)}\nfi`,
      ),
    )
    const recipe: WasiBuildRecipe = {
      root,
      waffle: resolve(root, "waffle"),
      env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, WASI_SDK_PATH: resolve(root, "sdk") },
    }
    const config = wasiBuildConfiguration(recipe)
    const [command, args] = wasiSysrootCommand(recipe)
    const child = spawn(command, args, {
      cwd: root,
      env: { ...recipe.env, BLOCK_WRITER: "1" },
      detached: true,
      stdio: "ignore",
    })
    flockPid = child.pid
    bashPid = Number(await writtenTo(bashPidFile))
    // bash's PPID is the inner flock, whose parent is the JS helper.
    const innerFlockPid = Number(await writtenTo(helperPidFile))
    const statText = readFileSync(`/proc/${innerFlockPid}/stat`, "utf8")
    const afterComm = statText.slice(statText.lastIndexOf(")") + 2).split(" ")
    const jsHelperPid = Number(afterComm[1])
    assert.ok(jsHelperPid > 0 && jsHelperPid !== innerFlockPid)

    // Kill ONLY the JS helper PID (leaving inner flock + bash alive and holding the staging lock).
    process.kill(jsHelperPid, "SIGKILL")
    await new Promise<void>((resolveExit) => child.once("close", () => resolveExit()))
    flockPid = undefined

    // A second locked build publishes cleanly WITHOUT deleting the live writer's staging directory.
    wasiBuildEnvironment(recipe, ".build/guest")
    assert.ok(existsSync(resolve(config.directory, "recipe.sha256")))
    const cacheDir = dirname(config.directory)
    const liveStaging = readdirSync(cacheDir).filter(
      (name) => name.includes(".staging.") && !name.endsWith(".lock"),
    )
    assert.equal(liveStaging.length, 1, "live writer staging dir must not be deleted while active")

    // Release the orphaned bash writer and wait for it to exit cleanly.
    writeFileSync(releaseFile, "go")
    await writtenTo(doneFile)
    await waitForPidGone(bashPid)
    bashPid = undefined

    // Next warm run acquires the lock and removes the retired staging directory + lock file.
    wasiBuildEnvironment(recipe, ".build/guest")
    const remaining = readdirSync(cacheDir).filter((name) => name.includes(".staging."))
    assert.deepEqual(remaining, [])
  } finally {
    killIfAlive(flockPid === undefined ? undefined : -flockPid)
    killIfAlive(bashPid)
    rmSync(root, { recursive: true, force: true })
  }
})

test("explicit sysroot override verifies recipes, routes canonical overrides through canonical lock/layout, and rejects cold bad receipts", () => {
  fixture((root, baseRecipe) => {
    const overrideSysroot = resolve(root, "custom-cache/libc-sysroot")
    const overrideRecipe: WasiBuildRecipe = { ...baseRecipe, sysroot: overrideSysroot }

    // Cold explicit override cleans owned stale stages while preserving unrelated sibling backups.
    const backupDir = resolve(root, "custom-cache/libc-sysroot.staging.backup")
    const staleOwned = resolve(root, "custom-cache/libc-sysroot.staging.waffle-999999")
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(resolve(backupDir, "keep.txt"), "preserve-backup")
    mkdirSync(staleOwned, { recursive: true })
    writeFileSync(resolve(staleOwned, "old.txt"), "stale")
    wasiBuildEnvironment(overrideRecipe, ".build/guest")
    assert.ok(existsSync(resolve(overrideSysroot, "recipe.sha256")))
    assert.ok(existsSync(resolve(overrideSysroot, "lib/wasm32-wasip1/waffle-locks.o")))
    assert.equal(readFileSync(resolve(backupDir, "keep.txt"), "utf8"), "preserve-backup")
    assert.ok(!existsSync(staleOwned), "owned stale staging dir must be reclaimed")
    // Warm explicit override reuses cleanly.
    wasiBuildEnvironment(overrideRecipe, ".build/guest")

    // Cold explicit override with a mismatched adjacent receipt fails closed BEFORE building.
    const coldBadDir = resolve(root, "cold-bad-adjacent")
    const coldBadSysroot = resolve(coldBadDir, "sysroot")
    mkdirSync(coldBadDir, { recursive: true })
    writeFileSync(resolve(coldBadDir, "recipe.sha256"), "mismatch")
    const [coldBadCmd, coldBadArgs] = wasiSysrootCommand({
      ...baseRecipe,
      sysroot: coldBadSysroot,
    })
    const coldBadRun = spawnSync(coldBadCmd, coldBadArgs, {
      cwd: root,
      env: baseRecipe.env,
      encoding: "utf8",
    })
    assert.notEqual(coldBadRun.status, 0)
    assert.match(coldBadRun.stderr, /Incomplete patched libc cache/)
    assert.ok(
      !existsSync(coldBadSysroot),
      "cold build must not publish when adjacent receipt mismatches",
    )

    // Explicit override via a symlink alias to `.build/wasi-libc` uses the canonical lock and layout.
    const canonicalConfig = wasiBuildConfiguration(baseRecipe)
    const cacheParent = dirname(canonicalConfig.directory)
    mkdirSync(cacheParent, { recursive: true })
    const cacheAlias = resolve(root, "wasi-libc-alias")
    symlinkSync(cacheParent, cacheAlias)
    const aliasedSysroot = resolve(cacheAlias, canonicalConfig.identity, "sysroot")
    const [aliasCmd, aliasArgs] = wasiSysrootCommand({ ...baseRecipe, sysroot: aliasedSysroot })
    const [canonDefaultCmd, canonDefaultArgs] = wasiSysrootCommand(baseRecipe)
    assert.equal(aliasCmd, canonDefaultCmd)
    assert.deepEqual(aliasArgs, canonDefaultArgs)
    wasiBuildEnvironment({ ...baseRecipe, sysroot: aliasedSysroot }, ".build/guest")
    assert.ok(existsSync(resolve(canonicalConfig.directory, "recipe.sha256")))
    // Subsequent default invocation reuses the canonical build cleanly without rebuilding.
    const buildsBeforeDefault = readFileSync(resolve(root, "builds"), "utf8")
      .trim()
      .split("\n").length
    wasiBuildEnvironment(baseRecipe, ".build/guest")
    const buildsAfterDefault = readFileSync(resolve(root, "builds"), "utf8")
      .trim()
      .split("\n").length
    assert.equal(buildsAfterDefault, buildsBeforeDefault)

    // Tampered adjacent recipe.sha256 fails closed.
    const canonicalDir = resolve(root, "canonical-copy")
    const canonicalSysroot = resolve(canonicalDir, "sysroot")
    for (const rel of wasiSysrootOutputs()) {
      const full = resolve(canonicalSysroot, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, "ok")
    }
    const canonicalManifest = resolve(canonicalSysroot, "share/wasm32-wasip1/sysroot-outputs.txt")
    mkdirSync(dirname(canonicalManifest), { recursive: true })
    writeFileSync(canonicalManifest, `${wasiSysrootOutputs().join("\n")}\n`)
    writeFileSync(resolve(canonicalDir, "recipe.sha256"), "mismatch")
    const [mismatchCmd, mismatchArgs] = wasiSysrootCommand({
      ...baseRecipe,
      sysroot: canonicalSysroot,
    })
    const mismatchRun = spawnSync(mismatchCmd, mismatchArgs, {
      cwd: root,
      env: baseRecipe.env,
      encoding: "utf8",
    })
    assert.notEqual(mismatchRun.status, 0)
    assert.match(mismatchRun.stderr, /Incomplete patched libc cache/)

    // Unreceipted existing override directory fails closed without deleting it.
    const unreceipted = resolve(root, "unreceipted-sysroot")
    mkdirSync(unreceipted, { recursive: true })
    writeFileSync(resolve(unreceipted, "keep.txt"), "preserve")
    const [unreceiptedCmd, unreceiptedArgs] = wasiSysrootCommand({
      ...baseRecipe,
      sysroot: unreceipted,
    })
    const unreceiptedRun = spawnSync(unreceiptedCmd, unreceiptedArgs, {
      cwd: root,
      env: baseRecipe.env,
      encoding: "utf8",
    })
    assert.notEqual(unreceiptedRun.status, 0)
    assert.match(unreceiptedRun.stderr, /Unverified patched libc output/)
    assert.equal(readFileSync(resolve(unreceipted, "keep.txt"), "utf8"), "preserve")
  })
})

test("unreceipted output is neither reused nor deleted", () => {
  fixture((_root, recipe) => {
    const config = wasiBuildConfiguration(recipe)
    mkdirSync(config.sysroot, { recursive: true })
    writeFileSync(resolve(config.sysroot, "owner-data"), "preserve")
    assert.throws(() => wasiBuildEnvironment(recipe, ".build/guest"))
    assert.equal(readFileSync(resolve(config.sysroot, "owner-data"), "utf8"), "preserve")
  })
})

test("SDK discovery uses the recipe PATH and keeps explicit configuration authoritative", () => {
  fixture((root, recipe) => {
    const sdk = resolve(root, "sdk")
    const other = resolve(root, "other")
    writeFixtureSdk(other)
    const env = { PATH: resolve(other, "bin") }
    const configured = wasiBuildConfiguration(recipe)
    const discovered = wasiBuildConfiguration({ ...recipe, env })
    assert.equal(discovered.sdk, other)
    assert.notEqual(discovered.identity, configured.identity)
    assert.equal(
      wasiBuildConfiguration({ ...recipe, env: { ...env, WASI_SDK_PATH: sdk } }).identity,
      configured.identity,
    )
    const hint = /WASI_SDK_PATH.*wasi-sdk 35.0.*wasi-libc.*bin\/clang.*PATH/
    assert.throws(() => wasiBuildConfiguration({ ...recipe, env: {} }), hint)
    rmSync(resolve(sdk, "bin/clang"))
    assert.throws(
      () => wasiBuildConfiguration({ ...recipe, env: { ...env, WASI_SDK_PATH: sdk } }),
      hint,
    )
    rmSync(resolve(other, "VERSION"))
    assert.throws(() => wasiBuildConfiguration({ ...recipe, env }), hint)
  })
})

test("the SDK archive and installed build have distinct version tokens", () => {
  const pin = parseWasiLibcPin(realPinJson)
  assert.equal(pin.wasiSdkVersion, "35.0")
  assert.equal(pin.wasiSdkBuildVersion, "35.0+m")
  for (const token of ["35.0", "35.0+other", "34.0+m", "35.0+m/extra"]) {
    assert.throws(() => parseWasiLibcPin(realPinJson.replace(pin.wasiSdkBuildVersion, token)))
  }
})

test("a stock or mismatched SDK is rejected before preparing any guest", () => {
  fixture((root, recipe) => {
    const version =
      "35.0+m\nwasi-libc: 1b72a152edb3\nllvm: 5b10d2d74929\nllvm-version: 23.1.6\nconfig: cd0673eeb91c\n"
    const file = resolve(root, "sdk/VERSION")
    writeFileSync(file, version)
    assert.equal(wasiBuildConfiguration(recipe).sdk, resolve(root, "sdk"))
    for (const invalid of [
      version.replace("35.0+m", "35.0"),
      version.replace("35.0+m", "34.0+m"),
      version.replace("1b72a152edb3", "wrong"),
      version.replace("5b10d2d74929", "wrong"),
      "other\n" + version,
    ]) {
      writeFileSync(file, invalid)
      assert.throws(() => wasiBuildConfiguration(recipe), /wasi-sdk 35.0/)
    }
  })
})

/** A module importing one `(i32, i32) -> i32` function. */
function importingModule(module: string, name: string): Uint8Array {
  const text = new TextEncoder()
  const moduleBytes = Array.from(text.encode(module))
  const nameBytes = Array.from(text.encode(name))
  const imports = [1, moduleBytes.length].concat(moduleBytes, [nameBytes.length], nameBytes, [0, 0])
  return new Uint8Array(
    [
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      1,
      7,
      1,
      0x60,
      2,
      0x7f,
      0x7f,
      1,
      0x7f,
      2,
      imports.length,
    ].concat(imports),
  )
}

/** A module importing one `(i32, i32) -> i32` function with a capped 1-page memory. */
function importingModuleWithMemory(module: string, name: string): Uint8Array {
  const text = new TextEncoder()
  const moduleBytes = Array.from(text.encode(module))
  const nameBytes = Array.from(text.encode(name))
  const imports = [1, moduleBytes.length].concat(moduleBytes, [nameBytes.length], nameBytes, [0, 0])
  // Memory section (id 5): 1 memory with limits flag 1 (min=1, max=4096 pages = 256 MiB).
  const memorySection = [5, 5, 1, 1, 1, 0x80, 0x20]
  return new Uint8Array(
    [
      0,
      0x61,
      0x73,
      0x6d,
      1,
      0,
      0,
      0,
      1,
      7,
      1,
      0x60,
      2,
      0x7f,
      0x7f,
      1,
      0x7f,
      2,
      imports.length,
    ].concat(imports, memorySection),
  )
}

test("a stock link may import no runtime_fs import of Waffle's libc profile", () => {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-profile-imports-"))
  try {
    for (const name of waffleLibcProfileImports) {
      const path = resolve(root, `${name}.wasm`)
      writeFileSync(path, importingModule("runtime_fs", name))
      assert.throws(
        () => verifyStandaloneWasiModule(path),
        new RegExp(`must not import runtime_fs\\.${name};`),
      )
    }
    const other = resolve(root, "other.wasm")
    writeFileSync(other, importingModule("runtime_fs", "path_open_cooperative"))
    verifyStandaloneWasiModule(other)

    // runtime_net is rejected on standalone/stock checks, but allowed on sockets-only
    // links verified with profile: "none" (without runtimeNet: "none").
    const netOnly = resolve(root, "sockets-only.wasm")
    writeFileSync(netOnly, importingModuleWithMemory("runtime_net", "socket"))
    assert.throws(() => verifyStandaloneWasiModule(netOnly), /must not import runtime_net\.socket;/)
    assert.throws(
      () => verifyWasiGuest(netOnly, { profile: "none", runtimeNet: "none" }),
      /must not import runtime_net\.socket;/,
    )
    verifyWasiGuest(netOnly, { profile: "none", runtimeProc: "none" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("warm canonical and override receipts reject missing or mismatched sysroot-outputs.txt", () => {
  fixture((root, recipe) => {
    const expectIncomplete = (targetRecipe: WasiBuildRecipe) => {
      const [cmd, args] = wasiSysrootCommand(targetRecipe)
      const run = spawnSync(cmd, args, { cwd: root, env: targetRecipe.env, encoding: "utf8" })
      assert.notEqual(run.status, 0)
      assert.match(run.stderr, /Incomplete patched libc cache/)
    }

    const config = wasiBuildConfiguration(recipe)
    wasiBuildEnvironment(recipe, ".build/guest")
    const canonicalManifest = resolve(config.sysroot, "share/wasm32-wasip1/sysroot-outputs.txt")
    const originalManifest = readFileSync(canonicalManifest, "utf8")

    rmSync(canonicalManifest)
    expectIncomplete(recipe)
    writeFileSync(canonicalManifest, "lib/wasm32-wasip1/libc.a\n")
    expectIncomplete(recipe)
    writeFileSync(canonicalManifest, originalManifest)
    wasiBuildEnvironment(recipe, ".build/guest")

    const overrideSysroot = resolve(root, "override-sysroot")
    const overrideRecipe = { ...recipe, sysroot: overrideSysroot }
    wasiBuildEnvironment(overrideRecipe, ".build/guest")
    const overrideManifest = resolve(overrideSysroot, "share/wasm32-wasip1/sysroot-outputs.txt")

    rmSync(overrideManifest)
    expectIncomplete(overrideRecipe)
    writeFileSync(overrideManifest, "lib/wasm32-wasip1/libc.a\n")
    expectIncomplete(overrideRecipe)
    writeFileSync(overrideManifest, originalManifest)
    wasiBuildEnvironment(overrideRecipe, ".build/guest")
  })
})

function cppRecipe(recipe: WasiBuildRecipe) {
  const { waffle } = recipe
  const builder = "scripts/build-wasi-libc.sh"
  copyFileSync(
    resolve(import.meta.dirname, "../packages/waffle", builder),
    resolve(waffle, builder),
  )
  const program = resolve(waffle, "tooling/program")
  mkdirSync(program, { recursive: true })
  for (const file of [
    "wasi-libc-install.ts",
    "tar-gz.ts",
    "ci-release-download.ts",
    "wasi-cxx-sysroot-outputs.txt",
  ])
    copyFileSync(resolve(import.meta.dirname, file), resolve(program, file))
  const env = { ...recipe.env, ...fixtureArchives(waffle, WASI_THREADS_TARGET) }
  return { ...recipe, env, target: WASI_THREADS_TARGET, cpp: true }
}

function prepare(recipe: WasiBuildRecipe) {
  const [command, args] = wasiSysrootCommand(recipe)
  return () => execFileSync(command, args, { cwd: recipe.root, env: recipe.env, stdio: "pipe" })
}

test("C++ and C install independently and warm C++ reuse checks the complete inventory", () => {
  fixture((_root, base) => {
    const recipe = cppRecipe(base)
    const c = { ...recipe, cpp: false }
    const { sysroot } = wasiBuildConfiguration(recipe)
    const cRoot = wasiBuildConfiguration(c).sysroot
    assert.notEqual(sysroot, cRoot)
    prepare(c)()
    assert.ok(!existsSync(resolve(cRoot, "include/c++")))
    prepare(recipe)()
    const canonical = prepare({ ...recipe, sysroot })
    canonical()
    const unwind = resolve(sysroot, "lib", recipe.target, "eh/libunwind.a")
    const archive = readFileSync(unwind)
    rmSync(unwind)
    assert.throws(canonical, /Incomplete patched libc cache/)
    writeFileSync(unwind, archive)
    rmSync(resolve(sysroot, "share", recipe.target, "cxx-sysroot-outputs.txt"))
    assert.throws(prepare(recipe), /Incomplete patched libc cache/)
    rmSync(recipe.env.WAFFLE_WASI_LIBC_ARCHIVE)
    prepare(c)()
  })
})

test("C++ override receipts and the local child reject a missing private header", () => {
  fixture((root, base) => {
    const recipe = cppRecipe(base)
    const sysroot = resolve(root, "local", recipe.target)
    const override = prepare({ ...recipe, sysroot })
    override()
    override()
    assert.throws(prepare({ ...recipe, sysroot, cpp: false }), /Incomplete patched libc cache/)
    const local = { ...recipe, env: { ...recipe.env, WAFFLE_DEV_SYSROOT: dirname(sysroot) } }
    const check = prepare(local)
    check()
    rmSync(resolve(sysroot, "include/c++/v1/__algorithm/all_of.h"))
    assert.throws(override, /Incomplete patched libc cache/)
    assert.throws(check, /missing development sysroot/)
    assert.throws(() => wasiBuildConfiguration(local), /incomplete development sysroot/)
    prepare({ ...local, cpp: false })()
  })
})

for (const target of WASI_TARGETS) {
  test(`C++ variants share profiles, SjLj and the command memory model for ${target}`, () => {
    fixture((_root, base) => {
      const recipe = { ...base, target, cpp: true }
      const options = {
        profile: true,
        forkProfile: "continuation",
        sockets: true,
        locks: true,
      } as const
      const eh = wasiBuildConfiguration(recipe, options)
      const noeh = wasiBuildConfiguration(recipe, { ...options, exceptions: false })
      assert.equal(eh.cxx, resolve(eh.sdk, "bin/clang++"))
      assert.equal(eh.sysroot, noeh.sysroot)
      const threaded = target === WASI_THREADS_TARGET
      const compile = Array.from(expectedCompileFlags)
      const link = [eh.processObject, eh.forkObject, eh.socketsObject, eh.locksObject].concat(
        expectedCLinkFlags,
      )
      if (threaded) {
        assert.throws(() => wasiBuildConfiguration(recipe, { forkProfile: true }), /Phase 1 fork/)
        compile.push("-pthread")
        link.push("-pthread", "-Wl,--export=__wasi_thread_spawn,--export=wasi_thread_start")
      }
      assert.equal(eh.forkObject, resolve(eh.sysroot, "lib", target, "waffle-continuation-fork.o"))
      compile.push("-D_WAFFLE_CONTINUATION_FORK")
      assert.deepEqual(eh.cFlags, compile)
      assert.deepEqual(eh.cLinkFlags, link)
      link.push(
        threaded
          ? `-Wl,--import-memory,--export-memory,--max-memory=${THREAD_DEFAULT_MEMORY_PAGES * PAGE_BYTES}`
          : "-Wl,--max-memory=268435456",
      )
      assert.deepEqual(eh.cxxFlags, compile.concat("-fwasm-exceptions"))
      assert.deepEqual(noeh.cxxFlags, compile.concat("-fno-exceptions"))
      assert.deepEqual(
        eh.cxxLinkFlags,
        link.concat("-fwasm-exceptions", "-Wl,-mllvm,-wasm-enable-eh", "-lunwind"),
      )
      assert.deepEqual(noeh.cxxLinkFlags, link.concat("-fno-exceptions"))
    })
  })
}

test("stageProgram exports bounded optimizer timeout constants and rejects invalid overrides before path or tool work", () => {
  assert.ok(Number.isSafeInteger(DEFAULT_OPTIMIZER_TIMEOUT_MS))
  assert.equal(MAX_OPTIMIZER_TIMEOUT_MS, 2_147_483_647)
  assert.ok(
    DEFAULT_OPTIMIZER_TIMEOUT_MS >= 1_800_000 &&
      DEFAULT_OPTIMIZER_TIMEOUT_MS <= MAX_OPTIMIZER_TIMEOUT_MS,
  )
  fixture((root) => {
    const source = resolve(root, "input.wasm")
    const missing = resolve(root, "does-not-exist.wasm")
    const destination = resolve(root, "staged.wasm")
    writeFileSync(source, importingModuleWithMemory("env", "noop"))
    const invalidTimeouts = [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      MAX_OPTIMIZER_TIMEOUT_MS + 1,
      Number.MAX_SAFE_INTEGER,
    ]
    for (const optimizerTimeoutMs of invalidTimeouts) {
      assert.throws(
        () =>
          stageProgram(source, destination, {}, undefined, {
            optimizerExecutable: resolve(root, "missing-wasm-opt"),
            optimizerTimeoutMs,
          }),
        /Optimizer timeoutMs must be an integer between 1 and 2147483647/,
      )
      assert.throws(
        () =>
          stageProgram(missing, destination, {}, undefined, {
            optimizerExecutable: resolve(root, "missing-wasm-opt"),
            optimizerTimeoutMs,
          }),
        /Optimizer timeoutMs must be an integer between 1 and 2147483647/,
      )
    }
    assert.equal(existsSync(destination), false)
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith(".program-stage-")),
      [],
    )
  })
})
