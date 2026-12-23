/*
 * A program whose parent sends it signals when it asks. It is the parent, because docs/host-abi.md lets a program signal
 * only itself and those that it started.
 *
 * Nobody can see from outside whether a call already waits. So a signal that shall come during one is sent again and
 * again, until the program has said that it is `enough`. A single one could come before the call, and then never again.
 */
#include "common.h"

enum { AFTER_MS = 20, OFTEN_MS = 5, IN_A_ROW = 5 };
enum order { ONCE = 1, WITH_BYTE, OFTEN, ENOUGH, HANDLED };
struct request {
  enum order order;
  int signal;
};
static int orders[2], answers[2];
/* The byte of `WITH_BYTE` comes here, once the handler has run for the last signal before it. */
static int bytes[2];

static void please(enum order order, int signal) {
  struct request request = {order, signal};
  write(orders[1], &request, sizeof request);
}
static void enough(void) {
  please(ENOUGH, 0);
  hear(answers[0]);
}
/* For a handler during `WITH_BYTE`. */
static void say_handled(void) { please(HANDLED, 0); }

static int hears(enum order wanted) {
  struct request request;
  return read(orders[0], &request, sizeof request) == sizeof request && request.order == wanted;
}
static void send_until_enough(pid_t child, int signal) {
  while (!comes(orders[0], OFTEN_MS)) send_to(child, signal);
  if (hears(ENOUGH)) tell(answers[1], 'e');
}
/* Each signal has run its handler before the next one comes, and the byte comes last. */
static void send_and_wait(pid_t child, int signal) {
  for (int at = 1; at < IN_A_ROW; at++) {
    if (!hears(HANDLED)) return;
    rest(OFTEN_MS);
    send_to(child, signal);
  }
  if (hears(HANDLED)) tell(bytes[1], 'x');
}
static void serve(pid_t child) {
  struct request request;
  while (read(orders[0], &request, sizeof request) == sizeof request) {
    rest(AFTER_MS);
    send_to(child, request.signal);
    if (request.order == WITH_BYTE) send_and_wait(child, request.signal);
    if (request.order == OFTEN) send_until_enough(child, request.signal);
  }
}
/* From here on the program runs in a child. */
static void begin_sender(void) {
  begin();
  pipe(orders);
  pipe(answers);
  pipe(bytes);
  pid_t child = checked(fork());
  if (child != 0) {
    close(orders[1]);
    serve(child);
    puts(news_of(child));
    exit(0);
  }
  close(orders[0]);
}
