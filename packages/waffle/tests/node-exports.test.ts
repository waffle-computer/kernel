import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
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
      import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem"
      const entry = import.meta.resolve("@waffle-os/runtime/testing/filesystem")
      assert.ok(entry.endsWith("${suffix}"), entry)
      for (const storage of ["memory", "disk"]) {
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
      }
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
