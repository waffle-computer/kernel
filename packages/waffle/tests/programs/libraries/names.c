/* What a library gets by name from its program and from the C library, and what it has itself. `names SCENE` shows one. */
#include "../linking/core.h"
#include "names.h"
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static struct first first;
static struct second second;
void names_first(const struct first *functions) { first = *functions; }
void names_second(const struct second *functions) { second = *functions; }
int program_adds(int number) { return number + 1; }

static const char *yes(int is_so) { return is_so ? "yes" : "no"; }

/* All three lines go through one buffer, or they change places when the output is a pipe. */
static void output(void) {
  puts("the program");
  first.says("a library");
  puts("the program again");
}

static int is_between(struct timespec before, struct timespec at, struct timespec after) {
  long long from = before.tv_sec * 1000000000LL + before.tv_nsec;
  long long to = after.tv_sec * 1000000000LL + after.tv_nsec;
  long long now = at.tv_sec * 1000000000LL + at.tv_nsec;
  return from <= now && now <= to;
}
/* The names of the clocks are addresses in WASI's C library. */
static void clocks(void) {
  struct timespec steady[3], wall[3];
  clock_gettime(CLOCK_MONOTONIC, &steady[0]);
  clock_gettime(CLOCK_REALTIME, &wall[0]);
  int answer = first.reads_clocks(&steady[1], &wall[1]);
  clock_gettime(CLOCK_MONOTONIC, &steady[2]);
  clock_gettime(CLOCK_REALTIME, &wall[2]);
  /* Both clocks may begin at the same moment. Then their times don't show which one the library has read. */
  printf("a library means the same two clocks: %s\n", yes(first.has_clocks(CLOCK_MONOTONIC, CLOCK_REALTIME)));
  printf("it reads both: %d\n", answer);
  printf("its steady one is the program's: %s\n", yes(is_between(steady[0], steady[1], steady[2])));
  printf("so is the other one: %s\n", yes(is_between(wall[0], wall[1], wall[2])));
}

static void error_number(void) {
  errno = 0;
  close(-1);
  printf("a library sees the program's error: %s\n", yes(first.reads_errno() == EBADF));
  first.fails();
  printf("the program sees that of a library: %s\n", yes(errno == ENOENT));
  first.sets_errno(ERANGE);
  printf("also one that no call has set: %s\n", yes(errno == ERANGE));
}

static void aligned(void) {
  printf("at a whole mebibyte: %s\n", yes(first.is_aligned()));
  printf("everything in it is as it was written: %s\n", yes(first.is_whole()));
  printf("the library after it: %s\n", second.text());
}

static void function_names(void) {
  int (*volatile one)(int) = first.name(0);
  int (*volatile other)(int) = first.name(1);
  printf("two names of one function have one address: %s\n", yes(one == other));
  printf("called through both: %d %d\n", one(7), other(7));
}

int main(int count, char **words) {
  const char *scene = count > 1 ? words[1] : "";
  if (strcmp(scene, "output") == 0) output();
  if (strcmp(scene, "clocks") == 0) clocks();
  if (strcmp(scene, "errno") == 0) error_number();
  if (strcmp(scene, "weak") == 0) printf("the program adds: %d\n", first.asks_program(41));
  if (strcmp(scene, "stack") == 0) printf("a library's variable is on it: %s\n", yes(first.is_on_stack()));
  if (strcmp(scene, "aligned") == 0) aligned();
  if (strcmp(scene, "functions") == 0) function_names();
  if (strcmp(scene, "twins") == 0) printf("%s, %s\n", first.twin(), second.twin());
  if (strcmp(scene, "end") == 0) {
    first.says_when_it_ends();
    puts("the program ends");
  }
  return 0;
}
