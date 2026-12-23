/* Signal 0 asks whether a process is there. It does nothing to it. */
#include "nobody.h"
#include <signal.h>

static volatile sig_atomic_t runs;
static void count(int signal) { runs++; }

static void ask(const char *whom, pid_t pid) {
  int result = kill(pid, 0);
  printf("%s: %s\n", whom, result == 0 ? "there" : error_name(errno));
}
static void ask_wrong(const char *what, pid_t pid, int signal) {
  int result = send_to(pid, signal);
  printf("%s: %s\n", what, result == 0 ? "sent" : error_name(errno));
}
static int exit_of(pid_t pid) {
  int status;
  waitpid(pid, &status, 0);
  return WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status);
}

/* It has a handler, a signal that waits, and a child of its own. */
static void child(int up, int down) {
  signal(SIGINT, count);
  sigset_t set = set_of(SIGINT);
  sigprocmask(SIG_BLOCK, &set, NULL);
  kill(getpid(), SIGINT);
  pid_t grandchild = checked(fork());
  if (grandchild == 0) {
    hear(down);
    _exit(0);
  }
  write(up, &grandchild, sizeof grandchild);
  hear(down);
  printf("the child: pending %d, handled %d\n", is_pending(SIGINT), (int)runs);
  sigprocmask(SIG_UNBLOCK, &set, NULL);
  printf("then handled %d\n", (int)runs);
  waitpid(grandchild, NULL, 0);
  _exit(3);
}

int main(int count, char **args) {
  begin();
  if (count > 1) {
    ask_wrong("a wrong signal for nobody", nobody(), 65);
    return 0;
  }
  int up[2], down[2];
  pipe(up);
  pipe(down);
  pid_t first = checked(fork());
  if (first == 0) {
    close(down[1]);
    child(up[1], down[0]);
  }
  close(up[1]);
  close(down[0]);
  pid_t grandchild;
  if (read(up[0], &grandchild, sizeof grandchild) != sizeof grandchild) {
    puts("the child has no child of its own");
    return 1;
  }

  ask("itself", getpid());
  ask("its own group", 0);
  ask("a child", first);
  ask("a grandchild", grandchild);
  pid_t absent = nobody();
  ask("a number that nobody has", absent);
  ask("a group that nobody has", -absent);
  ask_wrong("a wrong signal", first, 65);
  ask_wrong("a negative signal", first, -1);
  printf("raising a wrong signal: %s\n", raise(65) == 0 ? "sent" : error_name(errno));
  printf("raising a negative one: %s\n", raise(-1) == 0 ? "sent" : error_name(errno));
  printf("ignoring SIGKILL: %s\n", signal(SIGKILL, SIG_IGN) == SIG_ERR ? error_name(errno) : "ignored");

  close(down[1]);
  siginfo_t info;
  waitid(P_PID, first, &info, WEXITED | WNOWAIT);
  ask("a child that ended", first);
  ask_wrong("SIGKILL after the end", first, SIGKILL);
  printf("it exited with %d\n", exit_of(first));
  ask("the same after the wait", first);
  return 0;
}
