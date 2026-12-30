import assert from "node:assert/strict"
import { build, Command, inspect, resolveProject } from "./build.ts"
import { CargoFailure } from "./cargo.ts"
import { Profile } from "./link.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"

const config = "config"
const usage = `Usage: cargo waffle build [--max-memory BYTES] [--stack-size BYTES] [--cpp] [Cargo build options]
       cargo waffle config [same options] (print resolved SDK inputs as JSON)
       cargo waffle clippy [Cargo clippy options] [-- lint options]
       cargo waffle tree [Cargo tree options]

Select --target wasm32-unknown-waffle (default) or wasm32-unknown-waffle-threads.
Only build links and verifies Waffle commands.`
const [executable, command, ...args] = process.argv.slice(2)

async function main() {
  if (["version", "--version", "-V"].includes(command))
    return console.log(`cargo-waffle (${RUST_NIGHTLY})`)
  if (!command || ["help", "--help", "-h"].includes(command)) return console.log(usage)
  if (
    command !== config &&
    command !== Command.Build &&
    command !== Command.Clippy &&
    command !== Command.Tree
  )
    throw new Error(usage)
  if (["--help", "-h"].includes(args[0])) return console.log(usage)
  await withStopSignal(async (signal) => {
    const request = { executable, args, cwd: process.cwd(), profile: Profile.Std, signal }
    if (command === config) {
      const { inputs } = await resolveProject(request)
      assert.ok(inputs)
      return console.log(JSON.stringify(inputs()))
    }
    if (command === Command.Build) return build(request)
    return inspect(request, command)
  })
}

try {
  await main()
} catch (error) {
  console.error(`cargo-waffle: ${error instanceof Error ? error.message : error}`)
  if (args.includes("--offline") || args.includes("--frozen"))
    console.error(
      `Run cargo waffle ${command} online with the same target to populate missing SDK inputs and crates.`,
    )
  process.exitCode = error instanceof CargoFailure ? error.status : 1
}
