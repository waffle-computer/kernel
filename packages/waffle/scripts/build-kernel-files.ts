/**
 * Puts the kernel's core into the package, unless what is there was made of this source. Only this repository can build it.
 *
 * The numbers that Rust shares with TypeScript are in `crates/kernel/abi/src/layout.rs`, which `tooling/kernel-tables.ts` writes.
 * So the files in TypeScript that they come from are none of the inputs.
 */
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { filesBelow, type Producer, runProducer } from "../tooling/built-wasm.ts"
import { KERNEL } from "../tooling/program-tools-package.ts"
import { buildForPage } from "./build-kernel.ts"

const CRATES = ["abi", "bridge", "core", "ground"]
/** So many digits tell two builds apart. Every page loads them. */
const BUILD_DIGITS = 16
const buildOf = (inputs: string): string => inputs.slice(0, BUILD_DIGITS)
const stampOf = (inputs: string): string =>
  `// Made by packages/waffle/scripts/build-kernel-files.ts. Do not edit.
/** Stands for all that the modules beside this file were built from. Each of them has it too. */
export const KERNEL_BUILD = "${buildOf(inputs)}"
`

export const PRODUCER: Producer = {
  built: KERNEL,
  inputs: (repository) =>
    [
      "rust-toolchain.toml",
      "crates/kernel/.cargo/config.toml",
      "crates/kernel/Cargo.toml",
      "crates/kernel/Cargo.lock",
      "crates/kernel/exchange/Cargo.toml",
      "crates/kernel/exchange/Cargo.lock",
      "packages/waffle/kernel/shared-memory/exchange/contract.ts",
      "packages/waffle/kernel/abi/module-shape.ts",
      "packages/waffle/kernel/core/source.ts",
      "packages/waffle/memory/wasm-format.ts",
      "packages/waffle/scripts/build-kernel-files.ts",
      "packages/waffle/scripts/build-kernel.ts",
      "packages/waffle/scripts/kernel-module.ts",
      "packages/waffle/tooling/built-wasm.ts",
      "packages/waffle/tooling/program-tools-package.ts",
    ].concat(
      filesBelow(repository, "crates/kernel/exchange/src", ".rs"),
      CRATES.flatMap((crate) => filesBelow(repository, `crates/kernel/${crate}`, ".rs", ".toml")),
    ),
  make: (root, repository, inputs) =>
    buildForPage(repository, join(root, KERNEL.folder), buildOf(inputs)),
  stampOf,
}

// CI uses the runner's Node before tool setup, as for Wafflify.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  runProducer(
    resolve(import.meta.dirname, ".."),
    PRODUCER,
    process.env.WAFFLE_KERNEL_PREBUILT === "1",
  )
