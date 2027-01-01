import { type Case, lines } from "../case.ts"
import { notYet } from "./not-yet.ts"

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

export default [notYet(rooms)]
