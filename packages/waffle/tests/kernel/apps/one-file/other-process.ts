/** Another process, which does something to the files of a start. The disk may have to bring something for a call of it. */
import { type Open, RIGHT_WRITE } from "../../../../kernel/abi/wire.ts"
import { Ended, type Given, Program } from "../../compare/program.ts"
import { FOLLOW } from "../../../../kernel/abi/file-calls.ts"
import { AT_CWD, type World } from "../../world.ts"

/** The disk has to bring something first. Then it is done again from the beginning. */
export const { WAITS } = Ended
/** 0 or more, or a negative errno. */
export type Done = number | typeof WAITS

const DIRECTORY = 0o755
/** So much of a file goes in one call. */
const PIECE_BYTES = 65536

/** Does it again until it doesn't have to wait. */
export async function patient(work: () => Done): Promise<number> {
  for (;;) {
    const done = work()
    if (done !== WAITS) return done
    await Bun.sleep(0)
  }
}
/** The same for what has to go well. */
export async function whole(work: () => Done): Promise<void> {
  const errno = await patient(work)
  if (errno < 0) throw new Error(`a file of the scene can't be made: ${errno}`)
}
export class OtherProcess {
  private readonly program: Program
  /** It is root's process there. */
  constructor(scene: World) {
    this.program = new Program(scene, false)
  }
  private call(name: string, ...given: readonly Given[]): Done {
    const answer = this.program.as(0).call(name, ...given)
    if (answer === Ended.LEFT) throw new Error(`${name} has ended its process`)
    return answer === WAITS ? answer : 0 - answer
  }
  mkdir(path: string): Done {
    return this.call("path_create_directory_mode", AT_CWD, path, DIRECTORY)
  }
  symlink(target: string, path: string): Done {
    return this.call("path_symlink", target, AT_CWD, path)
  }
  unlink(path: string): Done {
    return this.call("path_unlink_file", AT_CWD, path)
  }
  rename(from: string, to: string): Done {
    return this.call("path_rename", AT_CWD, from, AT_CWD, to)
  }
  chmod(path: string, mode: number): Done {
    return this.call("path_filestat_set_mode", AT_CWD, path, FOLLOW, mode)
  }
  /** Opens the file, writes over it from its beginning, and closes it. */
  write(path: string, how: Open | 0, bytes: Uint8Array, mode = 0): Done {
    const given = [AT_CWD, FOLLOW, path, how, RIGHT_WRITE, 0, 0, mode] as const
    const opened = this.call("path_open_mode", ...given)
    if (opened !== 0) return opened
    const fd = this.program.word()
    const done = this.writeAll(fd, bytes)
    this.call("fd_close", fd)
    return done
  }
  private writeAll(fd: number, bytes: Uint8Array): Done {
    const { program } = this
    for (let at = 0; at < bytes.length; at += program.word()) {
      const piece = program.pieceOf(bytes.subarray(at, at + PIECE_BYTES))
      const written = this.call("fd_write", fd, piece)
      if (written !== 0) return written
    }
    return 0
  }
}
