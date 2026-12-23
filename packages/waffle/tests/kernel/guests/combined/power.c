/* Saves the files and ends the system, for tests: power reboot|halt|poweroff. It prints why when that is refused. */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/reboot.h>
#include <unistd.h>

int main(int argc, char **argv) {
  const char *how = argc > 1 ? argv[1] : "";
  int command = strcmp(how, "reboot") == 0 ? RB_AUTOBOOT : strcmp(how, "halt") == 0 ? RB_HALT_SYSTEM : RB_POWER_OFF;
  sync();
  reboot(command);
  printf("refused: %s\n", strerror(errno));
  return 1;
}
