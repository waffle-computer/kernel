/* A signal for a group reaches each member that is alive, whatever happened to the others. */
#include "common.h"
#include <signal.h>

struct member {
  pid_t pid;
  int says;
};
static int line;
static void on_stop(int signal) { tell(line, 't'); }

static struct member join(pid_t group, int catches) {
  int up[2];
  pipe(up);
  pid_t pid = checked(fork());
  if (pid == 0) {
    setpgid(0, group);
    line = up[1];
    if (catches) handle(SIGTSTP, on_stop, 0, 0);
    tell(line, 'r');
    for (;;) pause();
  }
  close(up[1]);
  hear(up[0]);
  return (struct member){pid, up[0]};
}
static const char *result(int value) { return value == 0 ? "sent" : error_name(errno); }

/* The group's first member stopped, was killed and has been waited for. */
static void without_its_first(void) {
  struct member first = join(0, 0);
  struct member next = join(first.pid, 1);
  send_to(first.pid, SIGSTOP);
  puts(stop_of(first.pid));
  send_to(first.pid, SIGKILL);
  puts(news_of(first.pid));
  printf("SIGTSTP to the group: %s, ", result(send_to_group(first.pid, SIGTSTP)));
  printf("the next one handles it: %c\n", hear(next.says));
  printf("SIGSTOP to the group: %s, ", result(send_to_group(first.pid, SIGSTOP)));
  puts(stop_of(next.pid));
  printf("SIGKILL to the group: %s, ", result(send_to_group(first.pid, SIGKILL)));
  puts(news_of(next.pid));
  printf("a group without members: %s\n", result(send_to_group(first.pid, 0)));
}
/* One member has ended, but nobody has waited for it. */
static void with_a_dead_one(void) {
  struct member first = join(0, 0);
  struct member next = join(first.pid, 0);
  send_to(first.pid, SIGKILL);
  siginfo_t info;
  waitid(P_PID, first.pid, &info, WEXITED | WNOWAIT);
  printf("SIGTERM to a group with a dead one: %s, ", result(send_to_group(first.pid, SIGTERM)));
  puts(news_of(next.pid));
  printf("only the dead one is left: %s\n", result(send_to_group(first.pid, 0)));
  puts(news_of(first.pid));
}

int main(void) {
  begin();
  pid_t leader = checked(fork());
  if (leader != 0) {
    puts(news_of(leader));
    return 0;
  }
  setsid();
  without_its_first();
  with_a_dead_one();
  return 0;
}
