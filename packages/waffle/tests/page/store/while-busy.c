/*
 * while-busy large      makes a file that is larger than the pages in memory.
 * while-busy reads MS   reads here and there in that file.
 * while-busy saves MS   writes a little and calls fsync, again and again, with short rests so that the file stays small.
 * The last two print the longest pause between two of these, in milliseconds, or the first error.
 */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define LARGE "/tmp/large"
#define PIECE 65536
#define PIECES 1024

static char piece[PIECE];

static double now(void) {
  struct timespec at;
  clock_gettime(CLOCK_MONOTONIC, &at);
  return at.tv_sec * 1e3 + at.tv_nsec / 1e6;
}

static int fail(void) {
  puts(strerror(errno));
  return 0;
}

static int make_large(void) {
  int fd = open(LARGE, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return fail();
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
  if (argc == 2 && strcmp(argv[1], "large") == 0) return make_large();
  if (argc != 3) return 2;
  int saves = strcmp(argv[1], "saves") == 0;
  int fd = saves ? open("/tmp/saved", O_WRONLY | O_CREAT | O_TRUNC, 0644) : open(LARGE, O_RDONLY);
  if (fd < 0) return fail();
  double end = now() + atoi(argv[2]), last = now(), longest = 0;
  while (last < end) {
    if (!(saves ? save(fd) : read_some(fd))) return fail();
    double at = now();
    if (at - last > longest) longest = at - last;
    last = at;
  }
  printf("%.0f\n", longest);
  return 0;
}
