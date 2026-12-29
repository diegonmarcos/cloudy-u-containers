#!/bin/sh
# fetch-tarball.sh <out> <url>... — download a build dependency (#2418): the URLs are tried in order, each with
# retries, and a file is kept only when it is a whole gzip stream, so a truncated download fails HERE with its
# reason and never at tar. What the archive holds is still checked file by file (sha256) by the caller.
set -eu
out=${1:?out}; shift
[ "$#" -gt 0 ] || { echo "fetch-tarball: no URL" >&2; exit 2; }
for url in "$@"; do
  [ -n "$url" ] || continue
  if ! curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors --connect-timeout 20 --max-time 120 -o "$out" "$url"; then
    echo "fetch-tarball: download failed: $url" >&2
  elif ! gzip -t "$out" 2>/dev/null; then
    echo "fetch-tarball: integrity check failed (truncated or not gzip, $(wc -c < "$out" | tr -d ' ') bytes): $url" >&2
  else
    echo "fetch-tarball: ok, $(wc -c < "$out" | tr -d ' ') bytes from $url"; exit 0
  fi
done
echo "fetch-tarball: no URL gave a whole archive; nothing extracted" >&2
rm -f -- "${out:?}"
exit 1
