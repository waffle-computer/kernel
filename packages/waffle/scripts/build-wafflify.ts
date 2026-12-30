// Repository producer only. The archive carries the result and the checksum verifier.
import { execFileSync } from "node:child_process"
import { copyFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WAFFLIFY_INITIAL_BYTES, WAFFLIFY_MAXIMUM_BYTES } from "../memory/wafflify-limits.ts"
import { filesBelow, produce, type Producer, runProducer } from "../tooling/built-wasm.ts"
import { WAFFLIFY, WAFFLIFY_ASSETS } from "../tooling/program-tools-package.ts"

const target = "wasm32-unknown-unknown"
const builds: readonly { readonly module: string; readonly options: readonly string[] }[] = [
  // Pages download this one. One codegen unit makes it smaller without slowing the first fork.
  {
    module: WAFFLIFY_ASSETS.companion,
    options: ["--config", "profile.release.codegen-units=1"],
  },
  { module: WAFFLIFY_ASSETS.prepare, options: ["--features", "prepare"] },
]

function inputs(repository: string): readonly string[] {
  const members = ["wafflify", "wafflify-cli", "wafflify-wasm"]
  return [
    "rust-toolchain.toml",
    "crates/Cargo.toml",
    "crates/Cargo.lock",
    "packages/waffle/scripts/build-wafflify.ts",
    "packages/waffle/tooling/built-wasm.ts",
    "packages/waffle/tooling/program-tools-package.ts",
    "packages/waffle/memory/wafflify-limits.ts",
    "packages/waffle/memory/wasm-pages.ts",
  ].concat(
    members.map((member) => `crates/${member}/Cargo.toml`),
    members.flatMap((member) => filesBelow(repository, `crates/${member}/src`, ".rs")),
  )
}

/** Builds share one output path, so copy each module out before the next build. */
function compile(repository: string, options: readonly string[]): string {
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
        ...options,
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

const PRODUCER: Producer = {
  built: WAFFLIFY,
  inputs,
  make(root, repository) {
    for (const { module, options } of builds)
      copyFileSync(compile(repository, options), join(root, WAFFLIFY.folder, module))
  },
}
export const buildWafflify = (root: string, prebuilt: boolean): void =>
  produce(root, PRODUCER, prebuilt)

// CI uses the runner's Node before tool setup. A warm cache needs neither Bun nor Rust.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  runProducer(
    resolve(import.meta.dirname, ".."),
    PRODUCER,
    process.env.WAFFLE_WAFFLIFY_PREBUILT === "1",
  )
