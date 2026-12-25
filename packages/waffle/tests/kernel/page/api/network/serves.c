/* A server for one connection: `serves PORT` sends everything back that it gets, and ends with it. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
  char bytes[4096];
  if (argc != 2) return 2;
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((unsigned short)atoi(argv[1]))};
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int listener = socket(AF_INET, SOCK_STREAM, 0);
  if (bind(listener, (struct sockaddr *)&at, sizeof at) || listen(listener, 4)) return 1;
  int peer = accept(listener, NULL, NULL);
  if (peer < 0) return 1;
  ssize_t count;
  while ((count = read(peer, bytes, sizeof bytes)) > 0)
    if (write(peer, bytes, (size_t)count) != count) return 1;
  return count < 0;
}
