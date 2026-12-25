/*
 * The own alarm of a command ends it while it makes no call, perhaps in code that never looks for signals. This program
 * hears of that in one of two ways: it waits for its child, or at a pipe to which only the child can write.
 */
#include "other-half.h"
#include <sys/time.h>

/* So long that the command most often runs by then. */
#define RINGS_AFTER_MS 700

static int ring_in(char **command) {
  struct itimerval timer = {.it_value = {0, RINGS_AFTER_MS * 1000}};
  setitimer(ITIMER_REAL, &timer, NULL);
  execvp(command[0], command);
  return 1;
}
int main(int count_, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count_ < 3) return 2;
  if (!strcmp(arguments[1], "command")) return ring_in(arguments + 2);

  int reads = !strcmp(arguments[1], "read"), ends[2];
  char bytes[16];
  pid_t child;
  posix_spawn_file_actions_t actions;
  pipe(ends);
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, ends[1], 1);
  posix_spawn_file_actions_addclose(&actions, ends[0]);
  posix_spawn_file_actions_addclose(&actions, ends[1]);
  arguments[1] = "command";
  if (posix_spawnp(&child, self, &actions, NULL, arguments, environ)) return 1;
  close(ends[1]);
  while (reads && read(ends[0], bytes, sizeof bytes) > 0) {}
  if (reads) printf("its pipe has ended\n");
  ended(child);
  return 0;
}
