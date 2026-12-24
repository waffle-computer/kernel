/*
 * A handler runs while a call on a socket waits. Without SA_RESTART the call ends with EINTR, with it the call goes on.
 * The parent sends the signals, because docs/host-abi.md lets a program signal only itself and those that it started.
 */
#include "common.h"
#include <signal.h>

enum { IN_A_ROW = 5, OFTEN_MS = 5 };
static int line[2], ends[2], server, client;
static unsigned char some[64 * KIB];

static void on_signal(int signal) { write(line[1], "h", 1); }

/* What waits, what it needs before, and what ends it. */
struct call {
  const char *name;
  void (*prepare)(void);
  long (*wait)(void);
  void (*finish)(void);
};
static void make_server(void) { server = listening(here(0), 1); }
static void make_pair(void) { connection("unix", ends); }
static void make_tcp(void) { connection("tcp", ends); }
static void make_timed(void) {
  make_pair();
  set_time(ends[0], SO_RCVTIMEO, 1000 * MS_US);
}
static void make_full(void) {
  make_pair();
  fill_up(ends[0], 0);
}
static void make_full_queue(void) {
  server = listening(nowhere("restarts", 8), 0);
  must(connected(nowhere("restarts", 8)), "connect");
  client = socket_of(AF_UNIX, SOCK_STREAM);
}
static void make_datagram(void) {
  server = socket_of(AF_INET, SOCK_DGRAM);
  must(bind_to(server, here(0)), "bind");
}
static long call_accept(void) { return accept(server, NULL, NULL) < 0 ? -1 : 1; }
static long call_receive(void) { return recv(ends[0], some, 8, 0); }
static long call_all(void) { return recv(ends[0], some, 3, MSG_WAITALL); }
static long call_send(void) { return send(ends[0], some, 1, 0); }
static long call_connect(void) { return connect_to(client, nowhere("restarts", 8)); }
/* A datagram that nobody wants to keep: it has no room at all. */
static long call_empty(void) { return recv(server, some, 0, 0); }
static void end_accept(void) { must(connected(name_of(server)), "connect"); }
static void end_receive(void) { send_all(ends[1], "abc", 3); }
static void end_send(void) { while (recv(ends[1], some, sizeof some, MSG_DONTWAIT) > 0) continue; }
static void end_connect(void) { must(accept(server, NULL, NULL), "accept"); }
static void end_empty(void) {
  struct address to = name_of(server);
  must(sendto(socket_of(AF_INET, SOCK_DGRAM), "abc", 3, 0, &to.any, to.length), "sendto");
}
static const struct call calls[] = {
    {"accept", make_server, call_accept, end_accept},   {"receive", make_pair, call_receive, end_receive},
    {"receive-tcp", make_tcp, call_receive, end_receive}, {"receive-all", make_pair, call_all, end_receive},
    {"receive-timed", make_timed, call_receive, end_receive}, {"send", make_full, call_send, end_send},
    {"connect", make_full_queue, call_connect, end_connect}, {"empty", make_datagram, call_empty, end_empty},
};

static void wait_in(const struct call *call, int flags) {
  struct sigaction action = {.sa_handler = on_signal, .sa_flags = flags};
  sigemptyset(&action.sa_mask);
  sigaction(SIGUSR1, &action, NULL);
  tell(line[1], 'b');
  long result = call->wait();
  printf("%s\n", answer(result));
  fflush(stdout);
  signal(SIGUSR1, SIG_IGN);
  tell(line[1], 'e');
  _exit(0);
}
/* Each signal has run its handler before the next one comes. Answers 0 when the call has ended. */
static int handled(pid_t child) {
  send_to(child, SIGUSR1);
  return hear(line[0]) == 'h';
}
static void interrupts(const struct call *call, int flags) {
  must(pipe(line), "pipe");
  call->prepare();
  printf("%s: ", call->name);
  fflush(stdout);
  pid_t child = must(fork(), "fork");
  if (child == 0) wait_in(call, flags);
  close(line[1]);
  hear(line[0]);
  rest(AT_REST_MS);
  int goes_on = 1;
  if (flags == 0) {
    /* A handler that runs before the wait begins doesn't end it. */
    while (handled(child)) rest(OFTEN_MS);
    end_of(child);
    return;
  }
  for (int at = 0; at < IN_A_ROW && goes_on; at++) {
    goes_on = handled(child);
    rest(OFTEN_MS);
  }
  if (goes_on && !comes(line[0], AT_REST_MS)) {
    printf("it goes on, then ");
    fflush(stdout);
    call->finish();
  }
  end_of(child);
}

int main(int count, char **args) {
  begin();
  int flags = strcmp(args[1], "goes-on") == 0 ? SA_RESTART : 0;
  for (size_t at = 0; at < sizeof calls / sizeof *calls; at++)
    if (strcmp(calls[at].name, args[2]) == 0) interrupts(&calls[at], flags);
  return 0;
}
