// How the `folder` program starts. It is always in the folder `here`, whatever `PWD` says.

export interface Launch {
  readonly name: string
  /** What `PWD` names, below the folder of the test, or as it is. Without it `PWD` isn't set. */
  readonly pwd?: (top: string) => string
  /** The arguments after the folder of the test. */
  readonly args: readonly string[]
}

const MOVES = "moves"

export const LAUNCHES: readonly Launch[] = [
  { name: "without PWD", args: [MOVES] },
  { name: "PWD is right", pwd: (top) => `${top}/here`, args: [] },
  { name: "PWD names a link to the folder", pwd: (top) => `${top}/way`, args: [] },
  { name: "PWD is an old folder", pwd: (top) => `${top}/before`, args: [MOVES] },
  { name: "PWD names nothing", pwd: (top) => `${top}/nowhere`, args: [] },
  { name: "PWD is relative", pwd: () => "before", args: [] },
]

/** The text of a recording: what each launch printed. */
export const recording = (printed: readonly string[]): string =>
  LAUNCHES.map(({ name }, index) => `== ${name}\n${printed[index]}`).join("")
