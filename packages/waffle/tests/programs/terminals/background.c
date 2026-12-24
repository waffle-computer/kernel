/*
 * Jobs in the background of a session. SIGTTIN and SIGTTOU go to their whole group, unless they are ignored or held
 * back, and nothing goes to a group that nobody could continue.
 */
#include "common.h"
#include <sys/uio.h>

static pid_t copy(void) { return fork(); }

static int restart;
static void on_signal(int signal) { say(signal == SIGTTIN ? "SIGTTIN" : "SIGTTOU"); }
static void reads(void) {
  say("reads");
  say(got(slave));
}
static void reads_with_handler(void) {
  handle(SIGTTIN, on_signal, restart);
  hear();
  say(got(slave));
  if (restart) return;
  char byte;
  struct iovec part = {&byte, 1};
  say(readv(slave, &part, 1) < 0 ? error_name(errno) : "read");
}
static void reads_ignoring(void) {
  signal(SIGTTIN, SIG_IGN);
  say(got(slave));
}
static void reads_holding(void) {
  hold(SIGTTIN);
  say(got(slave));
  say(is_pending(SIGTTIN) ? "SIGTTIN waits" : "no SIGTTIN");
}

/* Without a handler the job stops. In the foreground it goes on with the same read. */
static void read_stops(void) {
  struct job job = start(reads, OWN_GROUP);
  printf("%s", said(job));
  printf(", %s\n", stop_of(job.pid));
  put(master, "line\n");
  events_of(slave, POLLIN, PATIENCE_MS);
  to_foreground(job.pid);
  send_to_group(job.pid, SIGCONT);
  printf("%s\n", said(job));
  puts(end_of(job));
}
static void read_handled(void) {
  put(master, "line\n");
  events_of(slave, POLLIN, PATIENCE_MS);
  restart = 0;
  struct job job = start(reads_with_handler, OWN_GROUP);
  tell(job);
  printf("read: %s", said(job));
  printf(", %s", said(job));
  printf("; readv: %s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
  printf("the line is still there: %s\n", got(slave));
}
/* With SA_RESTART it reads again, and hears it again, until it is in the foreground. */
static void read_restarted(void) {
  restart = SA_RESTART;
  struct job job = start(reads_with_handler, OWN_GROUP);
  tell(job);
  printf("%s\n", said(job));
  to_foreground(job.pid);
  put(master, "line\n");
  const char *line;
  while (strcmp(line = said(job), "SIGTTIN") == 0) continue;
  printf("in the foreground: %s\n", line);
  puts(end_of(job));
}
static void read_deaf(void) {
  put(master, "line\n");
  events_of(slave, POLLIN, PATIENCE_MS);
  struct job job = start(reads_ignoring, OWN_GROUP);
  printf("ignored: %s\n", said(job));
  puts(end_of(job));
  job = start(reads_holding, OWN_GROUP);
  printf("held back: %s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
}

/* The group of a job whose parent has gone is an orphan. */
static int orphan_line[2], orphan_word[2];
static void orphan(void) {
  char what;
  up = orphan_line[1];
  close(orphan_word[1]);
  read(orphan_word[0], &what, 1);
  handle(SIGTTIN, on_signal, 0);
  handle(SIGTTOU, on_signal, 0);
  struct termios modes;
  tcgetattr(slave, &modes);
  say(got(slave));
  say(put(slave, "x"));
  say(did(tcsetattr(slave, TCSANOW, &modes)));
  signal(SIGTTOU, SIG_IGN);
  say(put(slave, "x"));
}
static void takes_the_front(void) {
  up = orphan_line[1];
  close(orphan_word[1]);
  char what;
  read(orphan_word[0], &what, 1);
  say(did(tcsetpgrp(slave, getpgrp())));
}
static void (*orphans_work)(void) = orphan;
static void has_an_orphan(void) {
  if (checked(copy()) == 0) {
    orphans_work();
    _exit(0);
  }
}
static void taking_orphan(void) {
  orphans_work = takes_the_front;
  if (pipe(orphan_line) != 0 || pipe(orphan_word) != 0) give_up("pipe");
  struct job parent = start(has_an_orphan, OWN_GROUP);
  puts(end_of(parent));
  close(orphan_line[1]);
  write(orphan_word[1], "g", 1);
  printf("%s\n", line_within(orphan_line[0], PATIENCE_MS));
}
/* Nobody could continue an orphan, so no key and no signal of the terminal stops it. */
static void isnt_stopped(void) {
  up = orphan_line[1];
  close(orphan_word[1]);
  char what;
  read(orphan_word[0], &what, 1);
  static const int stops[] = {SIGTSTP, SIGTTIN, SIGTTOU};
  for (int at = 0; at < 3; at++) {
    raise(stops[at]);
    say("goes on");
  }
}
static void unstoppable(void) {
  orphans_work = isnt_stopped;
  if (pipe(orphan_line) != 0 || pipe(orphan_word) != 0) give_up("pipe");
  struct job parent = start(has_an_orphan, OWN_GROUP);
  puts(end_of(parent));
  close(orphan_line[1]);
  write(orphan_word[1], "g", 1);
  static const char *const names[] = {"SIGTSTP", "SIGTTIN", "SIGTTOU"};
  for (int at = 0; at < 3; at++) printf("%s: %s\n", names[at], line_within(orphan_line[0], PATIENCE_MS));
  /* The leader of this session is one, too. */
  put(master, "\032");
  printf("the stop key: %s\n", exactly(master, 2));
}
static void orphaned(void) {
  local_modes(slave, TOSTOP, 0);
  if (pipe(orphan_line) != 0 || pipe(orphan_word) != 0) give_up("pipe");
  struct job parent = start(has_an_orphan, OWN_GROUP);
  puts(end_of(parent));
  close(orphan_line[1]);
  write(orphan_word[1], "g", 1);
  static const char *const calls[] = {"read", "write", "TCSETS", "a write that ignores SIGTTOU"};
  for (size_t at = 0; at < sizeof calls / sizeof *calls; at++) printf("%s: %s\n", calls[at], line_within(orphan_line[0], PATIENCE_MS));
  printf("then %s\n", line_within(orphan_line[0], PATIENCE_MS));
}

/* A poll in the background is no read: no signal, and it says what there is. */
static void polls(void) {
  handle(SIGTTIN, on_signal, 0);
  say("polls");
  say(events_of(slave, POLLIN, -1));
  say("polls");
  while (strcmp(events_of(slave, 0, -1), "hup err") != 0) continue;
  say("hup err");
}
static void polled(void) {
  signal(SIGHUP, SIG_IGN);
  struct job job = start(polls, OWN_GROUP);
  until_in(job, "polls");
  printf("it says %s\n", murmur(job));
  put(master, "line\n");
  printf("%s\n", said(job));
  until_in(job, "polls");
  close(master);
  printf("%s\n", said(job));
  puts(end_of(job));
}

/* One read stops everybody in the group, and one SIGCONT continues them. */
static void rests(void) {
  say("here");
  hear();
  say("goes on");
}
static void whole_group(void) {
  struct job one = start(rests, OWN_GROUP);
  until_in(one, "here");
  struct job reader = start(reads, one.pid);
  printf("%s, ", said(reader));
  printf("the reader is %s, ", stop_of(reader.pid));
  printf("the other one is %s\n", stop_of(one.pid));
  put(master, "line\n");
  to_foreground(one.pid);
  send_to_group(one.pid, SIGCONT);
  tell(one);
  printf("%s, %s\n", said(reader), said(one));
  end_of(reader);
  end_of(one);
}

/* Writes stop only with TOSTOP, and changes of the terminal always. */
static void writes(void) {
  say("writes");
  say(put(slave, "x"));
}
static void changes(void) {
  struct termios modes;
  tcgetattr(slave, &modes);
  say("changes");
  modes.c_lflag &= ~ECHO;
  say(did(tcsetattr(slave, TCSANOW, &modes)));
}
static void flushes(void) {
  say("flushes");
  say(did(tcflush(slave, TCIFLUSH)));
}
static void takes_it(void) {
  say("takes it");
  say(did(tcsetpgrp(slave, getpgrp())));
}
static void resizes(void) {
  struct winsize size = {.ws_row = 5, .ws_col = 6};
  say("resizes");
  say(did(ioctl(slave, TIOCSWINSZ, &size)));
}
static void ignoring_ttou(void) {
  signal(SIGTTOU, SIG_IGN);
  writes();
  changes();
}
static void holding_ttou(void) {
  hold(SIGTTOU);
  writes();
  changes();
  say(is_pending(SIGTTOU) ? "SIGTTOU waits" : "no SIGTTOU");
}
static void handling_ttou(void) {
  handle(SIGTTOU, on_signal, 0);
  writes();
  changes();
  char byte = 'x';
  struct iovec part = {&byte, 1};
  say("writes a part");
  say(writev(slave, &part, 1) < 0 ? error_name(errno) : "ok");
}
/* It stops, and goes on with the same call in the foreground. */
static void stops_until_foreground(void (*work)(void)) {
  struct job job = start(work, OWN_GROUP);
  printf("%s: ", said(job));
  printf("%s, ", stop_of(job.pid));
  to_foreground(job.pid);
  send_to_group(job.pid, SIGCONT);
  printf("%s", said(job));
  printf(", %s\n", end_of(job));
  to_foreground(getpgrp());
}
static void goes_through(void (*work)(void)) {
  struct job job = start(work, OWN_GROUP);
  printf("%s: ", said(job));
  printf("%s", said(job));
  for (const char *more; strcmp(more = said(job), "no more") != 0;) printf(", %s", more);
  printf(", %s\n", end_of(job));
}
/* A new size is no change that the background has to ask for. */
static void new_size(void) {
  struct job job = start(resizes, OWN_GROUP);
  until_in(job, "resizes");
  const char *news = news_of(job.pid);
  struct winsize size = {0};
  ioctl(slave, TIOCGWINSZ, &size);
  printf("%s, now %d by %d\n", news, size.ws_row, size.ws_col);
  if (strncmp(news, "stopped", 7) != 0) return;
  send_to(job.pid, SIGKILL);
  end_of(job);
}
static void output(void) {
  goes_through(writes);
  local_modes(slave, TOSTOP, 0);
  stops_until_foreground(writes);
  local_modes(slave, TOSTOP, 0);
  stops_until_foreground(changes);
  stops_until_foreground(flushes);
  stops_until_foreground(takes_it);
  puts("ignored");
  goes_through(ignoring_ttou);
  puts("held back");
  goes_through(holding_ttou);
  puts("with a handler");
  goes_through(handling_ttou);
}

/*
 * The stop key stops the job, also when it does something with SIGCONT. In the background it goes on with its read, and
 * so it stops again. In the foreground it reads its line.
 */
static void (*prepare)(void);
static void is_plain(void) {}
static void ignores_cont(void) { signal(SIGCONT, SIG_IGN); }
static void holds_cont(void) { hold(SIGCONT); }
static void reads_prepared(void) {
  prepare();
  reads();
}
static void suspended_with(const char *name, void (*how)(void)) {
  prepare = how;
  struct job job = start_in_front(reads_prepared);
  until_in(job, "reads");
  put(master, "\032");
  printf("%s: %s", name, stop_of(job.pid));
  to_foreground(getpgrp());
  send_to_group(job.pid, SIGCONT);
  printf(", in the background %s", stop_of(job.pid));
  to_foreground(job.pid);
  send_to_group(job.pid, SIGCONT);
  put(master, "line\n");
  printf(", in the foreground %s", said(job));
  printf(", %s\n", end_of(job));
  to_foreground(getpgrp());
}
static void suspended(void) {
  suspended_with("SIGCONT is nothing special", is_plain);
  suspended_with("SIGCONT is ignored", ignores_cont);
  suspended_with("SIGCONT is held back", holds_cont);
}
/* A handler for SIGCONT ends the read that was stopped, and the line waits for the next one. */
static void on_cont(int signal) { say("SIGCONT"); }
static void reads_again(void) {
  handle(SIGCONT, on_cont, 0);
  say(got(slave));
  say(got(slave));
}
static void cont_handled(void) {
  put(master, "line\n");
  events_of(slave, POLLIN, PATIENCE_MS);
  struct job job = start(reads_again, OWN_GROUP);
  printf("%s", stop_of(job.pid));
  to_foreground(job.pid);
  send_to_group(job.pid, SIGCONT);
  for (int at = 0; at < 3; at++) printf(", %s", said(job));
  puts("");
  puts(end_of(job));
}

/* A terminal that isn't the one of the session asks nobody. */
static void another_terminal(void) {
  open_pair();
  local_modes(slave, TOSTOP, 0);
  put(master, "line\n");
  struct job job = start(reads, OWN_GROUP);
  printf("%s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
  goes_through(writes);
  goes_through(changes);
}

#define SESSION(name, work) \
  static void name(void) { in_session(work); }
SESSION(stops, read_stops)
SESSION(handled, read_handled)
SESSION(restarted, read_restarted)
SESSION(deaf, read_deaf)
SESSION(orphans, orphaned)
SESSION(orphan_takes, taking_orphan)
SESSION(orphan_goes_on, unstoppable)
SESSION(poll_there, polled)
SESSION(group, whole_group)
SESSION(changes_there, output)
SESSION(foreign, another_terminal)
SESSION(stop_key, suspended)
SESSION(cont, cont_handled)
SESSION(size, new_size)

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"read", stops},     {"handled", handled}, {"restarted", restarted},  {"deaf", deaf},       {"orphan", orphans},
      {"poll", poll_there}, {"group", group},     {"output", changes_there}, {"foreign", foreign}, {"stop-key", stop_key}, {"cont", cont}, {"size", size}, {"orphan-takes", orphan_takes}, {"orphan-goes-on", orphan_goes_on}, {0},
  };
  return play(count, args, scenes);
}
