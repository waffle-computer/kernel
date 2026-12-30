import assert from "node:assert/strict"
import { test } from "bun:test"
import { cp, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { commands, execute, invoke, json, run, type Project } from "./external-project.ts"
import { install } from "./install.ts"
import { RUST_NIGHTLY } from "./target.ts"

const cargo = ["rustup", "run", RUST_NIGHTLY, "cargo"]
const stage = [process.execPath, join(import.meta.dir, "getrandom.ts")]
const versions = ["0.2.17", "0.3.4", "0.4.3"]

async function lockPorts(input: Project, config: string[]) {
  for (const version of versions) {
    const pin = ["-p", `getrandom@${version}`, "--precise", version]
    await run(input, cargo.concat("update", "--offline", config, pin))
  }
  const lock = join(input.cwd, "Cargo.lock")
  const pinned = await readFile(lock, "utf8")
  const { package: packages } = Bun.TOML.parse(pinned) as {
    package: { name: string; version: string }[]
  }
  const ports = packages.filter((pkg) => pkg.name === "getrandom").map((pkg) => pkg.version)
  const revision = ports[0].split("+waffle.")[1]
  assert.match(revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(
    ports,
    versions.map((version) => `${version}+waffle.${revision}`),
  )
  await run(input, cargo.concat("tree", "--frozen"), /lock file|lockfile/)
  return { lock, pinned }
}

async function exercise(input: Project) {
  const config = ["--config", (await run(input, stage)).stdout.trim()]
  const { lock, pinned } = await lockPorts(input, config)
  for (const flags of [["--locked"], ["--locked", "--offline"]]) {
    const host = await run(input, cargo.concat("run", config, flags))
    assert.equal(host.stdout, "host ok\n")
    const guest = commands(await invoke(input, config.concat(flags, json)))
    assert.equal(guest.length, 1)
    assert.equal(guest[0].fresh, false)
    await execute(guest[0].executable, "getentropy ok\n")
    assert.equal(await readFile(lock, "utf8"), pinned)
    await rm(join(input.cwd, "target"), { recursive: true })
    assert.equal((await run(input, stage.concat("--offline"))).stdout.trim(), config[1])
  }
}

test(
  "three direct getrandom versions and transitive OsRng run on host and Waffle",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-entropy-"))
    try {
      const signal = testDeadline()
      const host = process.env.WAFFLE_TEST_HOST ?? (await install(join(scratch, "install"), signal))
      const cwd = join(scratch, "external")
      await cp(join(import.meta.dir, "getrandom"), cwd, { recursive: true })
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: dirname(host) + ":" + process.env.PATH,
      }
      env.CARGO_TARGET_DIR = join(cwd, "target")
      delete env.WAFFLE_SDK_ROOT
      await exercise({ cwd, env, signal })
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
