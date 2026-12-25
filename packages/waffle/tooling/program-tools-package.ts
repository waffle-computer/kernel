import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"

/** Repository directory the program tools come from, relative to the repository root. */
export const programToolsSourceDirectory = "tools"
/** Package directory prepare copies them into; the package's `files` publishes it. */
export const programToolsDestination = "tooling/program"
/** Repository directory the static Wayland SDK build inputs come from. */
export const waylandSdkSourceDirectory = "tools/wayland-sdk"
/** Package directory prepare copies Wayland SDK build inputs into. */
export const waylandSdkDestination = "tooling/program/wayland-sdk"
export const waylandSdkSources = [
  "sources.json",
  "build-include/config.h",
  "build-include/linux/input-event-codes.h",
  "build-include/linux/input.h",
  "build-include/sys/epoll.h",
  "ffi/arity.h",
  "ffi/ffi.c",
  "ffi/ffi.h",
  "xkbcommon/config.h",
] as const
export const wasiCommandBundle = "wasi-command.mjs"
export const wasiCommandSources = [
  "program-wasi-command.ts",
  "program-wasi-ask.ts",
  "program-wasi-clock.ts",
  "program-wasi-locks.ts",
  "program-wasi-lock-table.ts",
  "program-wasi-kernel.ts",
  "program-wasi-paths.ts",
  "wasm-function-imports.ts",
] as const
/**
 * The runner's kernel path loads the runtime by its package name, so an installed runner uses
 * the package's own Node entry points instead of carrying a second copy of the runtime.
 */
const wasiCommandExternals = ["node:*", "@waffle-os/runtime", "@waffle-os/runtime/*"]
export const programToolSources = [
  "tar-gz.ts",
  "ci-release-download.ts",
  "wasi-libc-install.ts",
  "wasi-cxx-sysroot-outputs.txt",
  "program-build-tools.ts",
  "waffle-process.cfg",
  "program-fork-verifier.ts",
  "program-fork-wasm.ts",
  "wasm-format.ts",
  "shared-memory-limits.ts",
  "program-optimize.ts",
  "program-derivation.ts",
  "program-pack.ts",
  "program-preparation.ts",
  "wasm-function-imports.ts",
  "program-symbols.ts",
] as const

function canonicalRepository(repository: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"))
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("name" in manifest) ||
      manifest.name !== "waffle-monorepo"
    )
      return false
    const git = (args: readonly string[]) =>
      execFileSync("git", args, {
        cwd: repository,
        encoding: "utf8",
        stdio: "pipe",
      }).trim()
    if (realpathSync(git(["rev-parse", "--show-toplevel"])) !== realpathSync(repository))
      return false
    return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)waffle-computer\/kernel(?:\.git)?$/i.test(
      git(["remote", "get-url", "origin"]),
    )
  } catch {
    return false
  }
}

/** Package exact canonical sources, never a second hand-maintained implementation. */
export async function packageProgramTools(root: string, bundle = bundleWasiCommand): Promise<void> {
  const repository = resolve(root, "../..")
  const destination = join(root, programToolsDestination)
  if (resolve(root) !== join(repository, "packages/waffle") || !canonicalRepository(repository)) {
    assert.ok(
      existsSync(join(destination, "program-transformer.json")),
      "Missing packaged program tools",
    )
    const runner = lstatSync(join(destination, wasiCommandBundle), { throwIfNoEntry: false })
    assert.ok(runner?.isFile() && runner.size > 0, "Missing packaged WASI command")
    return
  }
  const source = join(repository, programToolsSourceDirectory)
  mkdirSync(destination, { recursive: true })
  for (const file of programToolSources) copyFileSync(join(source, file), join(destination, file))
  const waylandSource = join(repository, waylandSdkSourceDirectory)
  const waylandDestination = join(root, waylandSdkDestination)
  for (const file of waylandSdkSources) {
    const target = join(waylandDestination, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(waylandSource, file), target)
  }
  const hash = (file: string) =>
    createHash("sha256")
      .update(readFileSync(join(source, file)))
      .digest("hex")
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repository,
    encoding: "utf8",
  }).trim()
  assert.match(commit, /^[a-f0-9]{40}$/)
  writeFileSync(
    join(destination, "program-transformer.json"),
    JSON.stringify({
      commit,
      buildToolsSha256: hash("program-build-tools.ts"),
      optimizerSourceSha256: hash("program-optimize.ts"),
    }) + "\n",
  )
  await bundle(root, source)
}

/** Only a producer has runner sources. An installed package keeps its prepared bundle. */
async function bundleWasiCommand(root: string, source: string): Promise<void> {
  const output = join(root, programToolsDestination, wasiCommandBundle)
  const result = await Bun.build({
    entrypoints: [join(source, wasiCommandSources[0])],
    target: "node",
    format: "esm",
    minify: true,
    external: wasiCommandExternals,
    define: { WAFFLE_BUNDLED_WASI_COMMAND: "true" },
  })
  const [entry] = result.outputs
  if (!result.success || !entry || result.outputs.length !== 1)
    throw new AggregateError(result.logs, "Expected one self-contained Node WASI command")
  await Bun.write(output, entry)
}

/** Both builds of `crates/wafflify-wasm` and what covers them. The source tree retains the producer
 * stamp. Node also needs its own relative module URLs. */
export const WAFFLIFY_ASSETS = {
  /** Synthesizes rewind companions. The only build the runtime names, so the only one in a page. */
  companion: "wafflify.wasm",
  /** Also prepares programs, for `loadWafflifyPreparation` and this repository's tests. */
  prepare: "wafflify-prepare.wasm",
  checksums: "wafflify.sha256",
  inputHash: "wafflify.input-hash",
} as const

const WAFFLIFY_MODULES = [WAFFLIFY_ASSETS.companion, WAFFLIFY_ASSETS.prepare] as const

/** One `sha256sum` line per build, so neither can be replaced or left out alone. */
export function wafflifyChecksums(root: string): string {
  return WAFFLIFY_MODULES.map((module) => {
    const bytes = readFileSync(join(root, "interrupt", module))
    return `${createHash("sha256").update(bytes).digest("hex")}  ${module}\n`
  }).join("")
}

/** A prepared archive has no Rust workspace and never launches a compiler. */
export function verifyWafflify(root: string): void {
  assert.equal(
    readFileSync(join(root, "interrupt", WAFFLIFY_ASSETS.checksums), "utf8"),
    wafflifyChecksums(root),
    "Wafflify artifact checksum mismatch",
  )
}

export function prepareWafflify(root: string): void {
  const repository = resolve(root, "../..")
  if (resolve(root) === join(repository, "packages/waffle") && canonicalRepository(repository)) {
    execFileSync(process.execPath, [join(root, "scripts/build-wafflify.ts")], { stdio: "inherit" })
    return
  }
  verifyWafflify(root)
}
