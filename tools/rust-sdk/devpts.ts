import { closeSync, constants, openSync, readFileSync, statSync, type Stats } from "node:fs"

const WAFFLE_TERMINAL = /(?<=^slave: chr=1 )mode=620 group=5(?= owner=)/m
const MODE_MASK = 0o7777

/** A devpts mount's gid can be unmapped in the user namespace that runs the fixture. */
function slaveMetadata(): Pick<Stats, "mode" | "gid"> {
  const master = openSync("/dev/ptmx", constants.O_RDWR | constants.O_NOCTTY)
  try {
    const info = readFileSync(`/proc/self/fdinfo/${master}`, "utf8")
    const index = /^tty-index:\s+(\d+)$/m.exec(info)?.[1]
    if (!index) throw new Error("missing tty-index for /dev/ptmx")
    return statSync(`/dev/pts/${index}`)
  } finally {
    closeSync(master)
  }
}

/** Only the native slave's mode and group vary. Waffle must print the fixture verbatim. */
export function expectedOnThisHost(expected: string, probe = slaveMetadata): string {
  return expected.replace(WAFFLE_TERMINAL, () => {
    const { mode, gid } = probe()
    return `mode=${(mode & MODE_MASK).toString(8)} group=${gid}`
  })
}
