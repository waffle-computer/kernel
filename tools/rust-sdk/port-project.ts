import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { testDeadline } from "./caps.ts"
import {
  commands,
  execute,
  invoke,
  json,
  privateTarget,
  run,
  threadsTarget,
  type Project,
} from "./external-project.ts"
import { install } from "./install.ts"
import { ports as staged } from "./ports.ts"
import { RUST_NIGHTLY } from "./target.ts"

const cargo = ["rustup", "run", RUST_NIGHTLY, "cargo"]
const patched = new Set(staged.map((pkg) => pkg.name))
const stage = [process.execPath, join(import.meta.dir, "ports.ts")]

interface Fixture {
  directory: string
  ports: readonly string[]
  host: string
  guest: string
  /** Builds for the threads target instead of the private one. */
  threads?: boolean
  env?: NodeJS.ProcessEnv
}

interface LockedPackage {
  name: string
  version: string
}

async function lockPorts(input: Project, config: string[], ports: readonly string[]) {
  await run(input, cargo.concat("fetch", "--locked"))
  for (const spec of ports) {
    const version = spec.split("@")[1]
    await run(input, cargo.concat("update", "--offline", config, "-p", spec, "--precise", version))
  }
  const lock = join(input.cwd, "Cargo.lock")
  const pinned = await readFile(lock, "utf8")
  const { package: packages, patch } = Bun.TOML.parse(pinned) as {
    package: LockedPackage[]
    patch: { unused: LockedPackage[] }
  }
  const selected = packages
    .filter((pkg) => patched.has(pkg.name))
    .map((pkg) => `${pkg.name}@${pkg.version}`)
  const revision = selected[0].split("+waffle.")[1]
  assert.match(revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(
    selected,
    ports.map((spec) => `${spec}+waffle.${revision}`),
  )
  assert.equal(selected.length + patch.unused.length, staged.length)
  for (const pkg of patch.unused) assert.ok(pkg.version.endsWith(`+waffle.${revision}`))
  await run(input, cargo.concat("tree", "--frozen"), /lock file|lockfile/)
  return { lock, pinned }
}

async function exercise(input: Project, fixture: Fixture) {
  const config = ["--config", (await run(input, stage)).stdout.trim()]
  const { lock, pinned } = await lockPorts(input, config, fixture.ports)
  const target = join(input.cwd, "target")
  const { threads = false } = fixture
  const guestTarget = threads ? threadsTarget : privateTarget
  const empty = { ...input.env, CARGO_HOME: join(input.cwd, "empty") }
  for (const mode of ["--locked", "--frozen"]) {
    await mkdir(target)
    const host = await run({ ...input, cwd: target }, cargo.concat("run", config, mode))
    assert.equal(host.stdout, fixture.host)
    const guest = commands(await invoke(input, config.concat(mode, json, "--target", guestTarget)))
    assert.equal(guest.length, 1)
    assert.equal(guest[0].fresh, false)
    await execute(guest[0].executable, fixture.guest, threads)
    assert.equal(await readFile(lock, "utf8"), pinned)
    await rm(target, { recursive: true })
    const reused = await run({ ...input, env: empty }, stage.concat("--offline"))
    assert.equal(reused.stdout.trim(), config[1])
  }
}

export async function checkPorts(fixture: Fixture) {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-ports-"))
  try {
    const signal = testDeadline()
    const host = process.env.WAFFLE_TEST_HOST ?? (await install(join(scratch, "install"), signal))
    const cwd = join(scratch, "external")
    await cp(join(import.meta.dir, fixture.directory), cwd, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...fixture.env,
      PATH: dirname(host) + ":" + process.env.PATH,
      CARGO_TARGET_DIR: join(cwd, "target"),
    }
    delete env.WAFFLE_SDK_ROOT
    await exercise({ cwd, env, signal }, fixture)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
