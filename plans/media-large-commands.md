# Large media commands

To do when `audio` and `media` are connected to the kernel again
(`packages/waffle/kernel/page/api/sound.ts` refuses both until then). A 4K video can end a
program's media connection with its first key frame. This was found by reading and is not repaired.

## What happens

A program sends an encoded frame inside a `SUBMIT_CHUNK` command. `LogicalAppend` sends a command
over 64 KiB in parts.

1. On the first part, `LogicalReader.#getAssembly` (`browser/gpu/transport.ts`) reserves the length
   of the whole command. `#copy` does the same for a command that comes in one piece.
2. `ConnectionReaderCredit.reserve` (`browser/media/credit.ts`) takes everything over 4 KiB from
   `bulkAssemblyCapBytes`, which is 512 KiB for all connections of the page together.
3. If that doesn't fit, `ServiceCredit.reserve` throws `GpuResourceError`. `LogicalReader.read` then
   ends the ring with `GPU_TERMINAL.resource`, and the service retires the connection.
4. The program gets `ENOMEM` from this call and every later one. All its codecs are gone.

So two cases fail with supported input:

- One command over 512 KiB, always.
- Commands of several programs that are over 512 KiB together, depending on timing. A program that
  stops in the middle of a large command keeps its share, and then even an 8 KiB command of another
  program ends that program's connection.

## Sizes of real frames

Big Buck Bunny in 3840x2160 at 30 frames per second, H.264 High, 7.5 Mbit/s
(`bbb_sunflower_2160p_30fps_normal.mp4` from `download.blender.org/demo/movies/BBB/`), all 19,036
frames, read with `ffprobe -show_entries packet=size,flags`:

| Frames       |  Count | Median | 90th percentile | Largest | Over 512 KiB |
| ------------ | -----: | -----: | --------------: | ------: | -----------: |
| Key frames   |    137 | 479 KB |         1.31 MB | 2.50 MB |           58 |
| Other frames | 18,899 |        |                 | 1.02 MB |            7 |

This is one animated film with a low bit rate for 4K. Measure a camera recording with a higher bit
rate before choosing a limit.

## Two ways to repair it

The 32 MiB of `MEDIA_LIMITS.serviceBytes` are divided into 1 MiB for the readers, 512 KiB for large
commands, 512 KiB for small ones and 30 MiB for raw frames and encoded outputs.
`tests/media-service.test.ts` fixes this division.

1. **Divide the budget again.** Take the room for large commands from the 30 MiB, either as a larger
   fixed part or by charging large commands to the same pool. One 4K frame in I420 takes 12.4 MB
   there, so two still fit after giving up 4 MiB. This repairs a single large frame. Programs that
   send at the same time can still run out.
2. **Let the reader wait.** Leave the command in the ring until the room is free, so that a program
   waits in `append` and keeps its connection. This repairs sharing. A command larger than the whole
   part never fits, so it still needs an answer that keeps the connection, such as `EFBIG`. The
   reader must reserve before it takes the first part out of the ring, a release must wake it, and
   a program that stops in the middle of a command must not make the others wait for ever.

Neither is enough alone: the first sets the largest frame, and the second keeps programs apart.
Small commands must keep their own room in both, because they are how a program frees memory.

## Done when

- The largest key frame of a 4K file decodes in the browser test.
- Two connections that send large key frames at the same time both get all their frames.
- A command over the limit is refused, and the connection still works after it.
- A connection that stops in the middle of a large command doesn't end or block another one.
