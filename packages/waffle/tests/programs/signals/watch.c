/*
 * Runs a command as a shell with job control does: in a group of its own, below the leader of a new session. It says
 * when the command stops, looks whether it stays stopped, lets it go on, and says how it ended.
 *
 * With `-l` nobody looks after the command's group any more while it is stopped: its parent is in the same group, and the
 * parent of that one leaves. What the command writes to descriptor 3 shows what it still did, and its parent sees its end.
 *
 * With `-s` the command stays in the group of its parent, so that it can begin a session of its own.
 *
 * With `-c` it says when the command goes on, and only then lets it end, by a byte at descriptor 3.
 */
#include "common.h"
#include <signal.h>

enum { LINE = 3, STAYS_MS = 30 };

static pid_t start(char **command, int has_group) {
  pid_t child = checked(fork());
  if (child != 0) {
    if (has_group) setpgid(child, child);
    return child;
  }
  if (has_group) setpgid(0, 0);
  execvp(command[0], command);
  _exit(127);
}

static void lead(char **command, int has_group) {
  setsid();
  pid_t child = start(command, has_group);
  const char *news;
  while (is_stop(news = news_of(child))) {
    puts(news);
    stays_stopped(child, STAYS_MS);
    send_to(child, SIGCONT);
  }
  puts(news);
}

/* Runs the command with `end` of a pipe as descriptor 3, and without the `other` one. */
static void become(char **command, int end, int other) {
  close(other);
  if (end != LINE) {
    dup2(end, LINE);
    close(end);
  }
  execvp(command[0], command);
  _exit(127);
}
/* The parent of the command, in the same group. It lets its own parent leave, and nobody looks after the group then. */
static void stay(char **command, int parent_line) {
  int line[2];
  setpgid(0, 0);
  signal(SIGHUP, SIG_IGN);
  pipe(line);
  pid_t child = checked(fork());
  if (child == 0) {
    close(parent_line);
    become(command, line[1], line[0]);
  }
  close(line[1]);
  puts(stop_of(child));
  stays_stopped(child, STAYS_MS);
  tell(parent_line, 'l');
  char what;
  while (comes(line[0], PATIENCE_MS) && (what = hear(line[0])) != 0) printf("it says %c\n", what);
  if (!comes(line[0], 0)) {
    puts("it is still there");
    send_to(child, SIGKILL);
  }
  puts(news_of(child));
}
/* The stop is told first, then that it goes on, and then the end. */
static void see_it_go_on(char **command) {
  int line[2];
  setsid();
  pipe(line);
  pid_t child = checked(fork());
  if (child == 0) {
    setpgid(0, 0);
    become(command, line[0], line[1]);
  }
  setpgid(child, child);
  close(line[0]);
  puts(stop_of(child));
  stays_stopped(child, STAYS_MS);
  send_to(child, SIGCONT);
  puts(continued(child));
  tell(line[1], 'g');
  puts(news_of(child));
}
static void leave(char **command) {
  setsid();
  int hold[2];
  pipe(hold);
  pid_t parent = checked(fork());
  if (parent == 0) {
    int line[2];
    close(hold[0]);
    pipe(line);
    pid_t child = checked(fork());
    if (child == 0) {
      close(line[0]);
      stay(command, line[1]);
      _exit(0);
    }
    close(line[1]);
    hear(line[0]);
    _exit(0);
  }
  close(hold[1]);
  waitpid(parent, NULL, 0);
  hear(hold[0]);
}

int main(int count, char **args) {
  begin();
  if (count < 2) return 1;
  int has_option = args[1][0] == '-';
  char option = has_option ? args[1][1] : 0;
  char **command = args + 1 + has_option;
  pid_t leader = checked(fork());
  if (leader == 0) {
    if (option == 'l') leave(command);
    else if (option == 'c') see_it_go_on(command);
    else lead(command, option != 's');
    return 0;
  }
  waitpid(leader, NULL, 0);
  return 0;
}
