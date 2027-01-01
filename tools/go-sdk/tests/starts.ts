// How the `start` program starts: with closed descriptors, and in different time zones.

export interface Start {
  readonly name: string
  readonly args: (folder: string) => readonly string[]
  readonly env: (folder: string) => Readonly<Record<string, string>>
  /** The file below the folder that the program writes. */
  readonly writes?: string
}

export interface Ended {
  readonly code: number | undefined
  readonly stdout: string
  readonly stderr: string
}

const INPUT = "three\n"
const ZONE_FOLDER = "zones"
/** A zone that only the folder of `ZONEINFO` has. It is a copy of `ZONE_SOURCE`. */
export const OWN_ZONE = `${ZONE_FOLDER}/Here/Only`
export const ZONE_SOURCE = "/usr/share/zoneinfo/Asia/Tokyo"
export const NEW_YORK = "America/New_York"

const withoutDescriptors = (digits: string): Start => {
  const file = `without-${digits}`
  return {
    name: `descriptors ${digits} closed`,
    args: (folder) => ["without", digits, "write", `${folder}/${file}`],
    env: () => ({}),
    writes: file,
  }
}

const inZone = (TZ: string): Start => ({
  name: `TZ=${TZ}`,
  args: () => ["time"],
  env: () => ({ TZ }),
})

export const STARTS: readonly Start[] = [
  {
    name: "all descriptors open",
    args: (folder) => ["write", `${folder}/open`],
    env: () => ({}),
    writes: "open",
  },
  withoutDescriptors("0"),
  withoutDescriptors("1"),
  withoutDescriptors("2"),
  withoutDescriptors("012"),
  inZone("Asia/Tokyo"),
  inZone(NEW_YORK),
  inZone(`:${NEW_YORK}`),
  inZone("/usr/share/zoneinfo/Europe/Paris"),
  inZone("UTC"),
  inZone(""),
  inZone("No/Where"),
  {
    name: `TZ=${NEW_YORK} with ZONEINFO`,
    args: () => ["time"],
    env: (folder) => ({ TZ: NEW_YORK, ZONEINFO: `${folder}/${ZONE_FOLDER}` }),
  },
]

/** The text of a recording: how each start ended, what it printed and what it wrote. */
export async function recordStarts(
  folder: string,
  run: (start: Start, input: string) => Promise<Ended>,
  read: (path: string) => Promise<string>,
): Promise<string> {
  let text = ""
  for (const start of STARTS) {
    const { code, stdout, stderr } = await run(start, INPUT)
    text += `== ${start.name}: ${code}\n${stdout}`
    if (stderr) text += `-- errors\n${stderr}`
    if (start.writes) text += `-- file\n${await read(`${folder}/${start.writes}`)}`
  }
  return text
}
