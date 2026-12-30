/** `/dev/shm`, the folder where memory with a name is. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "/dev/shm: a script makes, renames and removes a file there",
    fails: { typescript: "/dev/shm is missing" },
    script: `cd /dev/shm || exit; rm -f a b
      echo one > a && cat a
      mv a b && ls a b 2> /dev/null
      rm b && [ ! -e b ] && echo gone`,
    out: lines("one", "b", "gone"),
  },
  {
    name: "/dev/shm: everybody may write there, and only the owner removes a file",
    script: "ls -ld /dev/shm | cut -c 1-10",
    out: lines("drwxrwxrwt"),
    fails: {
      typescript: "/dev/shm is missing",
      linux: "the folder of the sandbox belongs to the user alone",
    },
  },
  {
    name: "/dev/shm: a file that a script has written is what shm_open finds",
    fails: { typescript: "/dev/shm is missing" },
    script: "echo from the shell > /dev/shm/piece; named shows; [ -e /dev/shm/piece ] || echo gone",
    out: lines("from the shell", "gone"),
  },
]
export default cases
