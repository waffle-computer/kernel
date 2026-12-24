/* One thread closes a descriptor while another one uses its socket. The call keeps the socket, as on Linux. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>

enum { MUCH = 4 * KIB * KIB };
static unsigned char bytes[MUCH];
static char some[8];
static int ends[2], server;
static atomic_int begins;
static _Atomic long result;
static atomic_int error;

static void *receives(void *arg) {
  begins = 1;
  result = recv(ends[0], some, 8, MSG_WAITALL);
  error = errno;
  return NULL;
}
static void *accepts(void *arg) {
  begins = 1;
  result = accept(server, NULL, NULL);
  error = errno;
  return NULL;
}
static void *sends(void *arg) {
  result = send(ends[0], bytes, MUCH, 0);
  error = errno;
  return NULL;
}
static pthread_t start(void *(*work)(void *)) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, work, NULL) != 0) give_up("pthread_create");
  return thread;
}
static const char *came(pthread_t thread) {
  pthread_join(thread, NULL);
  errno = error;
  return answer(result);
}
static void begun(void) {
  while (!begins) rest(1);
  rest(AT_REST_MS);
}

/* Waits until the thread has taken the first half. Then it is in its call. */
static void takes_half(void) {
  char look;
  for (int64_t end = now_ms() + PATIENCE_MS; recv(ends[0], &look, 1, MSG_PEEK | MSG_DONTWAIT) > 0; rest(1))
    if (now_ms() > end) give_up("the first half");
}

/*
 * The other end sends the first half before. When the thread has taken that, it is in its call.
 * With a copy the thread's socket has another descriptor, and without one the call alone has it.
 */
static void receiving(int has_copy) {
  connection("unix", ends);
  int copy = has_copy ? must(dup(ends[0]), "dup") : -1;
  send_all(ends[1], "half", 4);
  pthread_t thread = start(receives);
  takes_half();
  close(ends[0]);
  printf("closed: %s, ", answer(recv(ends[0], some, 1, 0)));
  send_all(ends[1], "more", 4);
  const char *count = came(thread);
  printf("the call has all: %s %.8s, ", count, some);
  if (has_copy) {
    tell(ends[1], 'x');
    printf("the copy goes on: %c\n", hear(copy));
    return;
  }
  printf("then the peer hears the end: %d, write: %s\n", hear(ends[1]) == 0, answer(write(ends[1], "x", 1)));
}
/* Nothing tells that a thread is in `accept`. One that came too late finds no listener, so there are three tries. */
static void accepting(void) {
  int client = -1;
  struct address to;
  for (int time = 0; time < 3 && client < 0; time++) {
    server = listening(here(0), 4);
    to = name_of(server);
    begins = 0;
    pthread_t thread = start(accepts);
    begun();
    close(server);
    client = connected(to);
    pthread_join(thread, NULL);
  }
  must(client, "connect");
  printf("the call takes a connection: %d, ", result >= 0);
  tell(client, 'x');
  printf("which works: %c, ", hear(result));
  printf("then nobody listens: %s\n", connected(to) < 0 ? error_name(errno) : "connected");
}
/* The peer has heard the first bytes, so the send is on its way. */
static void sending(const char *kind) {
  connection(kind, ends);
  fill(bytes, 0, MUCH);
  pthread_t thread = start(sends);
  static unsigned char first[KIB];
  must(recv(ends[1], first, sizeof first, MSG_WAITALL), "recv");
  close(ends[0]);
  size_t got = drain(ends[1], sizeof first);
  int is_end = errno == 0;
  printf("%s: the peer has all: %d, then the end: %d, ", kind, got == MUCH - sizeof first, is_end);
  printf("the call sent: %s\n", came(thread));
}

/* The thread has taken the first half, so it waits for more when the way in is shut. */
static void shut_to_read(const char *kind) {
  connection(kind, ends);
  send_all(ends[1], "half", 4);
  pthread_t thread = start(receives);
  takes_half();
  must(shutdown(ends[0], SHUT_RD), "shutdown");
  printf("%s: the call ends with what it had: %s %.8s, ", kind, came(thread), some);
  printf("then: %s\n", answer(recv(ends[0], some, 1, 0)));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "copy") == 0) receiving(1);
  if (strcmp(scene, "last") == 0) receiving(0);
  if (strcmp(scene, "accept") == 0) accepting();
  if (strcmp(scene, "send") == 0) sending(args[2]);
  if (strcmp(scene, "shut") == 0) shut_to_read(args[2]);
  return 0;
}
