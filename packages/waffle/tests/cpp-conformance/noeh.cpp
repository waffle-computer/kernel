#include <iostream>
#include <string>

#ifdef __cpp_exceptions
#error expected -fno-exceptions
#endif

int main(int argc, char **argv) {
  std::cout << std::string(argv[argc - 1]) << '\n';
}
