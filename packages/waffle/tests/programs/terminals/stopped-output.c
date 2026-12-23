/* The stop key holds output back. What lets it go on, and what those who wait print then. */
#include "common.h"

static pid_t copy(void) { return fork(); }

static void on_usr1(int signal) { say("handler"); }
static void writes(void) {
  handle(SIGUSR1, on_usr1, 0);
  say("writes");
  say(put(slave, "hello"));
}
static void until_stopped(void) {
  for (int waited = 0; strcmp(events_of(slave, POLLOUT, 0), "nothing") != 0; waited++) {
    if (waited == PATIENCE_MS) give_up("the output never stops");
    rest(1);
  }
}
static void open_stopped(void) {
  open_pair();
  flow_keys(slave, 1);
  put(master, "\023");
  until_stopped();
}
static void start_key(void) { put(master, "\021"); }
static void no_flow_keys(void) { flow_keys(slave, 0); }

/* Nobody writes while it is stopped, and whoever waited writes when it goes on. */
static void goes_on(const char *name, void (*let_go)(void)) {
  open_stopped();
  struct job job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  int own = another_slave(O_RDWR | O_NONBLOCK);
  printf("%s: before %s, write %s, it says %s\n", name, events_of(master, POLLIN, 0), put(own, "x"), murmur(job));
  let_go();
  printf("after: it says %s", said(job));
  printf(", %s", exactly(master, 5));
  printf(", poll %s\n", events_of(own, POLLOUT, PATIENCE_MS));
  end_of(job);
  close(own);
  close_pair();
}
static void let_go(void) {
  goes_on("the start key", start_key);
  goes_on("no flow keys", no_flow_keys);
}
static void hung_up(void) {
  open_stopped();
  struct job job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  close(master);
  printf("%s\n", said(job));
  puts(end_of(job));
}

/* Echo that nobody could see yet stays, whatever happens to the slave. */
static void echo_stays(void) {
  open_stopped();
  put(master, "x\n");
  printf("read %s", exactly(slave, 2));
  printf(", echo %s", events_of(master, POLLIN, QUIET_MS));
  printf(", drain %s", did(tcdrain(slave)));
  close(slave);
  slave = another_slave(O_RDWR);
  printf(", opened again %s", events_of(slave, POLLOUT, 0));
  start_key();
  printf(", then %s\n", exactly(master, 3));
}

/* A writer that has given up prints nothing later. */
static void given_up(void) {
  open_stopped();
  struct job job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  send_to(job.pid, SIGUSR1);
  printf("%s", said(job));
  printf(", %s\n", said(job));
  end_of(job);
  job = start(writes, SAME_GROUP);
  until_in(job, "writes");
  send_to(job.pid, SIGKILL);
  puts(end_of(job));
  start_key();
  events_of(slave, POLLOUT, PATIENCE_MS);
  put(slave, "next");
  printf("only %s\n", exactly(master, 4));
  printf("then %s\n", events_of(master, POLLIN, QUIET_MS));
}

/* The interrupt key lets the output go on too. The signal comes, and its echo before what the writer prints. */
static int hits;
static void on_int(int signal) { hits++; }
static void writes_through(void) {
  char line[32];
  handle(SIGINT, on_int, SA_RESTART);
  say("writes");
  const char *answer = put(slave, "!");
  snprintf(line, sizeof line, "%s, SIGINT %d", answer, hits);
  say(line);
}
static void key_there(void) {
  flow_keys(slave, 1);
  put(master, "\023");
  until_stopped();
  struct job job = start(writes_through, OWN_GROUP);
  to_foreground(job.pid);
  until_in(job, "writes");
  put(master, "\003");
  printf("%s", said(job));
  printf(", %s\n", exactly(master, 3));
  puts(end_of(job));
}
static void key(void) { in_session(key_there); }

/* Even what would print nothing has to wait: ONOCR leaves out a return at the start of a line. */
static void empty_return(void) {
  open_pair();
  struct termios modes;
  tcgetattr(slave, &modes);
  modes.c_iflag |= IXON;
  modes.c_oflag |= OPOST | ONOCR;
  tcsetattr(slave, TCSANOW, &modes);
  int own = another_slave(O_RDWR | O_NONBLOCK);
  printf("running: %s", put(own, "\r"));
  printf(", prints %s\n", events_of(master, POLLIN, QUIET_MS));
  put(master, "\023");
  until_stopped();
  printf("stopped: %s\n", put(own, "\r"));
}
/* The program can do it itself. The master sees what was there before. */
static void by_call(void) {
  open_pair();
  put(slave, "before");
  printf("TCOOFF %s", did(tcflow(slave, TCOOFF)));
  printf(", poll %s", events_of(slave, POLLOUT, 0));
  printf(", %s", exactly(master, 6));
  printf(", TCOON %s", did(tcflow(slave, TCOON)));
  printf(", poll %s\n", events_of(slave, POLLOUT, 0));
  printf("TCIOFF %s", did(tcflow(slave, TCIOFF)));
  printf(", the master gets %s", exactly(master, 1));
  printf(", TCION %s", did(tcflow(slave, TCION)));
  printf(", %s\n", exactly(master, 1));
  printf("another number: %s\n", did(tcflow(slave, 9)));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"let-go", let_go}, {"hung-up", hung_up},           {"echo-stays", echo_stays}, {"given-up", given_up},
      {"key", key},       {"empty-return", empty_return}, {"by-call", by_call},       {0},
  };
  return play(count, args, scenes);
}
