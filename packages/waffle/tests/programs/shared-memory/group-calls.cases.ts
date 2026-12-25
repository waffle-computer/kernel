/** The calls of a memory group, which the new kernel doesn't have yet. `docs/host-abi.md` says what they answer until then. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "a program that has the calls of a memory group starts, and each says that it isn't there",
    script: "group-calls",
    out: lines("18 calls, 18 of them say ENOSYS"),
    fails: { linux: "it has no such calls" },
  },
]
export default cases
