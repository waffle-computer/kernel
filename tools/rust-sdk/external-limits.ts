import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import { verifyPrivateStack } from "../program-fork-wasm.ts"
import { withCommand } from "./command.ts"
import { commands, file, invoke, json, project, run, type Project } from "./external-project.ts"

const guest = `use std::arch::wasm32::{memory_grow, memory_size};
fn main() {
    let pages = memory_size::<0>();
    assert!(pages < 4096);
    let result = memory_grow::<0>(4097 - pages);
    if result == usize::MAX {
        assert_eq!(memory_size::<0>(), pages);
        println!("refused");
        return;
    }
    assert_eq!(result, pages);
    assert_eq!(memory_size::<0>(), 4097);
    println!("grew");
}`

async function checkCommand(bytes: Uint8Array<ArrayBuffer>, maximum: number, stack: number) {
  const [memory] = parseModuleMemory(bytes)
  assert.equal(memory.maximumPages, maximum)
  assert.equal(memory.kind, "private")
  assert.equal(memory.origin, "defined")
  const path = "/bin/limits"
  verifyPrivateStack(path, bytes, new WebAssembly.Module(bytes), stack)
  let output: string | undefined
  await withCommand(path, bytes, async (runtime) => {
    const result = await runtime.run(path, [], { cwd: "/work", deadlineMs: 60_000 })
    assert.equal(result.exit?.code, 0, new TextDecoder().decode(result.stderr.bytes))
    output = new TextDecoder().decode(result.stdout.bytes)
  })
  assert.equal(output, maximum > 4096 ? "grew\n" : "refused\n")
}

async function rejectCached(
  input: Project,
  path: string,
  args: string[],
  stale: Buffer,
  reason: RegExp,
) {
  const original = await readFile(path)
  try {
    await writeFile(path, stale)
    const result = await invoke(input, args, reason)
    const events = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(events.find((event) => event.executable === path)?.fresh, true)
  } finally {
    await writeFile(path, original)
  }
}

export async function checkLimits(input: Project) {
  await project(input.cwd, "limits", "", guest)
  const [first] = commands(await invoke(input, [json]))
  const path = first.executable
  const defaults = await readFile(path)
  await checkCommand(defaults, 4096, 1048576)
  const large = [json, "--max-memory=1073741824"]
  const [raised] = commands(await invoke(input, large))
  assert.equal(raised.executable, path)
  assert.equal(raised.fresh, false)
  const smallerStack = await readFile(path)
  await rejectCached(input, path, large, defaults, /guest memory cap changed/)

  const custom = large.concat("--stack-size", "8388608")
  const [built] = commands(await run(input, ["cargo", "waffle", "build"].concat(custom)))
  assert.equal(built.executable, path)
  assert.equal(built.fresh, false)
  await checkCommand(await readFile(path), 16384, 8388608)
  await rejectCached(input, path, custom, smallerStack, /__stack_pointer/)
  assert.equal(commands(await invoke(input, custom.concat("--frozen")))[0].fresh, true)

  const [restored] = commands(await invoke(input, [json]))
  assert.equal(restored.executable, path)
  await checkCommand(await readFile(path), 4096, 1048576)
  for (const flag of ["-Wl,--max-memory=268435456", "-Wl,-z,stack-size=1048576"]) {
    await file(input.cwd, "build.rs", `fn main(){println!("cargo:rustc-link-arg=${flag}");}`)
    const failed = await invoke(input, [json], /could not compile/)
    assert.match(failed.stdout, /Remove competing link arguments/)
  }
  await file(input.cwd, "build.rs", "fn main() {}")
  const tooSmall = await invoke(
    input,
    [json, "--stack-size=1048560", "--max-memory=1048576"],
    /could not compile/,
  )
  assert.match(tooSmall.stdout, /maximum memory too small/)
}
