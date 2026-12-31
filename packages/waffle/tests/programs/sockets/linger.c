/* One end of a connection closes with SO_LINGER on and no time. For TCP that is a reset, and for a unix socket it is nothing. */
#include "common.h"
#include <signal.h>

int main(int count, char **args) {
  begin();
  const char *kind = args[1];
  int ends[2];
  connection(kind, ends);
  struct linger now = {1, 0}, read_back = {0};
  socklen_t length = sizeof read_back;
  must(setsockopt(ends[0], SOL_SOCKET, SO_LINGER, &now, sizeof now), "setsockopt");
  must(getsockopt(ends[0], SOL_SOCKET, SO_LINGER, &read_back, &length), "getsockopt");
  printf("%s: SO_LINGER: %d %d\n", kind, read_back.l_onoff, read_back.l_linger);
  send_all(ends[0], "abc", 3);
  if (count > 2) tell(ends[1], 'x');
  close(ends[0]);

  char some[8] = "";
  waits_for(ends[1], POLLHUP, PATIENCE_MS);
  printf("closed: %s, ", state_of(ends[1]));
  printf("read %s %s\n", answer(recv(ends[1], some, sizeof some, 0)), some);
  printf("then: %s, ", state_of(ends[1]));
  printf("read %s, ", answer(recv(ends[1], some, sizeof some, 0)));
  printf("%s\n", answer(recv(ends[1], some, sizeof some, 0)));
  return 0;
}
