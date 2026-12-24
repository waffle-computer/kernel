/* A handler that doesn't come back, in a program with one thread. The build looks here for `fork()`. */
#include "../sockets/common.h"
#include "ends.h"
#include <signal.h>

int main(int count, char **args) {
  begin();
  tell_of(args[2], strcmp(args[1], "ppoll") == 0 ? in_ppoll : in_read);
  return 0;
}
