/* Two processes wait for input of the same terminal. Whoever leaves, or isn't in the foreground, leaves it to the other. */
#include "common.h"
#include <setjmp.h>

static pid_t copy(void) { return fork(); }

static void reads(void) {
  say("reads");
  say(got(slave));
}
static void on_usr1(int signal) { say("handler"); }
static void reads_until_a_signal(void) {
  handle(SIGUSR1, on_usr1, 0);
  reads();
}
static void reads_on(void) {
  handle(SIGUSR1, on_usr1, SA_RESTART);
  reads();
}
static sigjmp_buf out;
static void leaps(int signal) { siglongjmp(out, 1); }
static void leaps_out(void) {
  handle(SIGUSR1, leaps, 0);
  if (sigsetjmp(out, 1) == 0) reads();
  say("leapt");
  hear();
}
static void in_handler(int signal) {
  say("handler");
  hear();
}
static void stays_in_handler(void) {
  handle(SIGUSR1, in_handler, 0);
  reads();
}

/* A read that has taken nothing yet leaves the line, and also the end, to somebody else. */
static void leaves(void (*first)(void), const char *news) {
  open_pair();
  struct job left = start(first, SAME_GROUP), other = start(reads, SAME_GROUP);
  until_in(left, "reads");
  until_in(other, "reads");
  send_to(left.pid, SIGUSR1);
  printf("the first: %s\n", said(left));
  if (news) printf("the first: %s\n", said(left));
  put(master, "last\n");
  printf("the other: %s\n", said(other));
  if (first == stays_in_handler || first == leaps_out) tell(left);
  if (first == stays_in_handler) printf("the first: %s\n", said(left));
  end_of(left);
  end_of(other);
}
static void interrupted(void) { leaves(reads_until_a_signal, "EINTR"); }
static void leapt(void) { leaves(leaps_out, NULL); }
static void in_the_handler(void) { leaves(stays_in_handler, NULL); }

/* With SA_RESTART the read goes on, so with nobody else there it gets the line. */
static void restarted(void) {
  open_pair();
  struct job reader = start(reads_on, SAME_GROUP);
  until_in(reader, "reads");
  send_to(reader.pid, SIGUSR1);
  printf("%s", said(reader));
  printf(", then %s\n", murmur(reader));
  put(master, "line\n");
  printf("then %s\n", said(reader));
  puts(end_of(reader));
}

/* A read that has already taken some bytes ends with them. Nobody else gets them again. */
static void own_bytes(void) {
  open_pair();
  make_raw(slave, 4, 0);
  local_modes(slave, ECHO, 0);
  struct job reader = start(reads_until_a_signal, SAME_GROUP);
  until_in(reader, "reads");
  type_echoed("ab");
  printf("with two of four bytes it says %s\n", murmur(reader));
  send_to(reader.pid, SIGUSR1);
  printf("%s", said(reader));
  printf(", %s\n", said(reader));
  end_of(reader);
  put(master, "cdef");
  printf("the next read: %s\n", got(slave));
}
/* The last bytes before a hang-up go to whoever still waits, not to the read that has left. */
static void last_bytes(void) {
  open_pair();
  make_raw(slave, 4, 0);
  local_modes(slave, ECHO, 0);
  struct job left = start(reads_until_a_signal, SAME_GROUP), other = start(reads, SAME_GROUP);
  until_in(left, "reads");
  until_in(other, "reads");
  send_to(left.pid, SIGUSR1);
  printf("the first: %s", said(left));
  printf(", %s\n", said(left));
  type_echoed("ab");
  close(master);
  master = -1;
  printf("the other: %s\n", said(other));
  printf("a new read: %s\n", got(slave));
  end_of(left);
  end_of(other);
}

/* Each line goes to one reader, whole. */
static void each_line(void) {
  open_pair();
  struct job one = start(reads, SAME_GROUP), two = start(reads, SAME_GROUP);
  until_in(one, "reads");
  until_in(two, "reads");
  put(master, "a\nb\n");
  const char *first = said(one), *second = said(two);
  int in_order = strcmp(first, "\"a\\n\"") == 0 && strcmp(second, "\"b\\n\"") == 0;
  int other_way = strcmp(first, "\"b\\n\"") == 0 && strcmp(second, "\"a\\n\"") == 0;
  printf("one line each: %d\n", in_order || other_way);
  if (!in_order && !other_way) printf("%s and %s\n", first, second);
  end_of(one);
  end_of(two);
}

/* A write of another process doesn't disturb a read. */
static void writes_a_lot(void) {
  static char many[100000];
  memset(many, 'x', sizeof many);
  say("writes");
  ssize_t count = write(slave, many, sizeof many);
  say(count == sizeof many ? "all" : "not all");
}
static void beside_a_writer(void) {
  open_pair();
  local_modes(slave, 0, ECHO);
  struct job reader = start(reads, SAME_GROUP), writer = start(writes_a_lot, SAME_GROUP);
  until_in(reader, "reads");
  until_in(writer, "writes");
  static char bytes[4096];
  for (int left = 100000; left > 0;) {
    ssize_t count = read(master, bytes, sizeof bytes);
    if (count <= 0) break;
    left -= (int)count;
  }
  printf("the writer: %s, the reader: %s\n", said(writer), murmur(reader));
  put(master, "line\n");
  printf("the reader: %s\n", said(reader));
  end_of(reader);
  end_of(writer);
}

/*
 * In a session: a job reads in the foreground, and then another one comes to the foreground and reads too. The first
 * read has begun, so it isn't asked again and is still the first in the line.
 */
static void on_ttin(int signal) { say("handler"); }
static void reads_with_ttin(void) {
  handle(SIGTTIN, on_ttin, 0);
  reads();
}
static void moved_away(void) {
  struct job first = start(reads_with_ttin, OWN_GROUP);
  to_foreground(first.pid);
  until_in(first, "reads");
  struct job second = start(reads, OWN_GROUP);
  to_foreground(second.pid);
  until_in(second, "reads");
  put(master, "one\n");
  printf("in the background: %s\n", said(first));
  put(master, "two\n");
  printf("in the foreground: %s\n", said(second));
  end_of(first);
  end_of(second);
}
static void moved(void) { in_session(moved_away); }
static void stopped_away(void) {
  struct job first = start(reads, OWN_GROUP);
  to_foreground(first.pid);
  until_in(first, "reads");
  send_to_group(first.pid, SIGSTOP);
  puts(stop_of(first.pid));
  struct job second = start(reads, OWN_GROUP);
  to_foreground(second.pid);
  until_in(second, "reads");
  put(master, "one\n");
  printf("the second: %s\n", said(second));
  end_of(second);
  to_foreground(first.pid);
  send_to_group(first.pid, SIGCONT);
  put(master, "two\n");
  printf("the first goes on: %s\n", said(first));
  puts(end_of(first));
}
static void stopped(void) { in_session(stopped_away); }

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"interrupted", interrupted},
      {"leapt", leapt},
      {"in-handler", in_the_handler},
      {"last-bytes", last_bytes},
      {"restarted", restarted},
      {"own-bytes", own_bytes},
      {"each-line", each_line},
      {"beside-a-writer", beside_a_writer},
      {"moved", moved},
      {"stopped", stopped},
      {0},
  };
  return play(count, args, scenes);
}
