/* A write that waits for room, and a signal comes: what counts as written is exactly what the other side reads. */
#include "common.h"
#include <stdint.h>

static pid_t copy(void) { return fork(); }

enum { MANY = 200000, PERIOD = 251 };
static unsigned char pattern[MANY];
static void lay_pattern(void) {
  for (int at = 0; at < MANY; at++) pattern[at] = (unsigned char)(at % PERIOD);
}
/* Reads as much as must come, and whatever comes after that, and says whether it is a beginning of the pattern. */
static int read_all(int wanted, int *is_exact) {
  // Not a power of two, so that some of them go round the end of a buffer.
  static unsigned char bytes[1000];
  int all = 0;
  *is_exact = 1;
  while (poll(&(struct pollfd){master, POLLIN, 0}, 1, all < wanted ? PATIENCE_MS : QUIET_MS) > 0) {
    ssize_t count = read(master, bytes, sizeof bytes);
    if (count <= 0) break;
    for (ssize_t at = 0; at < count; at++) *is_exact &= bytes[at] == (all + at) % PERIOD;
    all += (int)count;
  }
  return all;
}

static void on_usr1(int signal) { say("handler"); }
static void writes(void) {
  handle(SIGUSR1, on_usr1, 0);
  say("writes");
  ssize_t count = write(slave, pattern, MANY);
  char line[32];
  snprintf(line, sizeof line, "%zd", count);
  say(count < 0 ? error_name(errno) : line);
}
static struct job writer(void) {
  lay_pattern();
  open_pair();
  make_raw(slave, 1, 0);
  struct job job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  return job;
}
static void a_prefix(void) {
  struct job job = writer();
  send_to(job.pid, SIGUSR1);
  printf("%s\n", said(job));
  int wrote = atoi(said(job)), is_exact;
  int all = read_all(wrote, &is_exact);
  printf("a part: %d, as much as came out: %d, exact: %d\n", wrote > 0 && wrote < MANY, wrote == all, is_exact);
  if (wrote != all) printf("%d and %d\n", wrote, all);
  puts(end_of(job));
}
/* With nothing written yet it is an error. */
static void nothing_yet(void) {
  open_pair();
  make_raw(slave, 1, 0);
  fill_up();
  lay_pattern();
  struct job job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  send_to(job.pid, SIGUSR1);
  printf("%s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
}
/* A writer that is killed leaves a beginning, and the terminal goes on for others. */
static void killed(void) {
  struct job job = writer();
  send_to(job.pid, SIGKILL);
  puts(end_of(job));
  int is_exact;
  /* Nobody knows how much it was, but nothing is under way any more. */
  int all = read_all(0, &is_exact);
  printf("a part: %d, exact: %d\n", all > 0 && all < MANY, is_exact);
  printf("another write: %s", put(slave, "next"));
  printf(", %s\n", exactly(master, 4));
}
/* A stop alone ends nothing for the reader: all of it comes when the writer goes on. */
static void writes_all(void) {
  say("writes");
  int done = 0;
  while (done < MANY) {
    ssize_t count = write(slave, pattern + done, (size_t)(MANY - done));
    if (count <= 0) break;
    done += (int)count;
  }
  say(done == MANY ? "all" : error_name(errno));
}
static void stopped(void) {
  lay_pattern();
  open_pair();
  make_raw(slave, 1, 0);
  struct job job = start(writes_all, SAME_GROUP);
  until_in(job, "writes");
  send_to(job.pid, SIGSTOP);
  puts(stop_of(job.pid));
  send_to(job.pid, SIGCONT);
  int is_exact;
  int all = read_all(MANY, &is_exact);
  printf("%s, came out: %d, exact: %d\n", said(job), all == MANY, is_exact);
  puts(end_of(job));
}

/* Whoever writes meanwhile waits until the whole of a long write is through. */
static void writes_next(void) {
  say("writes");
  say(put(slave, "next"));
}
static void in_turn(void) {
  struct job first = writer();
  printf("it has begun: %s\n", events_of(master, POLLIN, PATIENCE_MS));
  struct job second = start(writes_next, SAME_GROUP);
  until_in(second, "writes");
  printf("the second one says %s\n", murmur(second));
  static unsigned char bytes[1000];
  int all = 0, is_exact = 1;
  while (all < MANY) {
    ssize_t count = read(master, bytes, (size_t)(MANY - all < 1000 ? MANY - all : 1000));
    if (count <= 0) break;
    for (ssize_t at = 0; at < count; at++) is_exact &= bytes[at] == (all + at) % PERIOD;
    all += (int)count;
  }
  printf("all of the first: %d, exact: %d", all == MANY, is_exact);
  printf(", then %s\n", exactly(master, 4));
  printf("they say %d", atoi(said(first)));
  printf(" and %s\n", said(second));
  end_of(first);
  end_of(second);
}

/* A writer that is stopped keeps nobody else from the terminal. */
static void stopped_writer(void) {
  enum { NEXT = 4 };
  open_pair();
  make_raw(slave, 1, 0);
  /* The pattern isn't laid, so all that the first one writes is zeros. */
  struct job first = start(writes, SAME_GROUP);
  until_in(first, "writes");
  send_to(first.pid, SIGSTOP);
  puts(stop_of(first.pid));
  struct job second = start(writes_next, SAME_GROUP);
  until_in(second, "writes");
  static unsigned char bytes[1000];
  for (int letters = 0; letters < NEXT;) {
    if (poll(&(struct pollfd){master, POLLIN, 0}, 1, PATIENCE_MS) <= 0) break;
    ssize_t count = read(master, bytes, sizeof bytes);
    if (count <= 0) break;
    for (ssize_t at = 0; at < count; at++) letters += bytes[at] != 0;
  }
  printf("the second one: %s\n", said(second));
  send_to(first.pid, SIGKILL);
  end_of(first);
  puts(end_of(second));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"prefix", a_prefix}, {"nothing-yet", nothing_yet}, {"killed", killed}, {"stopped", stopped}, {"in-turn", in_turn}, {"stopped-writer", stopped_writer}, {0}};
  return play(count, args, scenes);
}
