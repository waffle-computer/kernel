/* Who counts for a wait for the children of the caller's own group is settled when it begins, also when the caller goes to another
 * group meanwhile. */
#include <pthread.h>
#include <string.h>
#include "common.h"

enum { A_WHILE_MS = 50 };
static pid_t (*way)(int *);
static pid_t found;
static char how[64];

static pid_t by_waitpid(int *status) { return waitpid(0, status, 0); }
static pid_t by_waitid(int *status) {
  siginfo_t info = {0};
  if (waitid(P_PGID, 0, &info, WEXITED) < 0) return -1;
  *status = info.si_status << 8;
  return info.si_pid;
}
static void *waits(void *unused) {
  int status = 0;
  found = way(&status);
  snprintf(how, sizeof how, "%s", found < 0 ? error_name(errno) : outcome(status));
  return unused;
}
/* A child that goes to this group and ends with this status when somebody says so. */
static pid_t child(pid_t group, int status, int *line) {
  int ends[2];
  two_ends(ends);
  pid_t pid = checked(fork());
  if (pid == 0) {
    close(ends[1]);
    hear(ends[0]);
    _exit(status);
  }
  close(ends[0]);
  must(setpgid(pid, group), "setpgid");
  *line = ends[1];
  return pid;
}
static void moves(const char *name, pid_t (*wait)(int *)) {
  pid_t process = checked(fork());
  if (process != 0) {
    end_of(process);
    return;
  }
  pthread_t thread;
  int old_line, new_line;
  pid_t old = child(getpgrp(), 3, &old_line);
  way = wait;
  pthread_create(&thread, NULL, waits, NULL);
  rest(A_WHILE_MS);
  must(setpgid(0, 0), "setpgid");
  pid_t new = child(getpgrp(), 4, &new_line);
  /* This one is no news for the wait. */
  close(new_line);
  until_zombie(new);
  rest(A_WHILE_MS);
  close(old_line);
  pthread_join(thread, NULL);
  printf("%s: the child of the old group %d, %s\n", name, found == old, how);
  printf("then the one of the new group: %s\n", end_of(0));
  _exit(0);
}

int main(void) {
  begin();
  moves("waitpid", by_waitpid);
  moves("waitid", by_waitid);
  return 0;
}
