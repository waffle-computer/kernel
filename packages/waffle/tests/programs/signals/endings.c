/* How a program ends when signals and stops came before, and what its parent sees. */
#include "common.h"
#include <signal.h>

static int says;
static void nothing(int signal) {}
static void lasts(int signal) {
  tell(says, 'h');
  for (;;) pause();
}
static void back_to_default(int number) {
  signal(number, SIG_DFL);
  raise(number);
}
struct job {
  pid_t pid;
  int says, hold;
};
static struct job start(void (*handler)(int), int number, int code) {
  int up[2], down[2];
  pipe(up);
  pipe(down);
  pid_t pid = checked(fork());
  if (pid == 0) {
    close(down[1]);
    says = up[1];
    signal(number, handler);
    tell(says, 'r');
    hear(down[0]);
    if (code < 0) abort();
    _exit(code);
  }
  close(up[1]);
  close(down[0]);
  hear(up[0]);
  return (struct job){pid, up[0], down[1]};
}
static const char *finish(struct job job) {
  close(job.hold);
  close(job.says);
  return news_of(job.pid);
}
static void stop_and_go(pid_t pid) {
  send_to(pid, SIGSTOP);
  printf("%s, ", stop_of(pid));
  send_to(pid, SIGCONT);
  printf("%s, ", continued(pid));
}

int main(void) {
  begin();
  const int codes[] = {0, 1, 126, 127, 255};
  for (int at = 0; at < 5; at++) {
    struct job job = start(nothing, SIGUSR1, codes[at]);
    stop_and_go(job.pid);
    puts(finish(job));
  }
  const int signals[] = {SIGHUP, SIGKILL, SIGTERM};
  for (int at = 0; at < 3; at++) {
    struct job job = start(nothing, SIGUSR1, 0);
    stop_and_go(job.pid);
    send_to(job.pid, signals[at]);
    puts(finish(job));
  }
  struct job job = start(nothing, SIGINT, 0);
  send_to(job.pid, SIGINT);
  printf("a handled SIGINT, then the end: %s\n", finish(job));
  job = start(nothing, SIGINT, -1);
  send_to(job.pid, SIGINT);
  printf("a handled SIGINT, then abort: %s\n", finish(job));
  job = start(lasts, SIGINT, 0);
  send_to(job.pid, SIGINT);
  hear(job.says);
  send_to(job.pid, SIGTERM);
  printf("SIGTERM in a handler that lasts: %s\n", finish(job));
  job = start(lasts, SIGINT, 0);
  send_to(job.pid, SIGINT);
  hear(job.says);
  send_to(job.pid, SIGKILL);
  printf("SIGKILL in a handler that lasts: %s\n", finish(job));
  job = start(back_to_default, SIGTERM, 0);
  send_to(job.pid, SIGTERM);
  printf("a handler that takes the default and raises it again: %s\n", finish(job));
  return 0;
}
