// Repository producer only. The archive carries the result and the checksum verifier.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WAFFLIFY_INITIAL_BYTES, WAFFLIFY_MAXIMUM_BYTES } from "../memory/wafflify-limits.ts"
import {
  verifyWafflify,
  WAFFLIFY_ASSETS,
  wafflifyChecksums,
} from "../tooling/program-tools-package.ts"

const target = "wasm32-unknown-unknown"
const stamp = join("interrupt", WAFFLIFY_ASSETS.inputHash)
const builds: readonly { readonly module: string; readonly flags: readonly string[] }[] = [
  {
    module: WAFFLIFY_ASSETS.companion,
    // Pages download this build, and optimizing it as one unit removes 41 KB of its gzip size.
    // The prepare build gains nothing from it.
    flags: ["--config", 'profile.release.lto="fat"', "--config", "profile.release.codegen-units=1"],
  },
  { module: WAFFLIFY_ASSETS.prepare, flags: ["--features", "prepare"] },
]

function inputHash(root: string): string {
  const hash = createHash("sha256")
  const inputs = [
    "rust-toolchain.toml",
    "crates/Cargo.toml",
    "crates/Cargo.lock",
    "packages/waffle/scripts/build-wafflify.ts",
    "packages/waffle/tooling/program-tools-package.ts",
    "packages/waffle/memory/wafflify-limits.ts",
    "packages/waffle/memory/wasm-pages.ts",
  ]
  for (const member of ["wafflify", "wafflify-cli", "wafflify-wasm"]) {
    const directory = `crates/${member}`
    inputs.push(`${directory}/Cargo.toml`)
    const source = `${directory}/src`
    for (const file of readdirSync(join(root, source), { recursive: true, encoding: "utf8" }))
      if (file.endsWith(".rs")) inputs.push(`${source}/${file}`)
  }
  inputs.sort()
  // Frame names and digests so moving bytes between neighboring inputs changes the key.
  for (const file of inputs) {
    const content = createHash("sha256")
      .update(readFileSync(join(root, file)))
      .digest()
    hash.update(file).update("\0").update(content)
  }
  return hash.digest("hex")
}

/** Builds share one output path, so copy each module out before the next build. */
function compile(repository: string, flags: readonly string[]): string {
  const cwd = join(repository, "crates")
  const output = resolve(cwd, process.env.CARGO_TARGET_DIR ?? "target")
  try {
    execFileSync(
      "cargo",
      [
        "rustc",
        "--locked",
        "--release",
        "-p",
        "wafflify-wasm",
        "--target",
        target,
        "--target-dir",
        output,
        ...flags,
        "--",
        "-C",
        "link-arg=--import-memory",
        "-C",
        `link-arg=--initial-memory=${WAFFLIFY_INITIAL_BYTES}`,
        "-C",
        `link-arg=--max-memory=${WAFFLIFY_MAXIMUM_BYTES}`,
        "-C",
        "strip=symbols",
      ],
      { cwd, stdio: "inherit" },
    )
  } catch (cause) {
    throw new Error(
      `Wafflify build failed. Install the pinned Rust toolchain and run rustup target add ${target}.`,
      { cause },
    )
  }
  return join(output, target, "release/wafflify_wasm.wasm")
}

export function buildWafflify(root: string, prebuilt: boolean): void {
  const repository = resolve(root, "../..")
  const digest = inputHash(repository)
  const input = join(root, stamp)
  try {
    if (readFileSync(input, "utf8") !== digest)
      throw new Error("Wafflify artifact input hash does not match this source")
    verifyWafflify(root)
    return
  } catch (error) {
    if (prebuilt) throw error
  }
  for (const { module, flags } of builds)
    copyFileSync(compile(repository, flags), join(root, "interrupt", module))
  writeFileSync(join(root, "interrupt", WAFFLIFY_ASSETS.checksums), wafflifyChecksums(root))
  verifyWafflify(root)
  writeFileSync(input, digest)
}

// CI uses the runner's Node before tool setup. A warm cache needs neither Bun nor Rust.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = resolve(import.meta.dirname, "..")
  if (process.argv.includes("--cache-key")) {
    console.log(`key=wafflify-wasm-v1-${inputHash(resolve(root, "../.."))}`)
  } else {
    const prebuilt =
      process.argv.includes("--verify") || process.env.WAFFLE_WAFFLIFY_PREBUILT === "1"
    buildWafflify(root, prebuilt)
  }
}
