/* Sockets with the calls that every file has: read, write, poll, fcntl and fstat, for datagrams and for streams. */
#include "common.h"
#include <signal.h>

static char some[64];
static ssize_t reads(int fd, size_t count) {
  memset(some, 0, sizeof some);
  return read(fd, some, count);
}
static int is_socket(int fd) {
  struct stat status;
  return fstat(fd, &status) == 0 && S_ISSOCK(status.st_mode);
}
/* An IPv6 socket that hears both families, and an IPv4 one that sends to it. */
static void records(void) {
  int server = socket_of(AF_INET6, SOCK_DGRAM), no = 0;
  must(setsockopt(server, IPPROTO_IPV6, IPV6_V6ONLY, &no, sizeof no), "setsockopt");
  struct address any = here_six(0);
  any.six.sin6_addr = in6addr_any;
  must(bind_to(server, any), "bind");
  must(fcntl(server, F_SETFL, O_NONBLOCK), "fcntl");
  int client = socket_of(AF_INET, SOCK_DGRAM);
  must(connect_to(client, here(port_of(name_of(server)))), "connect");
  printf("a socket: %d, nothing yet: %s, ", is_socket(server), answer(reads(server, sizeof some)));
  printf("%s\n", state_of(server));
  printf("write: %s, ", answer(write(client, "one record", 10)));
  printf("send: %s, ", answer(send(client, "second", 6, 0)));
  waits_for(server, POLLIN, PATIENCE_MS);
  printf("then %s\n", state_of(server));
  struct iovec into = {some, 3};
  struct msghdr message = {.msg_iov = &into, .msg_iovlen = 1};
  ssize_t count = recvmsg(server, &message, MSG_PEEK);
  printf("a look with room for three: %s %.3s, cut %d, ", answer(count), some, (message.msg_flags & MSG_TRUNC) != 0);
  message.msg_flags = 0;
  into.iov_len = sizeof some;
  count = recvmsg(server, &message, 0);
  printf("all of it: %s %.10s, cut %d\n", answer(count), some, (message.msg_flags & MSG_TRUNC) != 0);
  count = reads(server, 3);
  printf("read three: %s %s, ", answer(count), some);
  printf("the others are gone: %s\n", answer(reads(server, sizeof some)));
  printf("an empty record: %s, ", answer(send(client, "", 0, 0)));
  waits_for(server, POLLIN, PATIENCE_MS);
  printf("%s, ", state_of(server));
  printf("read: %s, ", answer(reads(server, sizeof some)));
  printf("then %s\n", answer(reads(server, sizeof some)));
}
/* Two processes with one socket have one queue. */
static void shared(void) {
  int server = socket_of(AF_INET, SOCK_DGRAM), client = socket_of(AF_INET, SOCK_DGRAM);
  must(bind_to(server, here(0)), "bind");
  int port = port_of(name_of(server));
  must(connect_to(client, name_of(server)), "connect");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    printf("the same port: %d, a socket: %d, ", port_of(name_of(server)) == port, is_socket(server));
    ssize_t count = reads(server, sizeof some);
    printf("the child has: %s %s\n", answer(count), some);
    fflush(stdout);
    must(write(client, "to the parent", 13), "write");
    _exit(0);
  }
  must(write(client, "to the child", 12), "write");
  puts(end_of(child));
  ssize_t count = reads(server, sizeof some);
  printf("the parent has: %s %s\n", answer(count), some);
}
static void stream(const char *kind) {
  int ends[2];
  connection(kind, ends);
  must(fcntl(ends[0], F_SETFL, O_NONBLOCK), "fcntl");
  printf("%s: a socket: %d, does it wait: %d, ", kind, is_socket(ends[0]), (fcntl(ends[0], F_GETFL) & O_NONBLOCK) == 0);
  printf("read: %s, seek: ", answer(reads(ends[0], 8)));
  printf("%s, ", answer(lseek(ends[0], 0, SEEK_CUR)));
  must(fcntl(ends[0], F_SETFL, 0), "fcntl");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    rest(AT_REST_MS);
    must(write(ends[1], "from a child", 12), "write");
    _exit(0);
  }
  int events = waits_for(ends[0], POLLIN, PATIENCE_MS);
  ssize_t count = reads(ends[0], sizeof some);
  printf("a write wakes a poll: %d, read: %s %s, ", (events & POLLIN) != 0, answer(count), some);
  puts(end_of(child));
}

int main(int count, char **args) {
  begin();
  const char *scene = args[1];
  if (strcmp(scene, "records") == 0) records();
  if (strcmp(scene, "shared") == 0) shared();
  if (strcmp(scene, "stream") == 0) stream(args[2]);
  return 0;
}
