#!/bin/sh
# #2241 git remote URLs with embedded credentials. POSIX sh (busybox too), runs as root on the VM, never calls git.
#   sh git-remote-creds.sh check ROOT...   prints "CRED <config>" per offending file; exit 1 if any, 2 if nothing was checked
#   sh git-remote-creds.sh scrub ROOT...   rewrites url/pushurl to the credential-free form (same remote path), in place
#                                          (same inode, owner and mode), then re-checks. Deletes and fetches nothing.
# A URL is never printed: only the path of the config file.
mode=$1; shift
case "$mode" in check | scrub) ;; *) echo "usage: $0 check|scrub ROOT..." >&2; exit 2 ;; esac
# >>> cred-patterns
# http(s): any userinfo is a credential (a bare token is a userinfo too). Other schemes: only user:password.
KEY='^[[:space:]]*([Pp][Uu][Ss][Hh])?[Uu][Rr][Ll][[:space:]]*=[[:space:]]*"?'
HTTP='[Hh][Tt][Tt][Pp][Ss]?://'
OTHER='[A-Za-z][A-Za-z0-9+.-]*://'
BAD="($KEY($HTTP[^/\"[:space:]]*@|${OTHER}[^/@\"[:space:]]*:[^/\"[:space:]]*@)|^[[:space:]]*\[url \"($HTTP[^/\"]*@|${OTHER}[^/@\"]*:[^/\"]*@))"
# <<< cred-patterns
list=$(mktemp) || exit 2
trap 'rm -f "$list" "$list.new"' EXIT
for root in "$@"; do
  [ -d "$root" ] || continue
  find "$root" -maxdepth 8 \( -name node_modules -o -name objects \) -prune -o -type f -name config \
    \( -path '*/.git/config' -o -path '*/.git/modules/*' \) -print 2>/dev/null >> "$list"
done
total=$(wc -l < "$list")
[ "$total" -gt 0 ] || { echo "ERROR: no .git/config found under: $*" >&2; exit 2; }
bad=0
while IFS= read -r f; do
  grep -Eq "$BAD" "$f" || continue
  if [ "$mode" = scrub ]; then
    ( umask 077
      sed -E -e "s#($KEY$HTTP)[^/\"[:space:]]*@#\1#" -e "s#($KEY${OTHER}[^/:@\"[:space:]]*):[^/\"[:space:]]*@#\1@#" "$f" > "$list.new" ) \
      && cat "$list.new" > "$f"
    if grep -Eq "$BAD" "$f"; then echo "CRED $f (not rewritable)"; bad=$((bad + 1)); else echo "SCRUBBED $f"; fi
  else
    echo "CRED $f"; bad=$((bad + 1))
  fi
done < "$list"
echo "checked $total git config(s), $bad with embedded credentials"
[ "$bad" -eq 0 ]
