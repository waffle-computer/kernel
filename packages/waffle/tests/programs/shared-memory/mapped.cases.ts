import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const cases: readonly Case[] = ["mapped-single", "mapped-thread"].map((program) => ({
  name: `${program} protects and resizes a mapping after close`,
  script: program,
  out: lines("shared mapping ok"),
}))

export default cases.map(mapsFiles)
