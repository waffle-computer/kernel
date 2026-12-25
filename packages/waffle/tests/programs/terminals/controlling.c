/* Which terminal controls which session, how it gets and loses it, and who hears of that. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static const char *tty_opens(void) {
  int fd = open("/dev/tty", O_RDWR);
  const char *answer = did(fd);
  if (fd >= 0) close(fd);
  return answer;
}
static void say_signal(int signal) {
  if (signal == SIGHUP) say("SIGHUP");
  if (signal == SIGCONT) say("SIGCONT");
  if (signal == SIGWINCH) say("SIGWINCH");
}
/* A job that says which signals it hears, until it is told to leave. */
static void listens(void) {
  handle(SIGHUP, say_signal, SA_RESTART);
  handle(SIGCONT, say_signal, SA_RESTART);
  handle(SIGWINCH, say_signal, SA_RESTART);
  say("here");
  hear();
}
/* All that it hears, in one order: which of two handlers runs first is no matter here. */
static const char *heard_within(struct job job, int patience) {
  static const char *const names[] = {"SIGHUP", "SIGCONT", "SIGWINCH"};
  int counts[3] = {0};
  const char *line = line_within(job.from, patience);
  if (strncmp(line, "SIG", 3) != 0) return line;
  for (; strncmp(line, "SIG", 3) == 0; line = murmur(job))
    for (int at = 0; at < 3; at++) counts[at] += strcmp(line, names[at]) == 0;
  char *all = text(), *end = all;
  for (int at = 0; at < 3; at++)
    if (counts[at]) end += sprintf(end, "%s%s %d", end == all ? "" : ", ", names[at], counts[at]);
  return all;
}
static const char *heard(struct job job) { return heard_within(job, PATIENCE_MS); }

/* Opening a terminal makes it the one of a new session, unless O_NOCTTY says no. */
static void acquires(void) {
  setsid();
  int fd = another_slave(O_RDWR);
  printf("O_NOCTTY: /dev/tty %s", tty_opens());
  printf(", tcgetsid %s", did(tcgetsid(fd)));
  printf(", tcgetpgrp %s\n", did(tcgetpgrp(fd)));
  int other = open(slave_name, O_RDWR);
  printf("without it: /dev/tty %s", tty_opens());
  printf(", session %d, foreground %d\n", tcgetsid(other) == getpid(), tcgetpgrp(fd) == getpid());
  printf("again: %s\n", did(ioctl(fd, TIOCSCTTY, 0)));
}
static void acquired(void) {
  open_pair();
  struct job job = start(acquires, SAME_GROUP);
  puts(end_of(job));
  setsid();
  printf("the master makes none: ");
  int another = posix_openpt(O_RDWR);
  printf("/dev/tty %s\n", tty_opens());
  close(another);
}

/* What it is opened for decides, too. */
static void opens_one_way(int flags) {
  setsid();
  int fd = open(slave_name, flags);
  printf("/dev/tty %s", tty_opens());
  printf(", TIOCSCTTY %s", did(ioctl(fd, TIOCSCTTY, 0)));
  printf(", then /dev/tty %s, ", tty_opens());
}
static void opens_to_read(void) { opens_one_way(O_RDONLY); }
static void opens_to_write(void) { opens_one_way(O_WRONLY); }
static void one_way(void) {
  open_pair();
  printf("O_WRONLY: ");
  puts(end_of(start(opens_to_write, SAME_GROUP)));
  printf("O_RDONLY: ");
  puts(end_of(start(opens_to_read, SAME_GROUP)));
}

/* Who may not have it. */
static void tries(void) {
  say(did(ioctl(slave, TIOCSCTTY, 0)));
  setsid();
  say(did(ioctl(slave, TIOCSCTTY, 0)));
  say(did(tcsetpgrp(slave, getpgrp())));
  say(did(tcgetpgrp(slave)));
  say(did(tcgetsid(slave)));
  hear();
}
static void refused_there(void) {
  struct job job = start(tries, SAME_GROUP);
  static const char *const calls[] = {
      "a member of the session, TIOCSCTTY", "another session, TIOCSCTTY", "tcsetpgrp", "tcgetpgrp", "tcgetsid",
  };
  for (size_t at = 0; at < sizeof calls / sizeof *calls; at++) printf("%s: %s\n", calls[at], said(job));
  printf("the foreground to a group of another session: %s\n", did(tcsetpgrp(slave, job.pid)));
  printf("to a negative one: %s\n", did(tcsetpgrp(slave, -1)));
  tell(job);
  end_of(job);
  printf("it is still %d\n", tcgetpgrp(slave) == getpid());
  int first = slave;
  open_pair();
  printf("a second terminal for the session: %s\n", did(ioctl(slave, TIOCSCTTY, 0)));
  slave = first;
}
static void refused(void) { in_session(refused_there); }

static void no_group_there(void) {
  struct job job = start(listens, OWN_GROUP);
  tell(job);
  end_of(job);
  printf("tcsetpgrp %s", did(tcsetpgrp(slave, job.pid)));
  printf(", it is still %d\n", tcgetpgrp(slave) == getpid());
}
static void no_group(void) { in_session(no_group_there); }

/* A master answers for the session on its other end. */
static void of_master_there(void) {
  struct job job = start(listens, OWN_GROUP);
  to_foreground(job.pid);
  pid_t group = 0;
  printf("%s", did(ioctl(master, TIOCGPGRP, &group)));
  printf(", foreground %d\n", group == job.pid);
  tell(job);
  end_of(job);
}
static void of_master(void) { in_session(of_master_there); }
static void session_there(void) { printf("session %d\n", tcgetsid(master) == getpid()); }
static void session_of_master(void) { in_session(session_there); }

/* A member that gives it up does so for itself alone. */
static void gives_up(void) {
  handle(SIGHUP, say_signal, SA_RESTART);
  say(did(ioctl(slave, TIOCNOTTY)));
  say(tty_opens());
  say(did(ioctl(slave, TIOCNOTTY)));
  hear();
}
static void member_there(void) {
  struct job job = start(gives_up, SAME_GROUP);
  printf("TIOCNOTTY %s", said(job));
  printf(", then /dev/tty %s", said(job));
  printf(", again %s\n", said(job));
  printf("the leader: /dev/tty %s, foreground %d\n", tty_opens(), tcgetpgrp(slave) == getpid());
  tell(job);
  end_of(job);
}
static void member(void) { in_session(member_there); }

/* The leader gives it up for all, and the foreground hears of it. */
static void asks_later(void) {
  hear();
  say(tty_opens());
}
static void leader_there(void) {
  signal(SIGHUP, SIG_IGN);
  struct job front = start(listens, OWN_GROUP), back = start(listens, OWN_GROUP), member = start(asks_later, SAME_GROUP);
  said(front);
  said(back);
  to_foreground(front.pid);
  printf("TIOCNOTTY %s\n", did(ioctl(slave, TIOCNOTTY)));
  printf("the foreground: %s\n", heard(front));
  printf("the background: %s\n", murmur(back));
  tell(member);
  printf("a member: /dev/tty %s\n", said(member));
  printf("take it again: %s", did(ioctl(slave, TIOCSCTTY, 0)));
  printf(", foreground %d\n", tcgetpgrp(slave) == getpid());
  tell(front);
  tell(back);
  end_of(front);
  end_of(back);
  end_of(member);
}
static void leader(void) { in_session(leader_there); }

/* A session that works in a child, whose jobs report to the program that watches from outside. */
static int outside[2], word[2];
static void listens_outside(void) {
  up = outside[1];
  down = word[0];
  close(word[1]);
  listens();
}
static void has_a_job(void) {
  setsid();
  ioctl(slave, TIOCSCTTY, 0);
  struct job job = start(listens_outside, OWN_GROUP);
  to_foreground(job.pid);
  hear();
}
static void takes(void) {
  setsid();
  say(did(ioctl(slave, TIOCSCTTY, 0)));
}
/* When the leader ends, the foreground hears SIGHUP, and another session can have the terminal. */
static void leader_ends(void) {
  if (pipe(outside) != 0 || pipe(word) != 0) give_up("pipe");
  open_pair();
  struct job lead = start(has_a_job, SAME_GROUP), job = {0, outside[0], word[1]};
  printf("the job is %s\n", said(job));
  rest(AT_REST_MS);
  struct job other = start(takes, SAME_GROUP);
  printf("another session, before: %s", said(other));
  end_of(other);
  tell(lead);
  end_of(lead);
  other = start(takes, SAME_GROUP);
  printf(", after: %s\n", said(other));
  end_of(other);
  printf("the job hears: %s\n", heard(job));
  tell(job);
}

/* The master closes: the leader hears of it at once, and the foreground when the leader ends. */
static int takes_another;
static void hears_all(void) {
  setsid();
  ioctl(slave, TIOCSCTTY, 0);
  handle(SIGHUP, say_signal, SA_RESTART);
  handle(SIGCONT, say_signal, SA_RESTART);
  struct job job = start(listens_outside, OWN_GROUP);
  to_foreground(job.pid);
  hear();
  say(tty_opens());
  if (takes_another) {
    open_pair();
    say(did(ioctl(slave, TIOCSCTTY, 0)));
  }
  hear();
}
static void hang_up(int another) {
  if (pipe(outside) != 0 || pipe(word) != 0) give_up("pipe");
  takes_another = another;
  open_pair();
  struct job lead = start(hears_all, SAME_GROUP), job = {0, outside[0], word[1]};
  printf("the job is %s\n", said(job));
  /* The leader gives the foreground to the job after it has started it. */
  for (int end = now_ms() + PATIENCE_MS; now_ms() < end; rest(1)) {
    pid_t front = tcgetpgrp(master);
    if (front > 0 && front != lead.pid) break;
  }
  close(master);
  master = -1;
  printf("the leader hears: %s\n", heard(lead));
  printf("the job hears: %s\n", murmur(job));
  tell(lead);
  printf("the leader: /dev/tty %s\n", said(lead));
  if (another) printf("another terminal: %s\n", said(lead));
  tell(lead);
  end_of(lead);
  printf("when the leader has ended the job hears: %s\n", another ? murmur(job) : heard(job));
  tell(job);
}
static void master_closes(void) { hang_up(0); }
static void forgets(void) { hang_up(1); }

/* The last one of the foreground group ends. The group stays in the foreground, and a key reaches nobody. */
static volatile sig_atomic_t interrupts;
static void on_int(int signal) { interrupts++; }
static void leaves_at_once(void) {}
static void emptied_there(void) {
  handle(SIGINT, on_int, SA_RESTART);
  struct job job = start_in_front(leaves_at_once);
  puts(end_of(job));
  printf("still that group: %d\n", tcgetpgrp(slave) == job.pid);
  put(master, "\003");
  printf("the key: %s", exactly(master, 2));
  rest(QUIET_MS);
  printf(", the leader hears %d\n", (int)interrupts);
}
static void emptied(void) { in_session(emptied_there); }

/* A terminal that has hung up can't be had. */
static void after_hang_up(void) {
  open_pair();
  close(master);
  master = -1;
  struct job job = start(takes, SAME_GROUP);
  printf("TIOCSCTTY %s\n", said(job));
  end_of(job);
}

/* A new size is told to the foreground, once, and the same size to nobody. */
static void size_there(void) {
  enum { SAME = 1 };
  hold(SIGTTOU);
  struct job front = start(listens, OWN_GROUP), back = start(listens, OWN_GROUP);
  said(front);
  said(back);
  to_foreground(front.pid);
  static const struct {
    const char *what;
    struct winsize size;
  } sizes[] = {
      {"a size", {30, 90, 0, 0}},
      {"the same one", {30, 90, 0, 0}},
      {"only other pixels", {30, 90, 900, 600}},
      {"no size", {0, 0, 0, 0}},
  };
  for (size_t at = 0; at < sizeof sizes / sizeof *sizes; at++) {
    struct winsize seen;
    ioctl(at % 2 ? slave : master, TIOCSWINSZ, &sizes[at].size);
    ioctl(at % 2 ? master : slave, TIOCGWINSZ, &seen);
    printf("%s: %d %d %d %d", sizes[at].what, seen.ws_row, seen.ws_col, seen.ws_xpixel, seen.ws_ypixel);
    printf(", the foreground hears %s\n", heard_within(front, at == SAME ? QUIET_MS : PATIENCE_MS));
  }
  printf("the background hears %s\n", murmur(back));
  tell(front);
  tell(back);
  end_of(front);
  end_of(back);
}
static void size(void) { in_session(size_there); }

/* Whoever has it open may change it, also from another session. */
static void changes_foreign(void) {
  setsid();
  struct winsize size = {.ws_row = 11, .ws_col = 22};
  struct termios modes;
  say(did(ioctl(slave, TIOCSWINSZ, &size)));
  tcgetattr(slave, &modes);
  modes.c_lflag &= ~ECHO;
  say(did(tcsetattr(slave, TCSANOW, &modes)));
  say(did(tcflush(slave, TCIFLUSH)));
  say(put(slave, "x"));
  int is_locked = 1;
  say(did(tcsetattr(master, TCSANOW, &modes)));
  say(did(ioctl(master, TIOCSPTLCK, &is_locked)));
}
static void other_session_there(void) {
  lends_master = 1;
  struct job job = start(changes_foreign, SAME_GROUP);
  printf("TIOCSWINSZ %s", said(job));
  printf(", TCSETS %s", said(job));
  printf(", TCFLSH %s", said(job));
  printf(", write %s", said(job));
  printf("; by the master TCSETS %s", said(job));
  printf(", TIOCSPTLCK %s\n", said(job));
  puts(end_of(job));
}
static void other_session(void) { in_session(other_session_there); }

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"acquired", acquired},       {"one-way", one_way}, {"refused", refused}, {"of-master", of_master}, {"session-of-master", session_of_master}, {"no-group", no_group},         {"member", member},
      {"leader", leader},           {"leader-ends", leader_ends}, {"master-closes", master_closes}, {"forgets", forgets},
      {"emptied-front", emptied}, {"after-hang-up", after_hang_up}, {"size", size},   {"other-session", other_session}, {0},
  };
  return play(count, args, scenes);
}
