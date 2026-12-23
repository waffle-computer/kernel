/* Guests that misbehave, and one that starts programs without a fork. */
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static volatile unsigned long long sink;

static int spin(void) {
  for (;;)
    sink++;
}
/* One cheap system call per turn. */
static int calls(void) {
  for (;;)
    sink += getppid();
}
/* A system call that does some work per turn. */
static int stats(void) {
  struct stat st;
  for (;;)
    sink += stat("/usr/bin/clear", &st);
}
/* A large read from a file per turn. */
static int reads(void) {
  static char buffer[1 << 20];
  int fd = open("/usr/bin/git", O_RDONLY);
  for (;;) {
    lseek(fd, 0, SEEK_SET);
    sink += read(fd, buffer, sizeof buffer);
  }
}
static int fault(void) { __builtin_trap(); }
static int wild(void) { return *(volatile int *)0xfffffff0u; }
__attribute__((noinline)) static unsigned deep(unsigned n) {
  if (n == 0)
    return 0;
  return deep(n - 1) * 3 + (unsigned)sink;
}
__attribute__((noinline)) static unsigned framed(unsigned n) {
  volatile char frame[1024];
  frame[n % sizeof frame] = (char)n;
  if (n == 0)
    return 0;
  return framed(n - 1) + frame[n % sizeof frame];
}
static char *volatile pieces[4096];
static int grow(int mib) {
  for (int i = 0; i < mib; i++) {
    char *piece = malloc(1 << 20);
    if (!piece) {
      printf("refused at %d MiB\n", i);
      return 3;
    }
    memset(piece, i | 1, 1 << 20);
    pieces[i] = piece;
  }
  unsigned long long sum = 0;
  for (int i = 0; i < mib; i++)
    for (int at = 0; at < 1 << 20; at += 4096)
      sum += (unsigned char)pieces[i][at] == (unsigned char)(i | 1);
  printf("%d MiB, %llu pages right\n", mib, sum);
  return 0;
}
static int spawn_loop(int count, char *program) {
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0);
  char *args[] = {program, NULL};
  for (int i = 0; i < count; i++) {
    pid_t pid;
    int status;
    if (posix_spawn(&pid, program, &actions, NULL, args, environ))
      return 4;
    if (waitpid(pid, &status, 0) != pid || status != 0)
      return 5;
  }
  printf("%d\n", count);
  return 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  int count = argc > 2 ? atoi(argv[2]) : 0;
  if (!strcmp(what, "spin")) return spin();
  if (!strcmp(what, "calls")) return calls();
  if (!strcmp(what, "stats")) return stats();
  if (!strcmp(what, "reads")) return reads();
  if (!strcmp(what, "fault")) return fault();
  if (!strcmp(what, "wild")) return wild();
  if (!strcmp(what, "deep")) return printf("%u\n", deep(count)) < 0;
  if (!strcmp(what, "framed")) return printf("%u\n", framed(count)) < 0;
  if (!strcmp(what, "grow")) return grow(count);
  if (!strcmp(what, "spawn")) return spawn_loop(count, argv[3]);
  return 2;
}
