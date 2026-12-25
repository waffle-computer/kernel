/*
 * One thread empties a long file as it opens it. Another one gives the file another name meanwhile, or its name to another
 * file. The file that was opened is empty then, and each other one is whole.
 */
#include "helper.h"
#include <pthread.h>

enum { PIECE = 1 << 20, LONG = 12 * PIECE, SHORT = 5000, OFTEN = 20, WAITS = 10, KINDS = 3, S_NS = 1000000000 };
static char piece[PIECE];
static atomic_int asked, moved, is_over;
static atomic_llong wait_ns, move_ns;
static int cut_in_part, wrongly_emptied, not_empty;

static long long clock_ns(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return (long long)time.tv_sec * S_NS + time.tv_nsec;
}
/* In every third round the name stays free, and in every third one the file has no name any more. */
static void move_files(int round) {
  if (round % KINDS != 0) need(rename("log", "log.1"), "rename");
  if (round % KINDS != 1) need(rename("next", "log"), "rename");
}
static void moves(void) {
  for (int round = 1; !is_over; round++) {
    while (asked != round && !is_over) continue;
    if (is_over) return;
    long long end = clock_ns() + wait_ns;
    while (clock_ns() < end) continue;
    move_ns = clock_ns();
    move_files(round);
    moved = round;
  }
}
static int made(const char *path, int size) {
  int fd = need(open(path, O_RDWR | O_CREAT | O_EXCL, 0644), path);
  for (int left = size; left > 0; left -= PIECE) need(write(fd, piece, left < PIECE ? left : PIECE), "write");
  return fd;
}
static struct stat about(int fd) {
  struct stat found;
  need(fstat(fd, &found), "fstat");
  return found;
}
static void look_at(int file, int opened, int size) {
  struct stat found = about(file);
  int is_it = opened >= 0 && about(opened).st_ino == found.st_ino;
  cut_in_part += found.st_size != 0 && found.st_size != size;
  wrongly_emptied += !is_it && found.st_size == 0;
}
/* Whether the other thread began to move the files while this one opened the long one. `took`: how long that was. */
static int meet(int round, long long *took) {
  int log = made("log", LONG), next = made("next", SHORT);
  wait_ns = *took * (round % WAITS) / WAITS;
  asked = round;
  long long begin = clock_ns();
  int fd = open("log", O_WRONLY | O_TRUNC | (round % 2 ? O_CREAT : 0), 0644);
  long long end = clock_ns();
  while (moved != round) continue;
  look_at(log, fd, LONG);
  look_at(next, fd, SHORT);
  if (fd >= 0) not_empty += about(fd).st_size != 0;
  if (fd >= 0) close(fd);
  close(log);
  close(next);
  unlink("log");
  unlink("log.1");
  unlink("next");
  *took = end - begin;
  return move_ns > begin && move_ns < end;
}
int main(void) {
  begin();
  start_helper();
  long long end = clock_ms() + MEETING_MS, took = 0;
  ask_beside(moves, end);
  int met = 0;
  for (int round = 1; round == 1 || (met < OFTEN && clock_ms() < end); round++) met += meet(round, &took);
  is_over = 1;
  await_done();
  end_helper();
  say_if_untested("a move while a file is opened", met, OFTEN);
  printf("files cut in part: %d\n", cut_in_part);
  printf("files emptied that were not opened: %d\n", wrongly_emptied);
  printf("opened files that are not empty: %d\n", not_empty);
  return 0;
}
