/*
 * while-busy large   makes a file that is larger than the pages in memory. Each of its pages begins with WORDS.
 * while-busy reads   reads here and there in that file.
 * while-busy saves   writes a little and calls fsync, again and again, with short rests so that the file stays small.
 * The last two go on until there is a file ENOUGH. Each prints "done", or the first error.
 */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#define LARGE "/tmp/large"
#define ENOUGH "/tmp/enough"
#define WORDS "a page of the large file"
#define PAGE 4096
#define PIECE 65536
#define PIECES 1024

static char piece[PIECE];

static int fail(void) {
  puts(strerror(errno));
  return 0;
}

static int make_large(void) {
  int fd = open(LARGE, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return fail();
  for (int at = 0; at < PIECE; at += PAGE) strcpy(piece + at, WORDS);
  for (int i = 0; i < PIECES; i++)
    if (write(fd, piece, PIECE) != PIECE) return fail();
  if (fsync(fd) != 0) return fail();
  puts("done");
  return 0;
}

static int save(int fd) {
  usleep(4000);
  return write(fd, piece, PIECE) == PIECE && fsync(fd) == 0;
}
static int read_some(int fd) {
  static unsigned next = 7;
  next = next * 1103515245 + 12345;
  return pread(fd, piece, PIECE, (off_t)((next >> 8) % PIECES) * PIECE) == PIECE;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  if (strcmp(argv[1], "large") == 0) return make_large();
  int saves = strcmp(argv[1], "saves") == 0;
  int fd = saves ? open("/tmp/saved", O_WRONLY | O_CREAT | O_TRUNC, 0644) : open(LARGE, O_RDONLY);
  if (fd < 0) return fail();
  while (access(ENOUGH, F_OK) != 0)
    if (!(saves ? save(fd) : read_some(fd))) return fail();
  puts("done");
  return 0;
}
