#include <iostream>
#include <stdexcept>
#include <unistd.h>

int main(int argc, char **) {
  if (getpid() <= 0) return 1;
#ifdef __cpp_exceptions
  if (argc > 1) throw std::runtime_error("uncaught");
  try {
    throw std::runtime_error("caught");
  } catch (const std::runtime_error &error) {
    std::cout << error.what() << '\n';
  }
#else
  std::cout << "noeh\n";
#endif
}
