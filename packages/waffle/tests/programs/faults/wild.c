/* Reads far outside its memory, at different moments of its life. Linux ends it with SIGSEGV. */
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* An engine turns an access at an address that it can see into a trap. Only here does the memory's end have to stop it. */
static volatile uintptr_t nowhere = 0xfffffff0u;
static int far_away(void) { return *(volatile int *)nowhere; }
static void on_signal(int signal) { exit(far_away() + signal); }

/* How a child ended: 1 for any fault. */
static int child_faults(void) {
  int status;
  if (wait(&status) < 0) return 0;
  return WIFSIGNALED(status) || WEXITSTATUS(status) == 1;
}
static int in_child(void) {
  if (fork() == 0) exit(far_away());
  return child_faults();
}

int main(int argc, char **argv) {
  const char *when = argc > 1 ? argv[1] : "";
  if (!strcmp(when, "at-once")) return far_away();
  if (!strcmp(when, "after-a-wait")) {
    usleep(20000);
    return far_away();
  }
  if (!strcmp(when, "in-a-handler")) {
    signal(SIGUSR1, on_signal);
    raise(SIGUSR1);
    return 3;
  }
  if (!strcmp(when, "in-a-handler-while-it-waits")) {
    signal(SIGALRM, on_signal);
    alarm(1);
    pause();
    return 3;
  }
  if (!strcmp(when, "in-a-child")) return in_child() ? 4 : 5;
  if (!strcmp(when, "in-the-parent")) {
    if (fork() == 0) _exit(0);
    return far_away();
  }
  if (!strcmp(when, "after-its-child")) {
    if (fork() == 0) _exit(0);
    wait(NULL);
    return far_away();
  }
  if (!strcmp(when, "after-a-child-that-did")) {
    if (!in_child()) return 5;
    return far_away();
  }
  if (!strcmp(when, "in-a-grandchild")) {
    if (fork() == 0) exit(in_child() ? 4 : 5);
    int status;
    wait(&status);
    return WEXITSTATUS(status);
  }
  return 2;
}
