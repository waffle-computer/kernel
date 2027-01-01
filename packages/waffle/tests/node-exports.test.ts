import { expect, test } from "bun:test"
import { BRIDGE_SECTION } from "../kernel/abi/module-shape.ts"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  kernelOfAnotherBuild,
  kernelWithOtherBridge,
  kernelWithOtherImports,
} from "./kernel/page/old-kernel.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

test(
  "Node resolves every documented Node package entry to prepared JavaScript",
  () => {
    const root = resolve(import.meta.dir, "..")
    const metadata = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
      name: string
      exports: Record<string, Record<string, string>>
    }
    const entries = Object.entries(metadata.exports)
    const nodeEntries = entries.filter(([, target]) => typeof target.node === "string")
    expect(nodeEntries.map(([key]) => key)).toEqual([
      ".",
      "./workspaces",
      "./programs",
      "./preview",
      "./vite",
      "./tooling",
      "./testing/page-runner/framework",
      "./testing/page-runner/framework-page",
      "./testing/interrupt",
      "./testing/filesystem",
    ])
    const notInNode = entries.filter(([, target]) => target.node === undefined).map(([key]) => key)
    expect(notInNode).toEqual([
      // Nothing but types.
      "./adapter",
      "./workers/display",
      "./workers/media",
      "./workers/audio-worklet",
      "./testing/page-runner",
      "./testing/page-runner/page",
      "./testing/page-runner/playwright",
      "./testing/interrupt-browser-runner-control",
    ])
    for (const [key] of entries) {
      for (const target of Object.values(metadata.exports[key]!)) {
        if (target.startsWith("./")) expect(existsSync(resolve(root, target))).toBe(true)
      }
    }
    const specifiers = nodeEntries.map(([key]) => `${metadata.name}${key.slice(1)}`)
    const script = `
    import assert from "node:assert/strict";
    let allocations=0;
    Object.defineProperty(globalThis,"navigator",{configurable:true,get(){throw Error("Node import read navigator")}});
    globalThis.Worker=new Proxy(function(){},{construct(){allocations++;throw Error("Node import created Worker")}});
    globalThis.SharedArrayBuffer=new Proxy(SharedArrayBuffer,{construct(){allocations++;throw Error("Node import created shared backing")}});
    WebAssembly.Memory=new Proxy(WebAssembly.Memory,{construct(){allocations++;throw Error("Node import created memory")}});
    for (const specifier of ${JSON.stringify(specifiers)}) await import(specifier);
    assert.equal(allocations,0);
  `
    expect(() =>
      execFileSync("node", ["--input-type=module", "--eval", script], { cwd: root, stdio: "pipe" }),
    ).not.toThrow()
    const browserScript = `for (const specifier of ${JSON.stringify(notInNode.map((key) => `${metadata.name}${key.slice(1)}`))}) { try { await import(specifier); throw new Error(\`Node unexpectedly resolved ${"$"}{specifier}\`); } catch (error) { if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error; } }`
    expect(() =>
      execFileSync("node", ["--input-type=module", "--eval", browserScript], {
        cwd: root,
        stdio: "pipe",
      }),
    ).not.toThrow()
  },
  testCap(2),
)

test("Node gets what the program tools pack programs with", () => {
  const script = `
    const { loadProgramPacking } = await import("@waffle-os/runtime/tooling")
    console.log(typeof (await loadProgramPacking()))`
  const options = { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" } as const
  const said = execFileSync("node", ["--input-type=module", "--eval", script], options)
  expect(said).toBe("function\n")
})

test.each(["bun", "node"])(
  "%s runs both test filesystems through the package export",
  (host) => {
    const suffix = host === "node" ? "/dist/testing/filesystem.js" : "/testing/filesystem.ts"
    const script = `
      import assert from "node:assert/strict"
      import files from "node:fs/promises"
      const read = files.readFile
      const loaded = []
      files.readFile = (url, ...options) => {
        if (url instanceof URL && url.pathname.endsWith(".wasm")) loaded.push(url.href)
        return read(url, ...options)
      }
      const compile = WebAssembly.compile
      const broken = new WebAssembly.CompileError("could not compile")
      const foreign = new WebAssembly.LinkError("could not link")
      let attempts = 0
      let cores = 0
      let links = 0
      WebAssembly.Instance = new Proxy(WebAssembly.Instance, {
        construct(target, given) {
          if (given[1]?.kernel && ++links === 1) throw foreign
          return Reflect.construct(target, given)
        },
      })
      WebAssembly.compile = async bytes => {
        if (++attempts === 1) throw broken
        const module = await compile(bytes)
        if (WebAssembly.Module.customSections(module, "${BRIDGE_SECTION}").length) cores++
        return module
      }
      const { createTestFilesystem } = await import("@waffle-os/runtime/testing/filesystem")
      assert.deepEqual(loaded, [])
      assert.equal(attempts, 0)
      for (const cause of [broken, foreign])
        await assert.rejects(createTestFilesystem(), error =>
          error.cause === cause && error.url.endsWith("/kernel/core/kernel.wasm"))
      const entry = import.meta.resolve("@waffle-os/runtime/testing/filesystem")
      assert.ok(entry.endsWith("${suffix}"), entry)
      await Promise.all(["memory", "disk"].map(async storage => {
        const fs = await createTestFilesystem({ storage })
        try {
          const root = await fs.root("/")
          await root.mkdir("src")
          assert.equal((await root.stat("src")).kind, "directory")
          const [barrier] = await fs.sync()
          assert.equal(barrier.kind, storage === "disk" ? "durable" : "volatile")
        } finally {
          await fs.dispose()
        }
      }))
      // The one that did not link is compiled again, and both filesystems share that.
      assert.equal(cores, 2)
      const core = new URL("../kernel/core/kernel.wasm", entry).href
      assert.deepEqual(loaded, [core, core, core])
      console.log("done")`
    const flags = host === "node" ? ["--input-type=module"] : []
    const result = execFileSync(host, flags.concat("--eval", script), {
      cwd: import.meta.dir,
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    })
    expect(result).toBe("done\n")
  },
  testCap(),
)

const HOSTS = ["bun", "node"] as const
const STORAGES = ["memory", "disk"] as const
const WRONG_KERNELS = [
  ["is of another build", kernelOfAnotherBuild],
  ["wants other imports", kernelWithOtherImports],
  ["has a bridge that does", kernelWithOtherBridge],
] as const
test.each(
  HOSTS.flatMap((host) =>
    STORAGES.flatMap((storage) =>
      WRONG_KERNELS.map(([what, wrong]) => [host, storage, what, wrong] as const),
    ),
  ),
)(
  "in %s, files in %s name a kernel that %s, and the next try reads the file again",
  async (host, storage, _what, wrong) => {
    const folder = await mkdtemp(join(tmpdir(), "waffle-other-kernel-"))
    const other = join(folder, "kernel.wasm")
    await Bun.write(other, await wrong())
    const script = `
      import assert from "node:assert/strict"
      import files from "node:fs/promises"
      const read = files.readFile
      let reads = 0
      files.readFile = (url, ...options) => {
        if (!(url instanceof URL && url.pathname.endsWith("/kernel.wasm"))) return read(url, ...options)
        return ++reads === 1 ? read(${JSON.stringify(other)}, ...options) : read(url, ...options)
      }
      const { createTestFilesystem } = await import("@waffle-os/runtime/testing/filesystem")
      const start = () => createTestFilesystem({ storage: "${storage}" })
      await assert.rejects(start(), error => {
        assert.equal(error.name, "RuntimeFileError")
        assert.equal(error.reason, "other-version")
        assert.ok(error.url.endsWith("/kernel/core/kernel.wasm"), error.url)
        assert.ok(error.cause instanceof WebAssembly.LinkError, String(error.cause))
        return true
      })
      const fs = await start()
      try {
        await (await fs.root("/")).mkdir("src")
      } finally {
        await fs.dispose()
      }
      assert.equal(reads, 2)
      console.log("done")`
    const flags = host === "node" ? ["--input-type=module"] : []
    try {
      const result = execFileSync(host, flags.concat("--eval", script), {
        cwd: import.meta.dir,
        encoding: "utf8",
        timeout: CHILD_LIMIT_MS,
      })
      expect(result).toBe("done\n")
    } finally {
      await rm(folder, { recursive: true })
    }
  },
  testCap(),
)
