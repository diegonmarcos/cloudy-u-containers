# #2107 a feed whose calendar ended before today is not imported: MOTIS then answers "no data" for it, never stale times.
# feed_end ZIP: the last service day (YYYYMMDD) of calendar.txt and of calendar_dates.txt's added days, empty when unreadable.
feed_end() {
  for f in calendar.txt:end_date calendar_dates.txt:date; do
    unzip -p "$1" "${f%:*}" 2>/dev/null | awk -F, -v col="${f#*:}" '
      NR == 1 { for (i = 1; i <= NF; i++) { h = $i; gsub(/[^a-z_]/, "", h); if (h == col) c = i; if (h == "exception_type") e = i }; next }
      c { v = $c; gsub(/[^0-9]/, "", v); if (v == "") next; if (e) { t = $e; gsub(/[^0-9]/, "", t); if (t != "1") next }; print v }'
  done | sort -n | tail -n 1
}
# feed_live ZIP TODAY: true while the feed has a service day on or after TODAY.
feed_live() {
  end=$(feed_end "$1")
  [ -n "$end" ] && [ "$end" -ge "$2" ]
}
