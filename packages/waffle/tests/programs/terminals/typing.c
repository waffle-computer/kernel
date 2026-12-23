/* What is typed goes through the rules of a line, and comes back as echo. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static void edited(void) {
  open_pair();
  put(master, "ab\177c\n");
  printf("read %s", exactly(slave, 3));
  printf(", echo %s\n", exactly(master, 8));
  put(master, "one two\027three\025four\n");
  printf("read %s\n", exactly(slave, 5));
  tcflush(slave, TCIOFLUSH);
}

/* 64 KiB each way, without a change. */
enum { MANY = 65536, PERIOD = 253 };
static char bytes[MANY];
static void lay(void) {
  for (int at = 0; at < MANY; at++) bytes[at] = (char)(at % PERIOD);
}
static void sends(int fd) {
  for (int done = 0; done < MANY;) {
    ssize_t count = write(fd, bytes + done, (size_t)(MANY - done));
    if (count <= 0) give_up("write");
    done += (int)count;
  }
}
static int takes(int fd) {
  static char part[5000];
  int all = 0, is_exact = 1;
  while (all < MANY) {
    ssize_t count = read(fd, part, sizeof part);
    if (count <= 0) break;
    is_exact &= memcmp(part, bytes + all, (size_t)count) == 0;
    all += (int)count;
  }
  return is_exact && all == MANY;
}
static void takes_all(void) { say(takes(slave) ? "exact" : "wrong"); }
static void sends_all(void) { sends(slave); }
static void burst(void) {
  lay();
  open_pair();
  make_raw(slave, 1, 0);
  struct job job = start(takes_all, SAME_GROUP);
  sends(master);
  printf("typed: %s\n", said(job));
  puts(end_of(job));
  job = start(sends_all, SAME_GROUP);
  printf("printed: %s\n", takes(master) ? "exact" : "wrong");
  puts(end_of(job));
}

/* While output is stopped the line can still be typed. Its echo comes later. */
static void stopped(void) {
  open_pair();
  flow_keys(slave, 1);
  put(slave, "before");
  put(master, "\023");
  while (!(poll(&(struct pollfd){slave, POLLOUT, 0}, 1, 0) == 0)) rest(1);
  put(master, "ab\177c\n");
  printf("read %s", exactly(slave, 3));
  printf(", output %s", exactly(master, 6));
  printf(", then %s\n", events_of(master, POLLIN, QUIET_MS));
  put(master, "\021");
  printf("again: %s\n", exactly(master, 8));
}

/* Each signal key sends its signal once and in order, and takes the line before it away. */
static int order[16];
static volatile sig_atomic_t signals;
static void on_key(int signal) {
  order[signals] = signal;
  signals++;
}
static void hears_keys(void) {
  handle(SIGINT, on_key, 0);
  handle(SIGQUIT, on_key, 0);
  handle(SIGTSTP, on_key, 0);
  say("here");
  for (int waited = 0; signals < 3 && waited < PATIENCE_MS / 2; waited++) rest(1);
  char all[64] = "";
  for (int at = 0; at < signals; at++) sprintf(all + strlen(all), "%d ", order[at]);
  say(all);
  const char *line = got(slave);
  while (strcmp(line, "EINTR") == 0) line = got(slave);
  say(line);
}
static void keys_there(void) {
  struct job job = start(hears_keys, OWN_GROUP);
  to_foreground(job.pid);
  until_in(job, "here");
  put(master, "a\003");
  printf("echo %s\n", exactly(master, 2));
  rest(AT_REST_MS);
  put(master, "b\034");
  printf("echo %s\n", exactly(master, 2));
  rest(AT_REST_MS);
  put(master, "c\032");
  printf("echo %s\n", exactly(master, 2));
  printf("signals %s\n", said(job));
  put(master, "Z\n");
  printf("the line: %s\n", said(job));
  puts(end_of(job));
}
static void keys(void) { in_session(keys_there); }

/* All at once: only what comes after the last signal is left, of the input and of the echo. */
static int saw_int, saw_quit, saw_tstp;
static void on_any(int signal) {
  saw_int |= signal == SIGINT;
  saw_quit |= signal == SIGQUIT;
  saw_tstp |= signal == SIGTSTP;
}
static void hears_all(void) {
  handle(SIGINT, on_any, SA_RESTART);
  handle(SIGQUIT, on_any, SA_RESTART);
  handle(SIGTSTP, on_any, SA_RESTART);
  say("here");
  say(got(slave));
  char all[64];
  snprintf(all, sizeof all, "SIGINT %d, SIGQUIT %d, SIGTSTP %d", saw_int, saw_quit, saw_tstp);
  say(all);
}
static void at_once_there(void) {
  struct job job = start(hears_all, OWN_GROUP);
  to_foreground(job.pid);
  until_in(job, "here");
  put(master, "a\003\003b\034\032Z\n");
  printf("the line: %s", said(job));
  printf(", %s\n", said(job));
  const char *echo = got(master);
  size_t length = strlen(echo);
  const char *wanted = "^ZZ\\r\\n\"";
  printf("the end of the echo: %d\n", length >= strlen(wanted) && strcmp(echo + length - strlen(wanted), wanted) == 0);
  puts(end_of(job));
}
static void at_once(void) { in_session(at_once_there); }

/* The end of a file: alone it is one, after some characters it only sends them. */
static void end_of_file(void) {
  open_pair();
  put(master, "ab\004");
  printf("%s", exactly(slave, 2));
  put(master, "\004");
  printf(", %s\n", got(slave));
  put(master, "more\n");
  printf("%s\n", got(slave));
}
/* A read with less room than the line leaves the rest. */
static void in_parts(void) {
  open_pair();
  put(master, "abcde\nf\n");
  while (count_in(slave) != 8) rest(1);
  for (int at = 0; at < 3; at++) printf("%s ", got_up_to(slave, 4));
  puts("");
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"edited", edited}, {"burst", burst}, {"stopped", stopped}, {"keys", keys}, {"at-once", at_once}, {"end-of-file", end_of_file}, {"in-parts", in_parts}, {0},
  };
  return play(count, args, scenes);
}
