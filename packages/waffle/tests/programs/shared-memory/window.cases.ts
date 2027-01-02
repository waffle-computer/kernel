/** Windows, as Wayland has them. */
import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const cases: readonly Case[] = [
  {
    name: "window: another program shows it",
    script: "window shows; echo status $?",
    out: lines(
      "160 x 120, and it can't get shorter: 1",
      "320 x 200, and it can't get shorter: 1",
      "120 frames, 0 wrong pixels",
      "status 0",
      "its last picture stays: dead",
      "status 0",
    ),
  },
  {
    name: "window: its program is killed",
    script: "window dies; echo status $?",
    out: lines(
      "160 x 120, and it can't get shorter: 1",
      "320 x 200, and it can't get shorter: 1",
      "120 frames, 0 wrong pixels",
      "ended by signal 9",
      "its last picture stays: dead",
      "status 0",
    ),
  },
]
export default cases.map(mapsFiles)
