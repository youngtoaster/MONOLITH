#include "launch_command.hpp"
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <string_view>
#if defined(_WIN32)
#include <windows.h>
#include <shellapi.h>
#endif

int main() {
    using monolith::discord::make_native_launch_command;
    using monolith::discord::native_launch_marker;

    constexpr std::wstring_view path = L"C:\\Users\\Studio User\\M\u00f3nolith\\Monolith.EXE";
    const auto command = make_native_launch_command(path);
    assert(command && *command == L"\"C:\\Users\\Studio User\\M\u00f3nolith\\Monolith.EXE\" --discord-studio-join");

    // A foreign protocol command, relative executable, UNC path, device
    // path, quoted argument injection, and expansion cannot be registered.
    for (auto invalid : {L"monolith-studio://discord-join/", L"foreign://launch", L"Monolith.exe",
                         L"C:Monolith.exe", L"\\Monolith.exe", L"\\\\server\\share\\Monolith.exe",
                         L"\\\\?\\C:\\Monolith.exe", L"C:\\%TEMP%\\Monolith.exe",
                         L"C:\\Monolith.exe\" --foreign \"other.exe", L"C:\\Monolith.exe:other.exe",
                         L"C:\\Monolith.exe\nMore.exe", L"C:\\Monolith.cmd"}) {
        assert(!make_native_launch_command(invalid));
    }
    assert(!make_native_launch_command(std::wstring_view(L"C:\\Mono\0lith.exe", 17)));

#if defined(_WIN32)
    int argc = 0;
    auto argv = CommandLineToArgvW(command->c_str(), &argc);
    assert(argv && argc == 2);
    assert(std::wstring_view(argv[0]) == path);
    assert(std::wstring_view(argv[1]) == native_launch_marker);
    LocalFree(argv);
#endif
}
