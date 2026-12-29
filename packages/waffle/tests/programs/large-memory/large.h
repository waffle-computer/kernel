/*
 * For programs with threads that begin with 1 GiB and may have 3.75. What they use is above 2 GiB, where an address is no signed
 * number of 32 bits any more.
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define MIB ((size_t)1 << 20)
#define ABOVE ((uintptr_t)1 << 31)
/* Wherever it begins in the first GiB, it ends above 2 GiB. */
#define BLOCK (2304 * MIB)
/* So much at its end is above. */
#define ROOM (64 * MIB)

static inline void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  fflush(stdout);
  _exit(9);
}
static inline char *take(size_t size) {
  char *from = malloc(size);
  if (!from) give_up("malloc");
  return from;
}
/* `ROOM` bytes. The first one is at the beginning of a page. */
static inline char *room_above(void) {
  char *room = (char *)(((uintptr_t)take(BLOCK) + BLOCK - ROOM) & ~(uintptr_t)65535);
  if ((uintptr_t)room < ABOVE) give_up("it is not above 2 GiB");
  return room;
}
static inline int status_of(pid_t child) {
  int status = 0;
  if (waitpid(child, &status, 0) != child) give_up("waitpid");
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
