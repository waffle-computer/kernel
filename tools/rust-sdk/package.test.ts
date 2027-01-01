import assert from "node:assert/strict"
import { afterAll, beforeAll, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { runtimeArchive } from "../../packages/waffle/scripts/runtime-archive.ts"
import { readDeterministicTarGz } from "../tar-gz.ts"
import { exitStatus, fingerprint, inventory, root } from "./cache.ts"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { commands, execute, file, json, project, run, type Project } from "./external-project.ts"
import { install } from "./install.ts"
import type { RustSdk } from "./installation.ts"
import { rustSdkInputs, unlistedInputs } from "./package.ts"
import { StopAt } from "./package-stop.ts"
import { RUST_NIGHTLY } from "./target.ts"

const RUNTIME = "node_modules/@waffle-os/runtime"
const PACKAGED = "tooling/program/rust-sdk.tar.gz"
const GETRANDOM = "0.3.4"
const cargo = ["rustup", "run", RUST_NIGHTLY, "cargo"]
const cpp = ["--cpp", "--max-memory", "268435456"]

const scratch = await mkdtemp(join(tmpdir(), "waffle package "))
const env: NodeJS.ProcessEnv = { ...process.env }
for (const key of ["CARGO_TARGET_DIR", "WAFFLE_SDK_ROOT", "NODE_PATH"]) delete env[key]
const consumer = join(scratch, "consumer")
const runtime = join(consumer, RUNTIME)
let installed: string
let checkout: string

const caller = (signal: AbortSignal, changes: Partial<Project> = {}): Project => ({
  cwd: consumer,
  env,
  signal,
  ...changes,
})

/** Every file of a folder with its bytes, so an added, removed or changed one shows. */
function contents(directory: string) {
  const files = inventory(directory)
  return fingerprint(
    files.map((path) => relative(directory, path)),
    files,
  )
}

const script = (directory: string, offline: boolean) =>
  `import { installRustSdk } from "@waffle-os/runtime/tooling"
console.log(JSON.stringify(await installRustSdk(${JSON.stringify({ directory, offline })})))`

async function installSdk(input: Project, directory: string) {
  const { stdout } = await run(input, ["bun", "-e", script(directory, false)])
  return JSON.parse(stdout) as RustSdk
}

/** From Node, which loads the package's compiled tools. */
async function reinstallOffline(input: Project, directory: string) {
  const command = ["node", "--input-type=module", "-e", script(directory, true)]
  const { stdout } = await run(input, command)
  return JSON.parse(stdout) as RustSdk
}

function tool(name: string) {
  const path = Bun.which(name)
  assert.ok(path, `${name} is not on PATH`)
  return path
}

/** Puts an executable of the test's before the real one on `PATH`. */
async function replaceTool(directory: string, name: string, body: string) {
  await file(directory, name, `#!/bin/sh\n${body}\n`)
  await chmod(join(directory, name), 0o755)
  return { ...env, PATH: `${directory}:${env.PATH}` }
}

/** Only the lock files, which every install leaves. */
async function assertNothingInstalled(directory: string) {
  const left = await readdir(directory)
  assert.ok(
    left.every((name) => name.endsWith(".lock")),
    left.join(", "),
  )
}

beforeAll(async () => {
  const signal = testDeadline()
  const archive = await runtimeArchive(join(scratch, "archive"), { signal, isPrepared: true })
  await file(
    consumer,
    "package.json",
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${archive}` },
    }),
  )
  await run(caller(signal), ["bun", "install", "--ignore-scripts", "--backend=copyfile"])
  installed = contents(runtime)
  checkout = process.env.WAFFLE_TEST_HOST ?? (await install(join(scratch, "host"), signal))
}, TEST_CAP_MS)
afterAll(() => rm(scratch, { recursive: true, force: true }), TEST_CAP_MS)

test("a patch, a port or a module missing from the inventory stops the packaging", () => {
  assert.deepEqual(unlistedInputs(root), [])
  for (const path of [
    "tools/rust-sdk/std.patch",
    "tools/rust-sdk/ports/Cargo.lock",
    "tools/rust-sdk/options.ts",
  ]) {
    const rest = rustSdkInputs.filter((input) => input !== path)
    assert.deepEqual(unlistedInputs(root, rest), [path])
  }
})

test("the package has the checkout's SDK files and no path of the checkout", async () => {
  const files = readDeterministicTarGz(await readFile(join(runtime, PACKAGED)))
  for (const path of rustSdkInputs)
    assert.ok(
      files.get(path)?.equals(readFileSync(join(root, path))),
      `${path} is stale in the package. Run bun run prepare:package.`,
    )
  for (const [path, bytes] of files) assert.ok(!bytes.includes(root), path)
})

test(
  "a package with a missing or damaged SDK installs nothing",
  async () => {
    const copy = join(scratch, "damaged")
    await cp(consumer, copy, { recursive: true, verbatimSymlinks: true })
    const input = caller(testDeadline(), { cwd: copy })
    const target = join(copy, "sdk")
    const archive = join(copy, RUNTIME, PACKAGED)
    const attempt = (directory: string, failure: RegExp) =>
      run(input, ["bun", "-e", script(directory, true)], failure)
    await attempt(join(copy, RUNTIME, "sdk"), /outside node_modules/)
    await truncate(archive, readFileSync(archive).length - 1000)
    await attempt(target, /packaged Rust SDK .*unexpected end/)
    await rm(archive)
    await attempt(target, /packaged Rust SDK .*ENOENT/)
    assert.ok(!existsSync(target))
    assert.ok(!existsSync(join(copy, RUNTIME, "sdk")))
  },
  TEST_CAP_MS,
)

test(
  "an unfinished install leaves nothing, and a changed one is refused",
  async () => {
    const input = caller(testDeadline())
    const directory = join(scratch, "changed")
    const broken = await replaceTool(join(scratch, "no cargo"), "rustup", "exit 1")
    await assert.rejects(installSdk({ ...input, env: broken }, directory), /failed/)
    await assertNothingInstalled(directory)

    const sdk = await installSdk(input, directory)
    const added = join(sdk.root, "tools/rust-sdk/extra.ts")
    await file(dirname(added), "extra.ts", "")
    await assert.rejects(installSdk(input, directory), /Corrupt SDK cache/)
    await rm(added)
    await installSdk(input, directory)
    await appendFile(join(sdk.root, "tools/rust-sdk/std.patch"), "\n")
    await assert.rejects(installSdk(input, directory), /Corrupt SDK cache/)
  },
  TEST_CAP_MS,
)

test(
  "a cold offline install asks for the compiler without a request, and only an online one fetches",
  async () => {
    let requests = 0
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requests++
        return new Response("", { status: 404 })
      },
    })
    const cold = {
      ...env,
      RUSTUP_HOME: join(scratch, "cold/rustup"),
      CARGO_HOME: join(scratch, "cold/cargo"),
      RUSTUP_DIST_SERVER: server.url.origin,
      RUSTUP_UPDATE_ROOT: `${server.url.origin}/rustup`,
    }
    const input = caller(testDeadline(), { env: cold })
    const directory = join(scratch, "cold/sdk")
    const missing = new RegExp(`Missing ${RUST_NIGHTLY} .*Install the SDK online once`)
    await run(input, ["bun", "-e", script(directory, true)], missing)
    await run(input, ["node", "--input-type=module", "-e", script(directory, true)], missing)
    assert.equal(requests, 0)
    await assertNothingInstalled(directory)

    await run(input, ["bun", "-e", script(directory, false)], /rustup failed/)
    assert.ok(requests > 0, "the online install didn't reach the server")
    await assertNothingInstalled(directory)
  },
  TEST_CAP_MS,
)

test("a child is stopped by a signal that aborted before anyone waited", async () => {
  const child = spawn("sleep", ["600"], { stdio: "ignore" })
  assert.equal(await exitStatus(child, AbortSignal.abort()), null)
  assert.equal(child.signalCode, "SIGTERM")
})

for (const host of ["bun", "node"])
  test(
    `a stopped install in ${host} starts nothing more, cleans up and gives the caller's reason`,
    async () => {
      const work = join(scratch, `stopped ${host}`)
      const marker = join(work, "started")
      const program = join(consumer, "stop.mjs")
      const source = await readFile(join(import.meta.dir, "package-stop.ts"), "utf8")
      await writeFile(program, new Bun.Transpiler({ loader: "ts" }).transformSync(source))
      const input = caller(testDeadline())
      const hang = `echo > "${marker}"\nexec sleep 600`
      const noBun = await replaceTool(join(work, "bun"), "bun", hang)
      const noLock = await replaceTool(join(work, "flock"), "flock", hang)
      // Starting any other tool fails here, however soon an abort would stop it.
      const onlyLock = join(work, "only flock")
      await mkdir(onlyLock)
      await symlink(tool("flock"), join(onlyLock, "flock"))
      const stop = (stage: StopAt, tools: NodeJS.ProcessEnv, directory: string) =>
        run({ ...input, env: tools }, [tool(host), program, stage, directory, marker])

      const directory = join(work, "sdk")
      await stop(StopAt.Start, noLock, directory)
      assert.ok(!existsSync(directory))
      await stop(StopAt.Unpack, { ...env, PATH: onlyLock }, directory)
      await assertNothingInstalled(directory)
      for (const tools of [noLock, noBun]) {
        await stop(StopAt.Tool, tools, directory)
        await rm(marker)
        await assertNothingInstalled(directory)
      }

      const sdk = await installSdk(input, directory)
      await stop(StopAt.Tool, noBun, directory)
      assert.deepEqual(await installSdk(input, directory), sdk)
    },
    TEST_CAP_MS,
  )

test(
  "a packaged driver has only its own SDK, and a checkout's takes the override",
  async () => {
    const input = caller(testDeadline())
    const sdk = await installSdk(input, join(scratch, "bound"))
    const version = (driver: string, override: string | undefined, failure?: RegExp) =>
      run({ ...input, env: { ...env, WAFFLE_SDK_ROOT: override } }, [driver, "version"], failure)
    const packaged = join(sdk.bin, "cargo-waffle")
    await version(packaged, "relative")
    await version(checkout, sdk.root)

    await rm(join(sdk.root, "tools/rust-sdk/cli.ts"))
    for (const override of [undefined, root])
      await version(packaged, override, /run installRustSdk again/)
    await version(checkout, sdk.root, /invalid WAFFLE_SDK_ROOT/)
    await version(checkout, undefined)
  },
  TEST_CAP_MS,
)

async function createCommand(cwd: string) {
  await project(
    cwd,
    "packaged",
    `[dependencies]
getrandom = "=${GETRANDOM}"
[build-dependencies]
cc = "=1.8.0"`,
    `unsafe extern "C" { fn count() -> i32; }
fn main() {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).unwrap();
    assert_ne!(bytes, [0; 16]);
    println!("{}", unsafe { count() });
}`,
  )
  await file(
    cwd,
    "count.cpp",
    `#include <string>
extern "C" int count() { return static_cast<int>(std::string(77, 'x').size()); }
`,
  )
  await file(
    cwd,
    "build.rs",
    `fn main() { cc::Build::new().cpp(true).file("count.cpp").compile("count"); }`,
  )
}

async function selectPorts(input: Project, sdk: string) {
  const stage = await run(input, ["bun", join(sdk, "tools/rust-sdk/ports.ts")])
  const config = ["--config", stage.stdout.trim()]
  await run(input, cargo.concat("generate-lockfile"))
  await run(input, cargo.concat("fetch"))
  await run(
    input,
    cargo.concat(["update", "--offline"], config, [
      "-p",
      `getrandom@${GETRANDOM}`,
      "--precise",
      GETRANDOM,
    ]),
  )
  return config
}

/** What the SDK resolved for a command, with the folder of the SDK and its cache keys taken out. */
async function resolved(input: Project, sdk: string, args: readonly string[]) {
  const { stdout } = await run(input, ["cargo", "waffle", "config"].concat(args))
  assert.ok(stdout.includes(sdk))
  const text = stdout.replaceAll(sdk, "SDK").replaceAll(/[a-f0-9]{64}/g, "KEY")
  const config = JSON.parse(text)
  // The tag and digests of the C library must agree too.
  return { ...config, source: JSON.parse(stdout).source }
}

test(
  "an installed package builds like the checkout, then again without the network",
  async () => {
    const input = caller(testDeadline(), { cwd: join(scratch, "app") })
    const directory = join(scratch, "sdk")
    // The checkout's override is set all along, and the installed SDK doesn't follow it.
    const competing = { ...env, WAFFLE_SDK_ROOT: root }
    const sdk = await installSdk(caller(input.signal, { env: competing }), directory)
    const local = { ...input, env: { ...competing, PATH: `${sdk.bin}:${env.PATH}` } }
    await createCommand(input.cwd)
    const ports = await selectPorts(local, sdk.root)
    assert.ok(ports[1].startsWith(join(sdk.root, ".build")))
    const args = cpp.concat(ports)

    const build = ["cargo", "waffle", "build", json].concat(args)
    const [cold] = commands(await run(local, build.concat("--locked")))
    assert.equal(cold.fresh, false)
    await execute(cold.executable, "77\n")
    await run(local, ["cargo", "waffle", "clippy", "--locked"].concat(args, "--", "-D", "warnings"))
    const tree = await run(local, ["cargo", "waffle", "tree", "--locked"].concat(ports))
    assert.match(tree.stdout, /getrandom v0\.3\.4\+waffle\./)

    const reused = await reinstallOffline(caller(input.signal, { env: competing }), directory)
    assert.deepEqual(reused, sdk)
    const [warm] = commands(await run(local, build.concat("--frozen")))
    assert.equal(warm.fresh, true)
    await rm(join(input.cwd, "target"), { recursive: true })
    const [replayed] = commands(await run(local, build.concat("--frozen")))
    assert.equal(replayed.fresh, false)
    await execute(replayed.executable, "77\n")

    const other = { ...input, env: { ...env, PATH: `${dirname(checkout)}:${env.PATH}` } }
    assert.deepEqual(await resolved(local, sdk.root, args), await resolved(other, root, args))
    assert.equal(contents(runtime), installed)
  },
  TEST_CAP_MS,
)
