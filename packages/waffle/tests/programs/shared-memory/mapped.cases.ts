import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = ["mapped-single", "mapped-thread"].map((program) => ({
  name: `${program} protects and resizes a mapping after close`,
  script: program,
  out: lines("shared mapping ok"),
  fails: { typescript: "shared mappings need the Rust core" },
}))

export default cases
