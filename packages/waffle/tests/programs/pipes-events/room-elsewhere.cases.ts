/** Room in a pipe that comes from others. */
import { type Case, lines } from "../case.ts"

const ALL = "write exited with 0, poll exited with 0, epoll_wait exited with 0"
const cases: readonly Case[] = [
  {
    name: "somebody waits for room in a full pipe while another process has very many",
    script: "room-elsewhere",
    out: lines(...["closed", "read", "their process ends"].map((how) => `${how}: ${ALL}`)),
  },
]
export default cases
