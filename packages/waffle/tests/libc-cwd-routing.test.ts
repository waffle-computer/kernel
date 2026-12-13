import { expect, test } from "bun:test"
import { join } from "node:path"
import { commandProcessImports } from "../../../tools/program-wasi-command.ts"
import { Wasi } from "../core/wasi.ts"
import { installLibcProfile } from "../core/wasi/libc-profile.ts"
import { CwdRoute } from "../core/wasi/preview1-flags.ts"
import { RIGHT_PATH_OPEN } from "../core/rights.ts"
import { TestVfs } from "./vfs-test-fs.ts"

const fixtures = process.env.WAFFLE_LIBC_FIXTURES
const commands = ["command-cwd-c", "command-cwd-c-opt", "command-cwd-rust", "command-cwd-rust-opt"]
const cwd = "/work/深"
const decoder = new TextDecoder()
const steps = ["ctor", "main"]

function seed(fs: TestVfs, base: string) {
  fs.writeFile(base + "/rel.txt", base)
  for (const step of steps) fs.writeFile(base + "/" + step + "-from.txt", step)
}

function run(
  module: WebAssembly.Module,
  preopens: Record<string, string>,
  deny?: number,
  invalid = false,
) {
  const fs = new TestVfs()
  seed(fs, cwd)
  seed(fs, "/decoy/深")
  expect(fs.chdir(cwd)).toBe(0)
  let memory: WebAssembly.Memory
  let stdout = ""
  const wasi = new Wasi({
    args: ["command"],
    env: { PWD: "/decoy" },
    fs,
    preopens,
    namespaces: { runtime_proc: commandProcessImports(() => memory) },
    stdout: (bytes) => {
      stdout += decoder.decode(bytes)
    },
    stderr() {},
    sleep() {},
  })
  try {
    if (deny !== undefined) {
      const entry = wasi.descriptors.get(deny)!
      expect(
        wasi.descriptors.setRights(
          deny,
          entry.rightsBase & ~RIGHT_PATH_OPEN,
          entry.rightsInheriting,
        ),
      ).toBe(0)
    }
    installLibcProfile(wasi)
    const imports = wasi.imports(module)
    const route = imports.runtime_fs!.cwd_route as () => number
    expect(route()).toBe(CwdRoute.PREOPENS)
    if (invalid) imports.runtime_fs!.cwd_route = () => 42
    const instance = new WebAssembly.Instance(module, imports)
    memory = instance.exports.memory as WebAssembly.Memory
    const exit = wasi.start(instance)
    checkFiles(fs, exit)
    return { exit, stdout }
  } finally {
    wasi.descriptors.dispose()
    fs.close()
  }
}

function checkFiles(fs: TestVfs, exit: number) {
  for (const step of steps) {
    expect(decoder.decode(fs.readFile("/decoy/深/" + step + "-from.txt"))).toBe(step)
    expect(fs.readFile("/decoy/深/" + step + "-to.txt")).toBeUndefined()
    if (exit === 0) {
      expect(fs.readFile(cwd + "/" + step + "-from.txt")).toBeUndefined()
      expect(decoder.decode(fs.readFile(cwd + "/" + step + "-to.txt"))).toBe(step)
    }
  }
}

for (const command of commands) {
  test.skipIf(!fixtures)(
    command + " selects whole guest prefixes and respects narrower grants",
    async () => {
      const module = new WebAssembly.Module(
        await Bun.file(join(fixtures!, command + ".wasm")).arrayBuffer(),
      )
      const matching = { "/elsewhere": cwd, [cwd]: cwd }
      const overlap = { "/work": "/decoy", [cwd]: cwd }
      const good = run(module, matching)
      expect(good.exit).toBe(0)
      expect(good.stdout).toContain("ctor_rel=" + cwd + "\nctor_rename=0")
      expect(good.stdout).toContain("main_rel=" + cwd + "\nmain_rename=0")
      expect(run(module, overlap, 3)).toEqual(good)
      expect(run(module, overlap, 4).exit).not.toBe(0)
      expect(run(module, { "/elsewhere": cwd, "/wor": "/work" }).exit).not.toBe(0)
      expect(() => run(module, matching, undefined, true)).toThrow(WebAssembly.RuntimeError)
    },
  )
}
