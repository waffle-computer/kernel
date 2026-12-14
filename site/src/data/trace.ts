export type Cell = readonly [number, number]
export interface Block {
  cell: Cell
  label: string
  shell?: boolean
  pipe?: boolean
  frame?: number
}

export const ROWS = 8
export const PROMPT = "~/repo $ "

interface Frame {
  command: string
  output: string
  blocks: readonly Block[]
  files: number
}

export const frames: readonly Frame[] = [
  {
    command: "git ls-files | grep py | wc -l",
    output: "1",
    blocks: [
      { cell: [0, 2], label: "git", pipe: true },
      { cell: [1, 2], label: "grep", pipe: true },
      { cell: [2, 2], label: "wc" },
    ],
    files: 1,
  },
  {
    command: "cat fork.py",
    output: "import os\nif not os.fork(): print('child')",
    blocks: [{ cell: [3, 1], label: "cat" }],
    files: 1,
  },
  {
    command: "python fork.py > result",
    output: "",
    blocks: [
      { cell: [1, 3], label: "python" },
      { cell: [3, 2], label: "child" },
    ],
    files: 2,
  },
  {
    command: "grep child result",
    output: "child",
    blocks: [{ cell: [1, 1], label: "grep" }],
    files: 2,
  },
  {
    command: "rm result",
    output: "",
    blocks: [{ cell: [3, 0], label: "rm" }],
    files: 1,
  },
  {
    command: "git --version",
    output: "git version 2.56.0",
    blocks: [{ cell: [2, 0], label: "git" }],
    files: 1,
  },
]
export const opening = frames[0]!
export const shell: Block = { cell: [0, 0], label: "bash 1", shell: true }
