import { build } from "./build.ts"
import { CargoFailure } from "./cargo.ts"
import { Profile } from "./link.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"

const usage = `Usage: cargo waffle build [--target wasm32-unknown-waffle[-threads]] [Cargo build options]
Build a Waffle command in the current Cargo project. The default target uses private memory.`
const [executable, command, ...args] = process.argv.slice(2)

async function main() {
  if (["version", "--version", "-V"].includes(command))
    return console.log(`cargo-waffle (${RUST_NIGHTLY})`)
  if (
    !command ||
    ["help", "--help", "-h"].includes(command) ||
    (command === "build" && ["--help", "-h"].includes(args[0]))
  )
    return console.log(usage)
  if (command !== "build") throw new Error(usage)
  await withStopSignal((signal) =>
    build({ executable, args, cwd: process.cwd(), profile: Profile.Std, signal }),
  )
}

try {
  await main()
} catch (error) {
  console.error(`cargo-waffle: ${error instanceof Error ? error.message : error}`)
  if (args.includes("--offline") || args.includes("--frozen"))
    console.error(
      "Run cargo waffle build online with the same target to populate missing SDK inputs and crates.",
    )
  process.exitCode = error instanceof CargoFailure ? error.status : 1
}
