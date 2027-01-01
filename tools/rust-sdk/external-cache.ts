import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { appendFile, copyFile, cp, mkdir, readFile, rm, symlink } from "node:fs/promises"
import { basename, join } from "node:path"
import {
  developmentSysroot,
  pinnedFixtureSysroot,
} from "../../packages/waffle/scripts/fixture-sysroot.ts"
import { startOwned, type OwnedResult } from "../../packages/waffle/scripts/owned-command.ts"
import { DEFAULT_WASI_TARGET } from "../wasi-libc-install.ts"
import { fingerprint, root } from "./cache.ts"
import { commands, invoke, json, project, type Project } from "./external-project.ts"

async function isolate(input: Project) {
  const { cwd, signal } = input
  const sdk = join(cwd, "sdk")
  const physical = join(cwd, "physical $& $$ sysroot")
  const dev = join(cwd, "dev")
  await project(cwd, "cache")
  await cp(join(root, "tools"), join(sdk, "tools"), { recursive: true })
  for (const name of ["packages", "node_modules"]) await symlink(join(root, name), join(sdk, name))
  const source =
    developmentSysroot(DEFAULT_WASI_TARGET) ??
    (await pinnedFixtureSysroot(DEFAULT_WASI_TARGET, signal))
  await cp(source.path, physical, { recursive: true })
  await mkdir(dev)
  await symlink(physical, join(dev, DEFAULT_WASI_TARGET))
  const env = { ...input.env, WAFFLE_SDK_ROOT: sdk, WAFFLE_DEV_SYSROOT: dev }
  return { caller: { env, cwd, signal }, sdk, physical, cache: join(sdk, ".build/rust-sdk") }
}

function entries(parent: string) {
  if (!existsSync(parent)) return []
  return readdirSync(parent).filter((name) => /^[a-f0-9]{64}$/.test(name))
}

async function interrupt(caller: Project, cache: string) {
  const controller = new AbortController()
  const child = startOwned(["cargo-waffle", "build"], {
    ...caller,
    signal: AbortSignal.any([caller.signal, controller.signal]),
    timeoutMs: 60_000,
    output: "pipe",
  })
  const exited = child.exited.then(() => true)
  try {
    while (!existsSync(cache) || !readdirSync(cache).some((entry) => entry.includes(".staging."))) {
      if (await Promise.race([exited, Bun.sleep(10)])) throw new Error((await child.result).stderr)
    }
  } finally {
    controller.abort()
    await child.result
  }
  assert.deepEqual(entries(cache), [])
}

async function checkPublished(parent: string, count: number) {
  const names = entries(parent)
  assert.equal(names.length, count)
  assert.ok(!readdirSync(parent).some((name) => name.includes(".staging.")))
  for (const key of names)
    assert.equal(await readFile(join(parent, key, "recipe.sha256"), "utf8"), key)
  return join(parent, names[0])
}

async function race(caller: Project) {
  const prefix = join(caller.cwd, "transient")
  await mkdir(prefix)
  const host = Bun.which("cargo-waffle", { PATH: caller.env.PATH })
  assert.ok(host)
  await copyFile(host, join(prefix, "cargo-waffle"))
  const env = { ...caller.env, PATH: prefix + ":" + caller.env.PATH }
  const results = await Promise.allSettled(
    ["target", "other"].map((dir) => invoke({ ...caller, env }, [json, "--target-dir", dir])),
  )
  for (const result of results) {
    if (result.status === "rejected") throw result.reason
    assert.equal(commands(result.value).length, 1)
  }
  await rm(prefix, { recursive: true })
}

/** The libraries of a build. Cargo names each one after a hash of what went into it. */
function libraries({ stdout }: OwnedResult) {
  const events = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const files: string[] = events.flatMap((event) => event.filenames ?? [])
  return files
    .filter((name) => name.endsWith(".rlib"))
    .map((name) => basename(name))
    .toSorted()
}

/** LTO orders a program's modules by these names, so they may not depend on where the SDK is. */
async function checkLibraryNames(input: Project, moved: Project) {
  const command = [json, "--target-dir"]
  // Both have to end before the test's folder goes, also when one fails.
  const builds = await Promise.allSettled([
    invoke({ ...moved, env: input.env }, command.concat("here")).then(libraries),
    invoke(moved, command.concat("there")).then(libraries),
  ])
  const failures = builds.flatMap((build) => (build.status === "rejected" ? [build.reason] : []))
  if (failures.length > 0)
    throw new AggregateError(failures, "A build of the SDK folder test failed")
  const [names, others] = builds.flatMap((build) =>
    build.status === "fulfilled" ? [build.value] : [],
  )
  assert.ok(names.some((name) => name.startsWith("libcore-")))
  assert.deepEqual(others, names)
}

export async function checkCache(input: Project) {
  const { caller, sdk, physical, cache } = await isolate(input)
  const linkers = join(cache, "linkers")
  await interrupt(caller, cache)
  await race(caller)
  const stage = await checkPublished(cache, 1)
  const slot = await checkPublished(linkers, 1)
  const snapshot = () =>
    fingerprint(
      readdirSync(stage),
      [
        "recipe.sha256",
        "lib/rustlib/src/rust/library/Cargo.lock",
        "lib/rustlib/src/rust/vendor/libc/src/new/waffle/process.rs",
      ].map((item) => join(stage, item)),
    )
  const before = snapshot()
  await checkLibraryNames(input, caller)
  assert.equal(commands(await invoke(caller, [json, "--frozen"]))[0].fresh, true)
  assert.ok(existsSync(join(slot, "waffle-clang")))
  const changes = [
    join(physical, "include/stdio.h"),
    join(sdk, "tools/waffle-process.cfg"),
    join(sdk, "tools/rust-sdk/std.patch"),
  ]
  for (const [index, path] of changes.entries()) {
    await appendFile(path, "\n")
    const result = await invoke(caller, [json])
    assert.equal(commands(result)[0].fresh, false, path)
    await checkPublished(linkers, index + 2)
  }
  await checkPublished(cache, 2)
  assert.equal(snapshot(), before)
  await invoke(
    { ...caller, env: { ...caller.env, WAFFLE_DEV_SYSROOT: undefined } },
    ["--offline"],
    /Missing offline sysroot/,
  )
  await rm(join(stage, "recipe.sha256"))
  const patch = join(sdk, "tools/rust-sdk/std.patch")
  await copyFile(join(root, "tools/rust-sdk/std.patch"), patch)
  await invoke(caller, [json], /Corrupt SDK cache/)
}
