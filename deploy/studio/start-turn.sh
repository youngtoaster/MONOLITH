#!/bin/sh
set -eu
umask 077
secret="$(cat /run/secrets/studio_turn_secret)"
case "$secret" in ''|*[!A-Fa-f0-9]*) echo "TURN secret must be hex." >&2; exit 1;; esac
[ "${#secret}" -eq 64 ] || { echo "Use a 32-byte random hex TURN secret." >&2; exit 1; }
case "$TURN_DOMAIN" in ''|*[!A-Za-z0-9.-]*) echo "Invalid TURN hostname." >&2; exit 1;; esac
case "$TURN_LOCAL_IPV4" in ''|*[!0-9.]*) echo "Invalid TURN local IPv4." >&2; exit 1;; esac
case "$TURN_EXTERNAL_MAPPING" in ''|*[!0-9./]*) echo "Invalid TURN public/local mapping." >&2; exit 1;; esac
cp /etc/monolith/turnserver.conf /run/monolith/turnserver.conf
{
  printf '\nrealm=%s\nlistening-ip=%s\nrelay-ip=%s\nexternal-ip=%s\nstatic-auth-secret=%s\n' \
    "$TURN_DOMAIN" "$TURN_LOCAL_IPV4" "$TURN_LOCAL_IPV4" "$TURN_EXTERNAL_MAPPING" "$secret"
} >>/run/monolith/turnserver.conf
unset secret
exec /usr/bin/turnserver -c /run/monolith/turnserver.conf
