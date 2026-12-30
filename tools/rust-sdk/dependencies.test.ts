import assert from "node:assert/strict"
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "bun:test"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { commands, execute, invoke, json, run, type Project } from "./external-project.ts"
import { install } from "./install.ts"
import { RUST_NIGHTLY } from "./target.ts"

const fixture = join(import.meta.dir, "dependencies")

async function stageFiletime(input: Project) {
  const metadata = ["cargo", "metadata", "--format-version=1"]
  const result = await run(input, metadata.concat("--locked"))
  const packages: { name: string; manifest_path: string }[] = JSON.parse(result.stdout).packages
  const source = packages.find((pkg) => pkg.name === "filetime")
  assert.ok(source)
  const cwd = join(input.cwd, "filetime")
  await cp(dirname(source.manifest_path), cwd, { recursive: true })
  await run({ ...input, cwd }, ["git", "apply", join(fixture, "filetime.patch")])
  await appendFile(
    join(input.cwd, "Cargo.toml"),
    '\n[patch.crates-io]\nfiletime = { path = "filetime" }\n',
  )
  await run(input, metadata.concat("--offline"))
}

async function checkDependencies(directory: string) {
  const signal = testDeadline()
  const host = process.env.WAFFLE_TEST_HOST ?? (await install(join(directory, "host"), signal))
  const cwd = join(directory, "consumer")
  const env = {
    ...process.env,
    PATH: dirname(host) + ":" + process.env.PATH,
    RUSTUP_TOOLCHAIN: RUST_NIGHTLY,
    CARGO_TARGET_DIR: join(directory, "target"),
    LIBSQLITE3_FLAGS:
      "-USQLITE_THREADSAFE -DSQLITE_THREADSAFE=0 -DLONGDOUBLE_TYPE=double -DSQLITE_OMIT_WAL -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_TEMP_STORE=3",
  }
  const input = { cwd, env, signal }
  await cp(fixture, cwd, { recursive: true })
  await stageFiletime(input)
  for (const mode of ["--locked", "--frozen"]) {
    const outputs = commands(await invoke(input, [json, mode]))
    assert.equal(outputs.length, 1)
    await execute(outputs[0].executable, "unix dependencies ok\n")
  }
}

test(
  "private Unix command preserves link times, maps a short file, decompresses and rolls back SQLite",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "waffle-dependencies-"))
    try {
      await checkDependencies(directory)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
