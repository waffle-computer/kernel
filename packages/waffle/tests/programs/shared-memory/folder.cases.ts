/** `/dev/shm`, the folder where memory with a name is. */
import { type Case, lines } from "../case.ts"
import { notYet } from "./not-yet.ts"

const cases: readonly Case[] = [
  {
    name: "/dev/shm: a script makes, renames and removes a file there",
    script: `echo one > /dev/shm/a && cat /dev/shm/a
      mv /dev/shm/a /dev/shm/b && ls /dev/shm
      rm /dev/shm/b && ls /dev/shm | wc -l`,
    out: lines("one", "b", 0),
  },
  {
    name: "/dev/shm: everybody may write there, and only the owner removes a file",
    script: "stat -c %a /dev/shm",
    out: lines(1777),
    fails: { linux: "the folder of the sandbox belongs to the user alone" },
  },
  {
    name: "/dev/shm: a file that a script has written is what shm_open finds",
    script: "echo from the shell > /dev/shm/piece; named shows; ls /dev/shm",
    out: lines("from the shell"),
  },
]
export default cases.map(notYet)
