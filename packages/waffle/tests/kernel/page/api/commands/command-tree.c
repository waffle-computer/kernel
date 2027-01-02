/* A program whose children outlive it and leave its process group. */
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define LEADER_EXIT 3
#define ROW 5

static void nap(long ms) {
  struct timespec left = {ms / 1000, ms % 1000 * 1000000};
  while (nanosleep(&left, &left));
}
/* A session of its own, and none of the output that its parent had. */
static void leave(void) {
  setsid();
  for (int fd = 0; fd < 3; fd++) close(fd);
}
static int note(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  return fd < 0 || write(fd, "done", 4) != 4;
}
/* Says so once the first program is over. */
static void say_orphaned(pid_t parent) {
  while (getppid() == parent) nap(1);
  puts("on");
  fflush(stdout);
}
/* The child writes `path` after `ms`, when its parent is long over. */
static int daemon_after(long ms, const char *path) {
  pid_t child = fork();
  if (child < 0) return 1;
  if (child > 0) return LEADER_EXIT;
  leave();
  nap(ms);
  return note(path);
}
/* The child ends only by SIGKILL, and computes without a pause. */
static int stubborn(void) {
  pid_t parent = getpid();
  if (fork() > 0) return LEADER_EXIT;
  signal(SIGTERM, SIG_IGN);
  signal(SIGHUP, SIG_IGN);
  say_orphaned(parent);
  leave();
  for (volatile unsigned turn = 0;; turn++);
}
/* Whoever is there starts the next one and ends, so that a signal always comes in the middle of a birth. */
static int runner(void) {
  pid_t parent = getpid();
  if (fork() > 0) return LEADER_EXIT;
  say_orphaned(parent);
  leave();
  for (;;) {
    pid_t child = fork();
    if (child > 0) return 0;
    if (child == 0) setsid();
    else nap(1);
  }
}
/* `ROW` children that wait. */
static int row(void) {
  pid_t parent = getpid();
  for (int i = 0; i < ROW; i++) {
    if (fork() > 0) continue;
    setsid();
    say_orphaned(parent);
    leave();
    for (;;) pause();
  }
  return LEADER_EXIT;
}
int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  if (!strcmp(what, "daemon") && argc > 3) return daemon_after(atol(argv[2]), argv[3]);
  if (!strcmp(what, "stubborn")) return stubborn();
  if (!strcmp(what, "runner")) return runner();
  if (!strcmp(what, "row")) return row();
  return 2;
}
