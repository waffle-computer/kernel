import { heroNotes, sheet, waffle, type Block } from "../scripts/home/iso"

interface Frame {
  command: string
  output: string
  blocks: readonly Block[]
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
  },
  {
    command: "git --version",
    output: "git version 2.56.0",
    blocks: [{ cell: [2, 0], label: "git" }],
  },
  {
    command: "cat fork.py",
    output: "import os; os.fork()",
    blocks: [{ cell: [3, 1], label: "cat" }],
  },
  {
    command: "python fork.py",
    output: "",
    blocks: [
      { cell: [1, 3], label: "python" },
      { cell: [3, 2], label: "child" },
    ],
  },
]
export function processBoard(): string {
  const shell: Block = { cell: [0, 0], label: "bash", shell: true }
  const blocks = frames.flatMap(({ blocks }, frame) => blocks.map((block) => ({ ...block, frame })))
  const hero = sheet({
    key: "h",
    cols: 4,
    rows: 4,
    unit: 80,
    top: 86,
    side: 40,
    bottom: 66,
    tagScale: 1.2,
  })
  return waffle(hero, [shell].concat(blocks), heroNotes)
}
