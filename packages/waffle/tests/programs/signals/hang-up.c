/* The page or person behind a terminal goes while the leader of its session and the job in the foreground are stopped. */
#include "common.h"
#include <fcntl.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <termios.h>

/* Both hold the line open, so its end shows that both are gone. */
static void leader(const char *terminal, int line) {
  setsid();
  int fd = open(terminal, O_RDWR);
  ioctl(fd, TIOCSCTTY, 0);
  signal(SIGTTOU, SIG_IGN);
  pid_t job = checked(fork());
  if (job == 0) {
    setpgid(0, 0);
    for (;;) pause();
  }
  setpgid(job, job);
  tcsetpgrp(fd, job);
  send_to(job, SIGSTOP);
  puts(stop_of(job));
  tell(line, 'r');
  raise(SIGSTOP);
  _exit(0);
}

int main(void) {
  begin();
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  grantpt(master);
  unlockpt(master);
  int line[2];
  pipe(line);
  pid_t child = checked(fork());
  if (child == 0) {
    char name[64];
    snprintf(name, sizeof name, "%s", ptsname(master));
    close(master);
    close(line[0]);
    leader(name, line[1]);
  }
  close(line[1]);
  hear(line[0]);
  printf("the leader: %s\n", stop_of(child));
  close(master);
  printf("the leader: %s\n", news_of(child));
  int is_over = comes(line[0], PATIENCE_MS) && hear(line[0]) == 0;
  printf("the job is gone: %d\n", is_over);
  return 0;
}
