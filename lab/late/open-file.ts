/**
 * A link in `/proc/PID/fd` led to a pipe or terminal, which is no file of the store. Whoever asked finds it in `Proc.opened`.
 * Never an errno.
 */
export const OPEN_FILE = -0x20002
