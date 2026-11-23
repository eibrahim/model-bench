#!/bin/sh
# Fable stand-in that records its pid and sleeps, for the SIGTERM test.
echo $$ >> "$SLEEP_FABLE_PID" # append: every Fable the batch starts is recorded
exec sleep 300
