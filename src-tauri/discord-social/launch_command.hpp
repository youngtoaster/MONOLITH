#pragma once

#include <optional>
#include <string>
#include <string_view>

namespace monolith::discord {

// A marker, not proof of an invite. The actual secret can arrive only via the
// SDK callback and still requires a separate user confirmation in MONOLITH.
inline constexpr std::wstring_view native_launch_marker = L"--discord-studio-join";

inline constexpr wchar_t ascii_lower(wchar_t value) noexcept {
    return value >= L'A' && value <= L'Z' ? value + (L'a' - L'A') : value;
}

inline std::optional<std::wstring> make_native_launch_command(std::wstring_view executable) {
    // Accept only a local drive-rooted .exe. Never reinterpret a URI, device
    // path, UNC path, relative path, shell expansion, or alternate data stream.
    if (executable.size() < 8 || executable.size() + native_launch_marker.size() + 3 >= 32767 ||
        ascii_lower(executable[0]) < L'a' || ascii_lower(executable[0]) > L'z' ||
        executable[1] != L':' || executable[2] != L'\\') return std::nullopt;
    const auto suffix = executable.substr(executable.size() - 4);
    if (suffix[0] != L'.' || ascii_lower(suffix[1]) != L'e' ||
        ascii_lower(suffix[2]) != L'x' || ascii_lower(suffix[3]) != L'e') return std::nullopt;
    for (wchar_t value : executable.substr(3)) {
        if (value < L' ' || value == 0x7f || std::wstring_view(L"\"%:/<>|*?").find(value) != std::wstring_view::npos)
            return std::nullopt;
    }
    std::wstring command(L"\"");
    command.append(executable);
    command.append(L"\" ");
    command.append(native_launch_marker);
    return command;
}
}
