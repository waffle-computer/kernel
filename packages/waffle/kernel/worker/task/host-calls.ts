/** Whether the Worker itself calls an export of a program now, outside the program's own stack. A loop check cannot wait there. */
export const host = { calling: false }
