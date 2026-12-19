// A shape-only check for immediate feedback; the adapter verifies every field.
export function looksLikeLanPairingCode(code: string): boolean {
  return code.length <= 128 &&
    /^ML1\|(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}\|[A-Za-z0-9_-]{43}\|[A-Za-z0-9_-]{43}$/.test(code);
}
