#!/bin/sh
# Stand-in coder for worker tests: writes a file, prints the Claude fixture log (or FAKE_CODER_LOG); FAKE_SLEEP makes it hang.
cat > /dev/null
[ -n "$FAKE_CODER_STDERR" ] && printf '%s\n' "$FAKE_CODER_STDERR" >&2
if [ -n "$FAKE_SLEEP" ]; then
  sleep 30 &
  echo "$$ $!" > "$FAKE_PIDFILE"
  wait
fi
echo made > new-file.txt
cat "${FAKE_CODER_LOG:-$(dirname "$0")/claude-stream.jsonl}"
