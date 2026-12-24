/* A second thread uses a number after the first one put something else there, or while it does. */
#include "helper.h"
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <termios.h>

static int number, other;
static char word;

static void writes_word(void) { say("the other thread writes", write(number, &word, 1)); }
/* The first write after the change is where the new file is, and as it was opened. */
static void first_write(void) {
  make("a", "aaaa");
  make("b", "bbbb");
  number = need(open("a", O_WRONLY), "a");
  other = need(open("b", O_WRONLY), "b");
  int appends = need(open("b", O_WRONLY | O_APPEND), "b");
  begin_helper();
  word = '1';
  let(writes_word);
  lseek(other, 2, SEEK_SET);
  dup2(other, number);
  word = '2';
  let(writes_word);
  dup2(appends, number);
  word = '3';
  let(writes_word);
  printf("a: %s\n", text_of("a"));
  printf("b: %s\n", text_of("b"));
  close(number);
  let(writes_word);
  end_helper();
}

static int terminal_number(int fd) {
  int index = -1;
  return ioctl(fd, TIOCGPTN, &index) == 0 ? index : -errno;
}
static int answer;
static void asks_terminal(void) { answer = terminal_number(number); }
static void terminals(void) {
  int first = need(open("/dev/ptmx", O_RDWR | O_NOCTTY), "/dev/ptmx");
  int second = need(open("/dev/ptmx", O_RDWR | O_NOCTTY), "/dev/ptmx");
  int first_name = terminal_number(first), second_name = terminal_number(second);
  number = dup(first);
  begin_helper();
  let(asks_terminal);
  printf("two terminals %d, the other thread sees the first: %d\n", first_name != second_name, answer == first_name);
  dup2(second, number);
  let(asks_terminal);
  printf("after dup2 the second: %d\n", answer == second_name);
  close(number);
  let(asks_terminal);
  printf("after close: %s\n", error_name(-answer));
  end_helper();
}

static int made[2];
static void makes_sockets(void) { need(socketpair(AF_UNIX, SOCK_STREAM, 0, made), "socketpair"); }
static void sends(void) { say("the other thread sends", send(number, &word, 1, MSG_NOSIGNAL)); }
static void sockets(void) {
  int first[2], second[2];
  begin_helper();
  let(makes_sockets);
  memcpy(first, made, sizeof made);
  tell(first[0], 'h');
  printf("a socket of the other thread works here: %c\n", hear(first[1]));
  makes_sockets();
  memcpy(second, made, sizeof made);
  number = dup(first[0]);
  word = '1';
  let(sends);
  printf("the first gets %c\n", hear(first[1]));
  dup2(second[0], number);
  word = '2';
  let(sends);
  printf("the second gets %c, the first nothing: %d\n", hear(second[1]), !comes(first[1], 0));
  close(number);
  let(sends);
  end_helper();
}

/*
 * A call that waits stays with what was there when it began. Nobody can see from outside that it has begun, so a round
 * in which the change was faster is played again. Where the call follows the change, no round is right.
 */
enum { ATTEMPTS = 5 };
static int succeeds(int (*attempt)(void)) {
  int is_kept = 0;
  for (int each = 0; each < ATTEMPTS && !is_kept; each++) is_kept = attempt();
  return is_kept;
}
static void stays(const char *what, int (*attempt)(void)) {
  printf("%s stays with the old one: %d\n", what, succeeds(attempt));
}
static uint64_t got;
static void reads_event(void) {
  if (read(number, &got, sizeof got) != sizeof got) got = 0;
}
static int attempt_read(void) {
  int first = need(eventfd(0, 0), "eventfd"), second = need(eventfd(777, 0), "eventfd");
  uint64_t value = 42;
  number = need(dup2(first, 40), "dup2");
  ask(reads_event);
  rest(AT_REST_MS);
  dup2(second, number);
  int is_waiting = !is_done(AT_REST_MS);
  write(first, &value, sizeof value);
  await_done();
  close(first);
  other = second;
  return is_waiting && got == 42;
}
static void waiting_read(void) {
  uint64_t value = 5;
  begin_helper();
  stays("a read of an eventfd", attempt_read);
  let(reads_event);
  printf("the next read gets %d\n", (int)got);
  write(number, &value, sizeof value);
  value = 0;
  read(other, &value, sizeof value);
  printf("a write goes to the new one, once: %d\n", (int)value);
  end_helper();
}

static int first_pipe[2], second_pipe[2];
static void two_pipes(void) {
  need(pipe(first_pipe), "pipe");
  need(pipe(second_pipe), "pipe");
  number = need(dup2(first_pipe[0], 40), "dup2");
}
/*
 * Something comes for the new one, and then for the old one. Only that may end the wait. The waits have no limit of
 * their own, so when nobody wakes them, `await_done` says it.
 */
static int only_the_old_wakes(void) {
  tell(second_pipe[1], '2');
  int is_waiting = !is_done(AT_REST_MS);
  tell(first_pipe[1], '1');
  await_done();
  return is_waiting;
}
static void polls(void) {
  struct pollfd wait = {number, POLLIN, 0};
  answer = poll(&wait, 1, -1);
}
static int attempt_poll(void) {
  two_pipes();
  ask(polls);
  rest(AT_REST_MS);
  dup2(second_pipe[0], number);
  return only_the_old_wakes() && answer == 1;
}
/* It sleeps at the old pipe. Once awake it looks at what the number has then, as on Linux, so it finds the byte of the new one. */
static void waiting_poll(void) {
  begin_helper();
  printf("only the old pipe wakes poll: %d\n", succeeds(attempt_poll));
  printf("the number has the new pipe: %c\n", hear(number));
  end_helper();
}

static int epoll;
static struct epoll_event event;
static void waits_epoll(void) {
  event = (struct epoll_event){0};
  answer = epoll_wait(epoll, &event, 1, -1);
}
static int control(int how, int data) {
  struct epoll_event about = {.events = EPOLLIN, .data.u32 = data};
  return epoll_ctl(epoll, how, number, &about);
}
/* It knows the file and not the number, as long as somebody still has the file open. */
static void epoll_member(void) {
  begin_helper();
  two_pipes();
  epoll = need(epoll_create1(0), "epoll_create1");
  need(control(EPOLL_CTL_ADD, 1), "epoll_ctl");
  ask(waits_epoll);
  rest(AT_REST_MS);
  dup2(second_pipe[0], number);
  printf("a byte for the new pipe doesn't wake it: %d\n", only_the_old_wakes());
  printf("one for the old pipe does: %d, for %d\n", answer, (int)event.data.u32);
  hear(first_pipe[0]);
  say("a change for the number", control(EPOLL_CTL_MOD, 2));
  say("its removal", control(EPOLL_CTL_DEL, 0));
  say("adding it", control(EPOLL_CTL_ADD, 3));
  let(waits_epoll);
  printf("then the new pipe is there: %d, for %d\n", answer, (int)event.data.u32);
  end_helper();
}
static int attempt_epoll(void) {
  two_pipes();
  int old = need(epoll_create1(0), "epoll_create1"), new = need(epoll_create1(0), "epoll_create1");
  epoll = old;
  control(EPOLL_CTL_ADD, 1);
  epoll = new;
  number = second_pipe[0];
  control(EPOLL_CTL_ADD, 2);
  epoll = need(dup2(old, 41), "dup2");
  ask(waits_epoll);
  rest(AT_REST_MS);
  dup2(new, epoll);
  return only_the_old_wakes() && answer == 1 && event.data.u32 == 1;
}
static void epoll_itself(void) {
  begin_helper();
  stays("epoll_wait", attempt_epoll);
  let(waits_epoll);
  printf("the next wait asks the new one: %d, for %d\n", answer, (int)event.data.u32);
  end_helper();
}

/* A folder of O_PATH that the first thread opened. */
static void uses_folder(void) {
  char target[16] = {0};
  int inner = openat(number, "inner", O_RDONLY);
  printf("the other thread opens in the folder: %s\n", inner < 0 ? error_name(errno) : rest_of(inner));
  say("and makes a folder there", mkdirat(number, "new", 0755));
  say("the link", readlinkat(other, "", target, sizeof target - 1));
  printf("it leads to %s\n", target);
}
static void path_only(void) {
  need(mkdir("folder", 0755), "folder");
  make("folder/inner", "inner");
  need(symlink("target", "link"), "link");
  begin_helper();
  number = need(open("folder", O_PATH | O_DIRECTORY), "folder");
  other = need(open("link", O_PATH | O_NOFOLLOW), "link");
  let(uses_folder);
  end_helper();
}

static const struct scene SCENES[] = {
    {"first-write", first_write},   {"terminals", terminals},       {"sockets", sockets},
    {"waiting-read", waiting_read}, {"waiting-poll", waiting_poll}, {"epoll-member", epoll_member},
    {"epoll-itself", epoll_itself}, {"path-only", path_only},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
