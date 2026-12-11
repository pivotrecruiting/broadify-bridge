// The program FrameBus writer against the reader, on shared memory of a
// name of its own (never the helper's). A name that is still held: POSIX
// takes it over with a fresh segment, Windows refuses it (audit CTRL-V8).
// A closed writer frees the name for the next open (output stop, start).
#include "framebus_reader.h"
#include "framebus_writer.h"

#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <random>
#include <sstream>
#include <string>
#include <vector>

namespace {

[[noreturn]] void fail(const char *message) {
  std::cerr << "framebus_writer_test failed: " << message << std::endl;
  std::exit(1);
}

// Short enough for macOS (31 characters for a shared memory name).
std::string uniqueName() {
  std::random_device random;
  std::ostringstream name;
  name << "bfy-fbw-test-" << std::hex << random();
  return name.str();
}

uint32_t readerWidth(const std::string &name) {
  framebus_reader_t *reader = framebus_reader_open(name.c_str());
  if (reader == nullptr) {
    return 0u;
  }
  uint32_t width = 0u;
  uint32_t height = 0u;
  uint32_t fps = 0u;
  (void)framebus_reader_get_info(reader, &width, &height, &fps);
  framebus_reader_close(reader);
  return width;
}

}  // namespace

int main() {
  const std::string name = uniqueName();
  if (readerWidth(name) != 0u) {
    fail("the test segment exists before the first open");
  }
  framebus_writer_t *first = framebus_writer_open(name.c_str(), 8u, 4u, 30u, 3u);
  if (first == nullptr || readerWidth(name) != 8u) {
    fail("the first open did not create the segment");
  }
  const std::vector<uint8_t> frame(8u * 4u * 4u, 0x7fu);
  if (framebus_writer_write_rgba(first, frame.data(), frame.size(), 1u) != 0) {
    fail("the first writer could not write");
  }

  // Smaller than the held segment: its view fits the held mapping, so on
  // Windows only the existing-mapping check refuses it (a larger view would
  // fail in MapViewOfFile anyway).
  framebus_writer_t *second = framebus_writer_open(name.c_str(), 4u, 4u, 30u, 3u);
#if defined(_WIN32)
  if (second != nullptr) {
    fail("Windows: a held mapping of the name was opened again");
  }
  if (readerWidth(name) != 8u) {
    fail("Windows: the refused open changed the held segment");
  }
#else
  if (second == nullptr || readerWidth(name) != 4u) {
    fail("POSIX: the name was not taken over by a fresh segment");
  }
  framebus_writer_close(second);
#endif
  framebus_writer_close(first);
  if (readerWidth(name) != 0u) {
    fail("the segment outlived its writers");
  }

  // Output stop then start: the name is free again.
  framebus_writer_t *again = framebus_writer_open(name.c_str(), 8u, 4u, 30u, 3u);
  if (again == nullptr || readerWidth(name) != 8u) {
    fail("a closed writer's name could not be opened again");
  }
  framebus_writer_close(again);
  std::cout << "framebus_writer_test passed" << std::endl;
  return 0;
}
