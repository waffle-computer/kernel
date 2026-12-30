import assert from "node:assert/strict"
import { test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import {
  commands,
  file,
  json,
  privateTarget,
  project,
  run,
  threadsTarget,
  type Project,
} from "./external-project.ts"
import { install } from "./install.ts"
import { RUST_NIGHTLY } from "./target.ts"

const manifest = `[features]
probe = ["dep:binding"]
[target.'cfg(target_os = "waffle")'.dependencies]
binding = { package = "libc", version = "=0.2.191", optional = true }
[target.'cfg(target_os = "linux")'.dependencies]
native = { path = "native" }`

const source = `fn main() {
    #[cfg(target_os = "waffle")]
    {
        let _ = size_of::<binding::signalfd_siginfo>();
        println!("guest only");
    }
    #[cfg(target_os = "linux")]
    native::host();
}`

async function fixture(cwd: string) {
  await project(cwd, "inspect", manifest, source)
  await project(join(cwd, "native"), "native")
  await file(cwd, "native/src/lib.rs", "pub fn host() {}")
  await file(
    cwd,
    "build.rs",
    `#[cfg(target_arch = "wasm32")]
compile_error!("build script compiled for the guest");
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("TARGET").unwrap() == "${privateTarget}" {
        assert!(std::env::var_os("WAFFLE_C_SYSROOT").is_some());
        assert_eq!(std::env::var("WAFFLE_CPP").unwrap(), "true");
    } else {
        assert!(std::env::var_os("WAFFLE_C_SYSROOT").is_none());
    }
}`,
  )
}

const guest = ["cargo", "waffle"]
const host = ["rustup", "run", RUST_NIGHTLY, "cargo"]
const selection = ["-p", "inspect", "-Fprobe"]
const lint = ["--", "-Dclippy::print_stdout"]

async function devEdges(input: Project) {
  const cwd = join(input.cwd, "dev")
  const tree = guest.concat("tree", "-m", "dev/Cargo.toml")
  const args = tree.concat("--target", threadsTarget)
  const dev = `[target.'cfg(target_feature = "atomics")'.dev-dependencies]`
  await project(cwd, "dev", `${dev}\nlibc = "=0.2.191"`)
  assert.doesNotMatch((await run(input, tree)).stdout, /libc v/)
  for (const flags of [[], ["-e", "features"], ["--edges=no-proc-macro"]]) {
    const result = await run(input, args.concat(flags))
    assert.match(result.stdout, /libc v0\.2\.191 .*vendor\/libc/)
  }
  await project(cwd, "dev", `${dev}\nlibc = "=0.2.189"`)
  await run(input, args, /dev requires libc =0.2.189/)
  for (const flag of ["-enormal,build", "--edges=no-dev"]) {
    const result = await run(input, args.concat(flag, "--frozen"))
    assert.doesNotMatch(result.stdout, /libc v/)
  }
}

async function inspect(input: Project) {
  const tree = await run(
    { ...input, env: { ...input.env, WASI_SDK_PATH: input.cwd } },
    guest.concat("tree", selection, "--edges", "normal"),
  )
  assert.match(tree.stdout, /libc v0\.2\.191 .*vendor\/libc/)
  assert.doesNotMatch(tree.stdout, /native v/)
  assert.doesNotMatch(tree.stderr, /Verified/)
  assert.ok(!existsSync(join(input.cwd, "target")))
  const lock = join(input.cwd, "Cargo.lock")
  const before = await readFile(lock, "utf8")
  assert.match(before, /name = "libc"\nversion = "0.2.191"\nsource = "registry\+/)
  const frozen = selection.concat("--frozen")
  const native = await run(input, host.concat("tree", frozen))
  assert.match(native.stdout, /native v/)
  assert.doesNotMatch(native.stdout, /libc v/)
  const clippy = guest.concat(
    "clippy",
    selection,
    "--cpp",
    "--stack-size=8388608",
    "--max-memory=1073741824",
  )
  const inherited = {
    ...input,
    env: { ...input.env, SYSROOT: input.cwd, RUSTC_WORKSPACE_WRAPPER: "missing" },
  }
  const checked = await run(input, clippy.concat("--locked", "-vv", json))
  assert.deepEqual(commands(checked), [])
  assert.match(checked.stderr, /\[inspect 0\.1\.0\] cargo:rerun-if-changed=build\.rs/)
  assert.match(checked.stdout, /"name":"inspect"/)
  assert.match(checked.stdout, /vendor\/libc\/Cargo.toml/)
  assert.doesNotMatch(checked.stdout, /"executable":"[^"]+\.wasm"/)
  assert.doesNotMatch(checked.stderr, /Verified/)
  assert.ok(!existsSync(join(input.cwd, "target", privateTarget, "debug/inspect.wasm")))
  const failed = await run(inherited, clippy.concat("--frozen", lint), /print[_-]stdout/)
  assert.match(failed.stderr, /guest only/)
  await run(input, host.concat("clippy", frozen, lint))
  assert.equal(await readFile(lock, "utf8"), before)
}

test(
  "tree and Clippy select the guest's dependencies without linking or changing host lint",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-inspect-"))
    const signal = testDeadline()
    try {
      const exe = process.env.WAFFLE_TEST_HOST ?? (await install(join(scratch, "host"), signal))
      const cwd = join(scratch, "external project")
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: dirname(exe) + ":" + process.env.PATH }
      delete env.CARGO_TARGET_DIR
      delete env.WAFFLE_SDK_ROOT
      await fixture(cwd)
      const input = { cwd, env, signal }
      for (const command of ["clippy", "tree"])
        await run(
          input,
          guest.concat(command, "--config", 'build.rustflags=["-g"]'),
          /build.rustflags/,
        )
      await devEdges(input)
      await inspect(input)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
