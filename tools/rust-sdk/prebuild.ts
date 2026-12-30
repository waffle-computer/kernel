import assert from "node:assert/strict"
import { copyFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { withCommand } from "./command.ts"
import { commands, file, invoke, json, project, run, type Project } from "./external-project.ts"

const limits = ["--max-memory", "1073741824", "--stack-size", "8388608"]
const mixed = limits.concat("--cpp")
const archive = "native"

async function configure(input: Project, args: string[]) {
  const result = await run(input, ["cargo", "waffle", "config"].concat(args))
  assert.doesNotMatch(result.stderr, /Verified/)
  assert.ok(!result.stdout.includes("host-only-value"))
  return JSON.parse(result.stdout)
}

async function prebuild(input: Project) {
  const { cwd } = input
  const config = await configure(input, mixed)
  const cached = await configure(input, mixed.concat("--frozen"))
  assert.deepEqual(cached, config)
  assert.match(config.identity, /^[0-9a-f]{64}$/)
  assert.equal(config.memory.maxBytes, 1073741824)
  assert.equal(config.memory.stackBytes, 8388608)
  const defaults = await configure(input, ["--cpp", "--frozen"])
  assert.notEqual(defaults.identity, config.identity)
  assert.equal(defaults.sysroot, config.sysroot)
  await file(
    cwd,
    "CMakeLists.txt",
    `cmake_minimum_required(VERSION 3.31)
project(probe LANGUAGES C CXX)
add_library(probe STATIC count.cpp clocks.c)
`,
  )
  await copyFile(join(import.meta.dir, "cpp/clocks.c"), join(cwd, "clocks.c"))
  await file(
    cwd,
    "count.cpp",
    `#include <string>
#ifdef __EXCEPTIONS
#error "Expected C++ without exceptions"
#endif
extern "C" int check_clocks();
extern "C" int count() {
  if (!check_clocks()) return -1;
  return static_cast<int>(std::string(77, 'x').size());
}
`,
  )
  await run(
    input,
    ["cmake", "-S", ".", "-B", archive, "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"].concat(config.cmake),
  )
  await run(input, ["cmake", "--build", archive])
  const built = await readFile(join(cwd, archive, "compile_commands.json"), "utf8")
  const units: { command: string }[] = JSON.parse(built)
  assert.equal(units.length, 2)
  for (const { command } of units) {
    assert.ok(command.includes(config.sysroot), command)
    assert.ok(command.includes("--target=wasm32-wasip1"), command)
    assert.ok(command.includes("-disable-red-zone"), command)
  }
  assert.ok(units.some(({ command }) => command.includes(config.tools.cxx)))
}

export async function checkPrebuild(base: Project) {
  const input = { ...base, env: { ...base.env, PREBUILD_TEST: "host-only-value" } }
  await project(
    input.cwd,
    "prebuilt",
    "",
    `unsafe extern "C" { fn count() -> i32; }
fn main() { println!("{}", unsafe { count() }); }`,
  )
  await file(
    input.cwd,
    "build.rs",
    `fn main() {
    println!("cargo:rustc-link-search=native={}/${archive}", env!("CARGO_MANIFEST_DIR"));
    println!("cargo:rustc-link-lib=static=probe");
}`,
  )
  await prebuild(input)
  const [binary] = commands(await invoke(input, mixed.concat(json, "--locked")))
  const bytes = new Uint8Array(await readFile(binary.executable))
  const path = "/bin/prebuilt"
  let output: string | undefined
  await withCommand(path, bytes, async (runtime) => {
    const result = await runtime.run(path, [], { cwd: "/work", deadlineMs: 60_000 })
    assert.equal(new TextDecoder().decode(result.stderr.bytes), "")
    assert.equal(result.exit?.code, 0)
    output = new TextDecoder().decode(result.stdout.bytes)
  })
  assert.equal(output, "77\n")
}
