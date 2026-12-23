import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { BunPlugin } from "bun"
import { compressSizes } from "./programs.ts"
import type { AssetSizeEntry } from "./types.ts"

export function resolveWafflePackageRoot(checkoutOrPkg: string): string {
  const abs = resolve(checkoutOrPkg)
  const nested = join(abs, "packages/waffle")
  if (existsSync(join(nested, "runtime.ts"))) return nested
  if (existsSync(join(abs, "runtime.ts"))) return abs
  throw new Error(`${checkoutOrPkg} is not a Waffle checkout (missing packages/waffle/runtime.ts)`)
}

/** Redirect `@waffle-os/runtime` imports from harness modules to a target Waffle checkout. */
export function waffleCheckoutPlugin(packageRoot: string): BunPlugin {
  return {
    name: "waffle-speed-checkout-redirect",
    setup(build) {
      build.onResolve({ filter: /^@waffle-os\/runtime(\/.*)?$/ }, (args) => {
        const sub = args.path.slice("@waffle-os/runtime".length)
        if (sub === "" || sub === "/") return { path: join(packageRoot, "index.ts") }
        if (sub === "/runtime") return { path: join(packageRoot, "runtime.ts") }
        if (sub === "/programs") return { path: join(packageRoot, "programs/index.ts") }
        const mapped = join(packageRoot, sub.slice(1))
        if (existsSync(mapped)) return { path: mapped }
        if (existsSync(`${mapped}.ts`)) return { path: `${mapped}.ts` }
        return { path: mapped }
      })
      build.onResolve({ filter: /^#prepared-receipt$/ }, () => ({
        path: join(packageRoot, "interrupt/prepared.ts"),
      }))
    },
  }
}

export async function buildBrowserBundle(
  entrypoint: string,
  packageRoot: string,
  minify = true,
): Promise<Uint8Array> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "esm",
    minify,
    plugins: [waffleCheckoutPlugin(packageRoot)],
  })
  if (!result.success) {
    throw new AggregateError(result.logs, `Failed to bundle ${entrypoint}`)
  }
  const jsOut = result.outputs.find((o) => o.path.endsWith(".js")) ?? result.outputs[0]
  if (!jsOut) throw new Error(`No output emitted for ${entrypoint}`)
  return new Uint8Array(await jsOut.arrayBuffer())
}

export interface WaffleRuntimeBundleSet {
  readonly routes: Readonly<Record<string, Uint8Array>>
  readonly sizes: readonly AssetSizeEntry[]
  readonly officialRuntimeSize?: Record<string, unknown>
  readonly officialGpuSize?: Record<string, unknown>
}

export async function buildWaffleRuntimeAssets(
  packageRoot: string,
  extraEntries: Readonly<Record<string, string>> = {},
): Promise<WaffleRuntimeBundleSet> {
  const workerEntries: readonly (readonly [string, string, string])[] = [
    ["/fs-worker.js", "browser/fs-worker.ts", "waffle-runtime"],
    ["/opfs-io-worker.js", "browser/opfs-io-worker.ts", "waffle-runtime"],
    ["/preview1-worker.js", "browser/preview1-worker.ts", "waffle-runtime"],
    ["/notification-worker.js", "browser/notification-worker.ts", "waffle-runtime"],
    ["/process-owner-worker.js", "browser/process-owner-worker.ts", "waffle-runtime"],
  ]
  const sizeOnlyEntries: readonly (readonly [string, string, AssetSizeEntry["category"]])[] = [
    ["core/index.ts", "core/index.ts", "waffle-runtime"],
    ["runtime.ts (full single bundle)", "runtime.ts", "waffle-runtime"],
    ["proc/index.ts", "proc/index.ts", "waffle-runtime"],
    ["vfs/wasi/adapter.ts", "vfs/wasi/adapter.ts", "waffle-runtime"],
    ["browser/shared-fs.ts", "browser/shared-fs.ts", "waffle-runtime"],
    ["browser/display/owner.ts", "browser/display/owner.ts", "waffle-gpu"],
    ["browser/display/service-worker.ts", "browser/display/service-worker.ts", "waffle-gpu"],
    ["browser/gpu/guest.ts", "browser/gpu/guest.ts", "waffle-gpu"],
  ]

  const routes: Record<string, Uint8Array> = {}
  const sizes: AssetSizeEntry[] = []

  for (const [routePath, relSource] of workerEntries) {
    const abs = join(packageRoot, relSource)
    const bytes = await buildBrowserBundle(abs, packageRoot, true)
    routes[routePath] = bytes
    const tsRoute = routePath.replace(/\.js$/, ".ts")
    routes[tsRoute] = bytes
    routes[`/${relSource}`] = bytes
    const measured = compressSizes(bytes)
    sizes.push({
      name: `worker:${relSource}`,
      category: "waffle-runtime",
      ...measured,
    })
  }

  for (const [label, relSource, category] of sizeOnlyEntries) {
    const abs = join(packageRoot, relSource)
    if (!existsSync(abs)) continue
    const bytes = await buildBrowserBundle(abs, packageRoot, true)
    const measured = compressSizes(bytes)
    sizes.push({ name: label, category, ...measured })
  }

  const netWasmPath = join(packageRoot, "browser/net/network.wasm")
  if (existsSync(netWasmPath)) {
    const bytes = new Uint8Array(await readFile(netWasmPath))
    sizes.push({
      name: "browser/net/network.wasm",
      category: "waffle-network",
      ...compressSizes(bytes),
    })
  }

  const wafflifyWasmPath = join(packageRoot, "interrupt/wafflify.wasm")
  if (existsSync(wafflifyWasmPath)) {
    const bytes = new Uint8Array(await readFile(wafflifyWasmPath))
    sizes.push({
      name: "interrupt/wafflify.wasm",
      category: "waffle-runtime",
      ...compressSizes(bytes),
    })
  }

  for (const [routePath, absSource] of Object.entries(extraEntries)) {
    routes[routePath] = await buildBrowserBundle(absSource, packageRoot, true)
  }

  let officialRuntimeSize: Record<string, unknown> | undefined
  let officialGpuSize: Record<string, unknown> | undefined
  const runtimeSizeScript = join(packageRoot, "tooling/runtime-size.ts")
  if (existsSync(runtimeSizeScript)) {
    const proc = Bun.spawnSync(["bun", runtimeSizeScript], { cwd: packageRoot })
    if (proc.exitCode === 0) {
      officialRuntimeSize = JSON.parse(proc.stdout.toString()) as Record<string, unknown>
    }
  }
  const gpuSizeScript = join(packageRoot, "tooling/gpu-size.ts")
  if (existsSync(gpuSizeScript)) {
    const proc = Bun.spawnSync(["bun", gpuSizeScript], { cwd: packageRoot })
    if (proc.exitCode === 0) {
      officialGpuSize = JSON.parse(proc.stdout.toString()) as Record<string, unknown>
    }
  }

  return { routes, sizes, officialRuntimeSize, officialGpuSize }
}

export function resolveCheckoutDir(packageRoot: string): string {
  const parent = dirname(dirname(packageRoot))
  if (existsSync(join(parent, ".git"))) return parent
  return packageRoot
}
