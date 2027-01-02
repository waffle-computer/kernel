import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const rooms: Case = {
  name: "threads that find no reserved room for their exchanges",
  script: "rooms; echo status $?",
  out: lines(
    "the rooms are used again: yes",
    "and in a copy: yes",
    "and afterwards: yes",
    "status 0",
  ),
}

const many: Case = {
  name: "128 threads exchange with one file at the same time, and most of them find no reserved room",
  script: "rooms many; echo status $?",
  out: lines("saw what the next one has stored: 128", "stores in the file: 128", "status 0"),
}

export default [rooms, many].map(mapsFiles)
