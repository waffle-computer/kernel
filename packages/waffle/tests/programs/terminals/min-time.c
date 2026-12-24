/* When a raw read has enough: the least count, the time, and what changes them while it waits. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static size_t most = 64;
static void reads(void) {
  say("reads");
  say(got_up_to(slave, most));
}
static struct job waiting(int least, int time) {
  open_pair();
  make_raw(slave, least, time);
  struct job job = start(reads, SAME_GROUP);
  until_in(job, "reads");
  return job;
}

/* With less room than the least count it has enough when the room is full. */
static void small_room(void) {
  for (most = 2; most <= 8; most += 6) {
    struct job job = waiting(4, 0);
    put(master, "a");
    printf("room for %zu, one byte: %s\n", most, murmur(job));
    put(master, "b");
    printf("two bytes: %s\n", murmur(job));
    put(master, "cd");
    printf("four bytes: %s\n", most == 2 ? "it is gone" : said(job));
    puts(end_of(job));
    close_pair();
  }
}

enum { TENTHS = 5, TENTHS_MS = TENTHS * 100, HALF_MS = 250 };
/* A read keeps the least count and the time that it began with, whatever another process sets while it waits. */
static void keeps(void) {
  for (int time = 0; time <= 2; time += 2) {
    struct job job = waiting(4, 0);
    make_raw(slave, 0, time);
    rest(time * 100);
    printf("MIN 0 TIME %d: it says %s", time, murmur(job));
    put(master, "abcd");
    printf(", then %s\n", said(job));
    puts(end_of(job));
    close_pair();
  }
  struct job job = waiting(3, TENTHS);
  make_raw(slave, 3, 0);
  put(master, "a");
  printf("its time taken away: %s\n", said(job));
  puts(end_of(job));
}

/* When the second byte was typed, or 0 if the time of the first one may have been over by then, on a busy machine. */
static int types_two(void) {
  int first = now_ms();
  put(master, "a");
  rest(HALF_MS);
  int last = now_ms();
  put(master, "b");
  return now_ms() - first < TENTHS_MS ? last : 0;
}
/* The time begins with the first byte, begins again with each, and ends the read with what there is. */
static void between_bytes(void) {
  struct job job = waiting(4, TENTHS);
  rest(TENTHS_MS + QUIET_MS);
  printf("before the first byte: %s\n", murmur(job));
  int last = types_two();
  for (; last == 0; last = types_two()) {
    end_of(job);
    close_pair();
    job = waiting(4, TENTHS);
  }
  printf("then %s", said(job));
  printf(", after its time: %d\n", now_ms() - last >= TENTHS_MS - 10);
  puts(end_of(job));
  close_pair();
  /* With enough it doesn't wait for the time, which is longer here than anybody listens. */
  job = waiting(4, 2 * PATIENCE_MS / 100);
  put(master, "abc");
  printf("three bytes: %s", murmur(job));
  put(master, "d");
  printf(", four: %s\n", said(job));
  puts(end_of(job));
}
/* Output doesn't begin the time again. The read ends long before the output does. */
static void prints(void) {
  for (int at = 0; at < PATIENCE_MS / 20; at++) {
    write(slave, "x", 1);
    rest(20);
  }
}
static void beside_output(void) {
  open_pair();
  make_raw(slave, 4, TENTHS);
  struct job job = start(reads, SAME_GROUP), printer = start(prints, SAME_GROUP);
  until_in(job, "reads");
  put(master, "a");
  static char bytes[256];
  int is_ready = 0;
  for (int began = now_ms(); !is_ready && now_ms() - began < PATIENCE_MS / 2;) {
    struct pollfd both[] = {{job.from, POLLIN, 0}, {master, POLLIN, 0}};
    poll(both, 2, PATIENCE_MS);
    if (both[1].revents) read(master, bytes, sizeof bytes);
    is_ready = both[0].revents != 0;
  }
  printf("while there is output: %d, %s\n", is_ready, said(job));
  puts(end_of(job));
  send_to(printer.pid, SIGKILL);
  end_of(printer);
}
/* Without a least count the time begins with the read. */
static void only_a_time(void) {
  open_pair();
  make_raw(slave, 0, 2);
  int before = now_ms();
  const char *none = got(slave);
  printf("%s, after its time: %d\n", none, now_ms() - before >= 199);
  make_raw(slave, 0, 100);
  struct job job = start(reads, SAME_GROUP);
  until_in(job, "reads");
  put(master, "a");
  printf("the first byte is enough: %s\n", said(job));
  puts(end_of(job));
}
/* A read begins without what somebody has thrown away. */
static void flushed(void) {
  open_pair();
  make_raw(slave, 3, TENTHS);
  put(master, "a");
  until_holds(slave, 1);
  tcflush(slave, TCIFLUSH);
  printf("holds %d\n", count_in(slave));
  struct job job = start(reads, SAME_GROUP);
  until_in(job, "reads");
  put(master, "bcd");
  printf("only what came later: %s\n", said(job));
  puts(end_of(job));
}
int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"small-room", small_room},       {"keeps", keeps}, {"between-bytes", between_bytes},
      {"beside-output", beside_output}, {"only-a-time", only_a_time}, {"flushed", flushed},     
      {0},
  };
  return play(count, args, scenes);
}
