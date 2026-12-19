#pragma once
#include <string_view>

namespace monolith::discord {
constexpr bool opaque_char(char value) {
    return (value >= 'A' && value <= 'Z') || (value >= 'a' && value <= 'z')
        || (value >= '0' && value <= '9') || value == '-' || value == '_';
}
constexpr bool opaque(std::string_view value, std::size_t len) {
    if (value.size() != len) return false;
    for (auto c : value) if (!opaque_char(c)) return false;
    return true;
}
constexpr bool join_ticket(std::string_view value) {
    return value.starts_with("dj1.") && opaque(value.substr(4), 32);
}
// An opaque public party identifier must be distinct from the guest ticket.
constexpr bool party_id(std::string_view value) {
    return value.starts_with("mp1.") && opaque(value.substr(4), 32);
}
}
