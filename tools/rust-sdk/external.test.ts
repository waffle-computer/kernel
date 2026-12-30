import { checkPrebuild } from "./prebuild.ts"
import { checkLimits } from "./external-limits.ts"
import { checkCache } from "./external-cache.ts"
import assert from "node:assert/strict"
import { afterAll, beforeAll, beforeEach, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { root } from "./cache.ts"
import {
  commands,
  execute,
  file,
  invoke,
  json,
  privateTarget,
  project,
  run,
  threadsTarget,
  type Project,
} from "./external-project.ts"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { install } from "./install.ts"
import { selection } from "./options.ts"
import { acceptsLibc } from "./requirements.ts"
import { RUST_NIGHTLY } from "./target.ts"

const scratch = await mkdtemp(join(tmpdir(), "waffle external "))
const env = { ...process.env }
delete env.CARGO_TARGET_DIR
delete env.WAFFLE_SDK_ROOT
let signal: AbortSignal
const input = (name: string): Project => ({ cwd: join(scratch, name), env, signal })

beforeAll(async () => {
  const host =
    process.env.WAFFLE_TEST_HOST ?? (await install(join(scratch, "install"), testDeadline()))
  env.PATH = dirname(host) + ":" + env.PATH
}, TEST_CAP_MS)
beforeEach(() => {
  signal = testDeadline()
})
afterAll(() => rm(scratch, { recursive: true, force: true }), TEST_CAP_MS)

test(
  "the guide builds and runs both command profiles outside the checkout",
  async () => {
    const hello = input("hello")
    await project(
      hello.cwd,
      "hello",
      "",
      `fn main() {
    #[cfg(target_feature="atomics")]
    assert_eq!(std::thread::spawn(|| 6 * 7).join().unwrap(), 42);
    println!("hello");
  }`,
    )
    await invoke(hello, ["--locked"], /lock file|lockfile/)
    const guide = await readFile(join(root, "docs/sdk/rust.md"), "utf8")
    const block = guide.match(/```sh\n(cargo waffle build[\s\S]*?)\n```/)?.[1]
    assert.ok(block)
    const result = await run(hello, ["sh", "-ec", block])
    assert.equal(result.stdout, "")
    for (const target of [privateTarget, threadsTarget]) {
      const path = join(hello.cwd, "target", target, "release/hello.wasm")
      assert.ok(result.stderr.includes(path))
      await execute(path, "hello\n", target === threadsTarget)
    }
  },
  TEST_CAP_MS,
)

const workspace = `[workspace]
resolver="3"
members=["app","bridge","other"]
default-members=["app"]`
const app = `[dependencies]
bridge={path="../bridge"}
[build-dependencies]
cc="=1.10.0"
[features]
probe=[]
[[example]]
name="probe"
required-features=["probe"]`
const source = `unsafe extern "C" {fn answer() -> i32;}
fn main(){assert_eq!(bridge::size(), 4);println!("{}",unsafe { answer() });}`

async function createWorkspace(cwd: string) {
  await file(cwd, "Cargo.toml", workspace)
  await project(join(cwd, "app"), "app", app, source)
  await file(cwd, "app/src/bin/second.rs", source)
  await file(cwd, "app/examples/probe.rs", source)
  await file(cwd, "app/build.rs", 'fn main(){cc::Build::new().file("answer.c").compile("answer");}')
  await file(cwd, "app/answer.c", "int answer(void) { return 42; }")
  await project(
    join(cwd, "bridge"),
    "bridge",
    '[dependencies]\nbinding={package="libc",version="0.2"}',
  )
  await rm(join(cwd, "bridge/src/main.rs"))
  await file(
    cwd,
    "bridge/src/lib.rs",
    "pub fn size()->usize{std::mem::size_of::<binding::c_long>()}",
  )
  await project(
    join(cwd, "other"),
    "other",
    `[features]
probe=["dep:bad"]
[dependencies]
bad={package="libc",version="=0.2.189",optional=true}`,
  )
}

test(
  "parallel commands, workspace selection, renamed libc, example and fresh hits",
  async () => {
    const base = input("space in project")
    const ws = { ...base, cwd: join(base.cwd, "workspace") }
    await createWorkspace(ws.cwd)
    const args = ["--workspace", "--bins", "-j", "4", json]
    const bins = commands(await invoke(ws, args))
    assert.equal(bins.length, 3)
    for (const { executable } of bins.filter((bin) => !bin.executable.endsWith("/other.wasm")))
      await execute(executable, "42\n")
    const fresh = commands(await invoke(ws, args.concat("--frozen")))
    assert.equal(fresh.length, 3)
    assert.ok(fresh.every((bin) => bin.fresh))
    const lock = join(ws.cwd, "Cargo.lock")
    const before = await readFile(lock, "utf8")
    assert.match(before, /name = "libc"\nversion = "0.2.189"\nsource = "registry\+.*\nchecksum/)
    const example = [
      "cargo",
      "waffle",
      "build",
      "-p",
      "app",
      "--example",
      "probe",
      "--features",
      "probe",
      "--manifest-path",
      "workspace/Cargo.toml",
      "--target-dir",
      "out",
      "--locked",
    ]
    const result = await run(base, example.concat("-vv", json))
    assert.match(result.stderr, /instead of locked 0.2.189/)
    assert.match(result.stderr, /\[app 0\.1\.0\] cargo:rustc-link-lib=static=answer/)
    const path = join(base.cwd, "out", privateTarget, "debug/examples/probe.wasm")
    assert.equal(commands(result)[0].executable, path)
    await execute(path, "42\n")
    for (const cwd of [ws.cwd, join(ws.cwd, "app")])
      await invoke({ ...base, cwd }, ["--features", "probe", "--locked"])
    const threaded = await run(base, example.concat("--target", threadsTarget))
    assert.match(threaded.stderr, /Verified/)
    await execute(join(base.cwd, "out", threadsTarget, "debug/examples/probe.wasm"), "42\n", true)
    await invoke(ws, ["-pother", "-Fprobe"], /other requires libc =0.2.189/)
    assert.equal(await readFile(lock, "utf8"), before)
  },
  TEST_CAP_MS,
)

test(
  "Waffle-only dependencies keep their native build dependencies on the host",
  async () => {
    const sample = input("gated")
    const bridge = join(sample.cwd, "bridge")
    const helper = join(bridge, "helper")
    await project(
      sample.cwd,
      "gated",
      `[target.'cfg(target_os = "waffle")'.dependencies]
bridge = { path = "bridge" }`,
      'fn main() { println!("{}", bridge::value()); }',
    )
    const buildDependencies = '[build-dependencies]\nhelper = { path = "helper" }'
    await project(bridge, "bridge", buildDependencies)
    await file(bridge, "src/lib.rs", 'pub fn value() -> &\'static str { env!("BUILT") }')
    await file(
      bridge,
      "build.rs",
      'fn main() { println!("cargo:rustc-env=BUILT={}", helper::value()); }',
    )
    await project(helper, "helper")
    await file(helper, "src/lib.rs", "pub fn value() -> i32 { 42 }")
    const plainBuild = await invoke({ ...sample, env: { ...env, CARGO_INCREMENTAL: "0" } }, [json])
    assert.doesNotMatch(plainBuild.stderr, /environment variables may affect the loaded values/)
    const [plain] = commands(plainBuild)
    await execute(plain.executable, "42\n")
    const linux = `[target.'cfg(target_os = "linux")'.dependencies]`
    const wasip1 = "[target.wasm32-wasip1.dependencies]"
    const inactive = 'libc = "=0.2.189"'
    await project(
      bridge,
      "bridge",
      `${buildDependencies}\n${linux}\n${inactive}\n${wasip1}\n${inactive}`,
    )
    await project(
      helper,
      "helper",
      `[target.'cfg(target_os = "waffle")'.dependencies]\n${inactive}`,
    )
    await invoke(sample, [])
    await project(bridge, "bridge", buildDependencies)
    await project(helper, "helper", `${linux}\nlibc = "=0.2.191"`)
    await file(helper, "src/lib.rs", "pub fn value() -> libc::c_int { 43 }")
    const [bound] = commands(await invoke(sample, [json]))
    await execute(bound.executable, "43\n")
    await project(helper, "helper", `${linux}\nlibc = "=0.2.189"`)
    await invoke(sample, [], /helper requires libc =0.2.189/)
  },
  TEST_CAP_MS,
)

test(
  "boolean cfg flags honor Cargo conditions and configuration notes stay private",
  async () => {
    const sample = input("booleans")
    await project(sample.cwd, "booleans")
    const config = ".cargo/config.toml"
    await file(sample.cwd, config, `[target.'cfg(true)']\nrustflags=["-g"]`)
    await invoke(sample, [], /Remove target\.cfg\(true\)\.rustflags/)
    await file(
      sample.cwd,
      config,
      `[target.'cfg(false)']\nrustflags=["-g"]\n[target.wasm32-wasip1]\nrustflags=["-g"]\n[target.wasm32-wasip1-threads]\nlinker="clang"`,
    )
    const result = await invoke(
      { ...sample, env: { ...env, CARGO_INCREMENTAL: "0" } },
      ["--locked"],
      /lock file|lockfile/,
    )
    assert.doesNotMatch(result.stderr, /environment variables may affect the loaded values/)
    await file(sample.cwd, config, "[malformed")
    await invoke(sample, [], /TOML parse error/)
  },
  TEST_CAP_MS,
)

test(
  "libc requirements agree with Cargo on the pinned release",
  async () => {
    const sample = input("requirements")
    const cases = [
      "*",
      "=0.2.191",
      "=0.2",
      "^0.2.190",
      "~0.2",
      "0.2.*",
      ">=0.2.190, <0.3",
      "^0.2.191-alpha.1",
      "=0.2.189",
      "<0.2.191",
      ">0.2",
      "^0.0.1",
      "=0.2.191-alpha.1",
    ]
    await project(sample.cwd, "requirements", '[dependencies]\nlibc="=0.2.191"')
    const metadata = [
      "rustup",
      "run",
      RUST_NIGHTLY,
      "cargo",
      "metadata",
      "--format-version=1",
      "--color=never",
    ]
    await run(sample, metadata)
    for (const req of cases) {
      await project(sample.cwd, "requirements", `[dependencies]\nlibc="${req}"`)
      const accepted = acceptsLibc(req)
      const result = await run(
        sample,
        metadata.concat("--locked", "--offline"),
        accepted ? undefined : /error:/,
      )
      assert.equal(result.exitCode === 0, accepted, req)
    }
    assert.equal(acceptsLibc("||"), false)
  },
  TEST_CAP_MS,
)

test(
  "rejects incompatible dev, native build and procedural macro pins",
  async () => {
    for (const kind of ["build", "proc", "dev"]) {
      const sample = input(kind)
      const dev = kind === "dev"
      const section = kind === "build" ? "build-dependencies" : "dependencies"
      await project(
        sample.cwd,
        "sample",
        dev ? '[dev-dependencies]\nlibc="=0.2.189"' : `[${section}]\nnative={path="native"}`,
      )
      if (dev) {
        await file(sample.cwd, "examples/check.rs", "fn main() {}")
        await invoke(sample, [])
        await invoke(sample, ["--example", "check"], /sample requires libc =0.2.189/)
        continue
      }
      const native = join(sample.cwd, "native")
      await project(
        native,
        "native",
        `[lib]
proc-macro=${kind === "proc"}
[target.'cfg(target_os = "linux")'.dependencies]
libc="=0.2.189"`,
      )
      await file(native, "src/lib.rs", "")
      await file(sample.cwd, "build.rs", "fn main(){}")
      await invoke(sample, [], /native requires libc =0.2.189/)
    }
  },
  TEST_CAP_MS,
)

test(
  "Cargo diagnostics and failed artifact verification never report false success",
  async () => {
    const sample = input("events")
    await project(sample.cwd, "events", "", "fn main(){let unused=42;}")
    const args = ["--message-format", "json-render-diagnostics,json-diagnostic-short"]
    const built = await invoke(sample, args)
    const [event] = commands(built)
    assert.equal(event.fresh, false)
    const fresh = await invoke(sample, [json, "--message-format=json-diagnostic-rendered-ansi"])
    assert.equal(commands(fresh)[0].fresh, true)
    assert.match(fresh.stderr, /Verified/)
    for (const format of ["short", "human"]) {
      const result = await invoke(sample, [`--message-format=${format}`])
      assert.equal(result.stdout, "")
      assert.equal(result.stderr.match(/unused variable:/g)?.length, 1)
    }
    const bytes = await readFile(event.executable)
    const index = bytes.lastIndexOf(Buffer.from("\x04name"))
    assert.ok(index >= 0)
    bytes.write("gone", index + 1)
    await writeFile(event.executable, bytes)
    for (const flags of [[], [json]]) {
      const failed = await invoke(sample, flags, /Missing Wasm name section/)
      if (flags.length) assert.match(failed.stdout, /"fresh":true/)
      else assert.equal(failed.stdout, "")
    }
  },
  TEST_CAP_MS,
)

test(
  "reserved flags fail before compilation and unrelated settings survive",
  async () => {
    const sample = input("configuration")
    await project(sample.cwd, "configuration")
    const withEnv = (changes: NodeJS.ProcessEnv) => ({ ...sample, env: { ...env, ...changes } })
    for (const key of [
      "RUSTFLAGS",
      "CARGO_ENCODED_RUSTFLAGS",
      "CARGO_BUILD_RUSTFLAGS",
      "CARGO_TARGET_WASM32_UNKNOWN_WAFFLE_RUSTFLAGS",
      "CARGO_TARGET_WASM32_UNKNOWN_WAFFLE_LINKER",
      "CC_wasm32-unknown-waffle",
      "AR_wasm32_unknown_waffle",
      "CFLAGS_wasm32_unknown_waffle",
    ]) {
      await invoke(withEnv({ [key]: "unexpected" }), [], new RegExp(key))
    }
    await invoke(withEnv({ WASI_SDK_PATH: sample.cwd }), [], /WASI SDK 35.0/)
    await invoke(withEnv({ WAFFLE_SDK_ROOT: "relative" }), [], /WAFFLE_SDK_ROOT/)
    await invoke(sample, ["--target", "wasm32-wasip1"], /one Waffle/)
    await invoke(sample, ["--target", privateTarget, `--target=${privateTarget}`], /one Waffle/)
    await invoke(sample, [json, "--message-format=human"], /conflicting/)
    await invoke(sample, ["-Z", "build-std"], /build-std/)
    await invoke(sample, ["--config", 'build.rustflags=["-g"]'], /build.rustflags/)
    await invoke(sample, ["--config", 'env.RUSTC="other"'], /env.RUSTC/)
    await file(sample.cwd, "flags.toml", '[env]\nRUSTFLAGS={force=true,value="-g"}')
    await invoke(sample, ["--config", "flags.toml"], /env.RUSTFLAGS/)
    await file(sample.cwd, "flags.toml", '[env]\nCARGO_ENCODED_RUSTFLAGS={force=true,value=""}')
    await invoke(sample, ["--config", "flags.toml"], /env.CARGO_ENCODED_RUSTFLAGS/)
    const config = ".cargo/config.toml"
    await file(
      sample.cwd,
      config,
      `[target.'cfg(all(unix,any(windows,target_os = "waffle"),not(windows)))']\nrustflags=["-g"]`,
    )
    await invoke(sample, [], /rustflags/)
    await file(sample.cwd, config, `[target.'cfg(unknown(unix))']\nlinker="bad"`)
    await invoke(sample, [], /Cannot evaluate/)
    await file(
      sample.cwd,
      config,
      `[target.'cfg(windows)']\nrustflags=["-g"]\n[build]\nrustc-wrapper="missing"`,
    )
    await file(sample.cwd, "rust-toolchain.toml", '[toolchain]\nchannel="nonexistent"')
    const inherited = withEnv({
      RUSTC: "missing",
      RUSTUP_TOOLCHAIN: "nonexistent",
      RUSTC_WRAPPER: "missing",
      RUSTC_WORKSPACE_WRAPPER: "missing",
      CARGO: "missing",
      CARGO_BUILD_TARGET: "wrong",
      LD_LIBRARY_PATH: "/missing",
      CARGO_TARGET_DIR: "custom",
    })
    await project(sample.cwd, "configuration", '[dependencies]\nlibc="=0.2.191"')
    await file(sample.cwd, "src/lib.rs", "pub fn ok() -> libc::c_int { 0 }")
    const result = await invoke(inherited, ["--lib", json])
    assert.deepEqual(commands(result), [])
    assert.ok(result.stdout.includes(join(sample.cwd, "custom")))
  },
  TEST_CAP_MS,
)

test(
  "strip policies retain names and real filesystem imports",
  async () => {
    const sample = input("strip")
    for (const strip of ["true", '"symbols"', '"debuginfo"', '"none"']) {
      await project(
        sample.cwd,
        "strip",
        `[profile.dev]\ndebug=2\nstrip=${strip}`,
        'fn main(){println!("{}",std::fs::metadata(".").is_ok());}',
      )
      const [bin] = commands(await invoke(sample, [json]))
      const module = new WebAssembly.Module(await readFile(bin.executable))
      assert.ok(WebAssembly.Module.customSections(module, "name").length)
      assert.equal(
        WebAssembly.Module.customSections(module, ".debug_info").length > 0,
        strip === '"none"',
      )
      assert.ok(
        WebAssembly.Module.imports(module).some((entry) => entry.name === "path_filestat_get"),
      )
    }
  },
  TEST_CAP_MS,
)

test(
  "a conflicting source and an invalid entry never reach a successful link",
  async () => {
    const sample = input("bad")
    await project(join(sample.cwd, "replacement"), "libc")
    await file(sample.cwd, "replacement/src/lib.rs", "")
    await project(sample.cwd, "bad", '[dependencies]\nlibc={path="replacement"}')
    await invoke(sample, [], /conflicting source/)
    await project(
      sample.cwd,
      "bad",
      "",
      '#![no_main]\n#[unsafe(no_mangle)] pub extern "C" fn __main_void()->i32 {0}',
    )
    const failed = await invoke(sample, [json], /could not compile/)
    assert.match(failed.stdout, /__main_void|__main_argc_argv/)
  },
  TEST_CAP_MS,
)

test(
  "interrupted and concurrent cold installs publish once and relink on changed inputs",
  () => checkCache(input("cache")),
  TEST_CAP_MS,
)

test("option forwarding stops at the Cargo separator and keeps the order of repeated selections", () => {
  const forwarded = [
    "-p",
    "one",
    "-ptwo",
    "--bin",
    "x",
    "--bin=y",
    "-j4",
    "--",
    "--target",
    "foreign",
    json,
  ]
  const options = selection(["--target", threadsTarget, "--message-format=short"].concat(forwarded))
  assert.deepEqual(options.build, forwarded)
  assert.deepEqual(options.packages, ["one", "two"])
  assert.equal(options.stem, threadsTarget)
  assert.deepEqual(options.diagnostics, {
    json: false,
    value: "json-render-diagnostics,json-diagnostic-short",
  })
  for (const flag of ["--example=check", "--examples", "--tests", "--benches", "--all-targets"])
    assert.ok(selection([flag]).development)
})

test(
  "private limits relink, survive fresh hits and reject stale commands and competing flags",
  () => checkLimits(input("limits")),
  TEST_CAP_MS,
)

test(
  "a CMake prebuild uses the resolved SDK config and links into a Rust command",
  () => checkPrebuild(input("prebuild")),
  TEST_CAP_MS,
)
