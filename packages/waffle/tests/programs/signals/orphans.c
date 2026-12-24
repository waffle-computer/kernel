/* A stopped process whose group nobody looks after any more gets SIGHUP and SIGCONT, and only SIGSTOP stops it again. */
#include "common.h"
#include <signal.h>

enum { QUIET_MS = 200 };
static int says;
static void on_hup(int signal) { tell(says, 'h'); }
static void on_cont(int signal) { tell(says, 'c'); }

/* Answers each byte with the next letter of the alphabet. */
static void orphan(int up, int down) {
  setpgid(0, 0);
  says = up;
  handle(SIGHUP, on_hup, 1, SA_RESTART);
  handle(SIGCONT, on_cont, 1, SA_RESTART);
  pid_t pid = getpid();
  write(up, &pid, sizeof pid);
  raise(SIGTSTP);
  char what;
  while ((what = hear(down)) != 0) {
    if (what == 'S') {
      raise(SIGTSTP);
      raise(SIGTTIN);
      raise(SIGTTOU);
    }
    tell(up, what + 1);
  }
  _exit(0);
}
/* It isn't our child, so its number may only be used while it answers. */
static void until(int fd, char last) {
  for (;;) {
    char what = comes(fd, PATIENCE_MS) ? hear(fd) : 0;
    if (what == 0) {
      puts(" nothing more");
      _exit(97);
    }
    printf("%c", what);
    if (what == last) break;
  }
  puts("");
}

/* A sibling in the group that has ended and that nobody has waited for. It must not keep the signals from the others. */
static void leave_a_dead_one(pid_t group) {
  setpgid(group, group);
  pid_t dead = checked(fork());
  if (dead == 0) _exit(0);
  setpgid(dead, group);
  siginfo_t info;
  waitid(P_PID, dead, &info, WEXITED | WNOWAIT);
}

int main(void) {
  begin();
  int up[2], down[2];
  pipe(up);
  pipe(down);
  pid_t leader = checked(fork());
  if (leader != 0) {
    close(up[1]);
    close(down[0]);
    close(down[1]);
    puts(news_of(leader));
    return 0;
  }
  setsid();
  pid_t parent = checked(fork());
  if (parent == 0) {
    close(down[1]);
    pid_t child = checked(fork());
    if (child == 0) orphan(up[1], down[0]);
    leave_a_dead_one(child);
    printf("the job is %s\n", news_of(child));
    _exit(0);
  }
  close(up[1]);
  close(down[0]);
  pid_t pid;
  if (read(up[0], &pid, sizeof pid) != sizeof pid) give_up("the job says nothing");
  printf("its parent %s\n", news_of(parent));
  printf("the job hears ");
  until(up[0], 'c');
  /* Both signals came once: the next thing it says is an answer. */
  tell(down[1], 'a');
  printf("it answers ");
  until(up[0], 'b');
  tell(down[1], 'S');
  printf("after three stops of its own it answers ");
  until(up[0], 'T');

  send_to(pid, SIGSTOP);
  tell(down[1], 'm');
  printf("answers after SIGSTOP: %d\n", comes(up[0], QUIET_MS));
  send_to(pid, SIGCONT);
  printf("after SIGCONT ");
  until(up[0], 'n');
  close(down[1]);
  hear(up[0]);
  return 0;
}
