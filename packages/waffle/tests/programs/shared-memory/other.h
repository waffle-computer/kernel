/* A second process that answers. Only for programs that have `fork(` in their own text, because the runner looks there. */
#pragma once
#include <sys/wait.h>

#include "pieces.h"

#ifdef _REENTRANT
#include <pthread.h>
/* A program with threads that forks can only be prepared if it can start one. Nobody calls this. */
__attribute__((used)) static int (*const starts_a_thread)(
    pthread_t *, const pthread_attr_t *, void *(*)(void *), void *) = pthread_create;
#endif

/* A second process, which hears from the first through one pipe and answers through another. */
struct other {
  pid_t pid;
  int in;
  int out;
};
static inline void tell(int fd) { MUST(write(fd, "!", 1) == 1); }
static inline void hear(int fd) {
  char byte;
  ssize_t got;
  do got = read(fd, &byte, 1);
  while (got < 0 && errno == EINTR);
  /* The other side ended before it got this far. It has said why. */
  if (got != 1) _exit(FAILED);
}
/* `work` gets the ends of the child, and what it returns is the child's status. */
static inline struct other start(int (*work)(struct other me, void *with), void *with) {
  int down[2], up[2];
  MUST(pipe(down) == 0 && pipe(up) == 0);
  fflush(stdout);
  pid_t pid = fork();
  MUST(pid >= 0);
  if (pid > 0) {
    close(down[0]);
    close(up[1]);
    return (struct other){.pid = pid, .in = up[0], .out = down[1]};
  }
  close(down[1]);
  close(up[0]);
  int status = work((struct other){.pid = getppid(), .in = down[0], .out = up[1]}, with);
  fflush(stdout);
  _exit(status);
}
/* Collects the child, and says how it ended. */
static inline const char *ending(struct other *child) {
  static char text[32];
  int status;
  pid_t got;
  do got = waitpid(child->pid, &status, 0);
  while (got < 0 && errno == EINTR);
  MUST(got == child->pid);
  child->pid = 0;
  close(child->in);
  close(child->out);
  if (WIFSIGNALED(status)) snprintf(text, sizeof text, "signal %d", WTERMSIG(status));
  else snprintf(text, sizeof text, "status %d", WEXITSTATUS(status));
  return text;
}
