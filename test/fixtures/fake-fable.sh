#!/bin/sh
# Stand-in Fable for run tests: reads the worker command from the prompt, makes a worktree on branch t,
# runs two worker passes with the fake coder, writes detached review logs the way ec-implement's unattended path does,
# commits, and reports. FAKE_FABLE_MODE=void: the review falls back to the claude driver and Fable ends on a usage limit.
set -e
cmd=$(sed -n 's/.*dispatch exactly this command: //p')
wt="$(dirname "$PWD")/wt"
git worktree add -q -b t "$wt"
cd "$wt"
$cmd --kind implement < /dev/null > /dev/null
L="$BENCH_REVIEW_CACHE/repo-reviews"; mkdir -p "$L"
review() { # <round> <outcome> <header>
  printf 'cd "%s" || exit 1\n' "$wt" > "$L/T0-r$1.sh"
  echo "review running $(date +%H:%M:%S)" > "$L/T0-r$1.log"
  sleep 1
  printf '%s\nREVIEW_IDENTITY repository=%s worktree=%s base=b head=h\n%s\n\n- [P2] x\n' "$2" "$wt" "$wt" "$3" >> "$L/T0-r$1.log"
}
if [ "$FAKE_FABLE_MODE" = review-quota ]; then # codex-review's UNREVIEWED block: body, then the stderr tail
  review 1 'UNREVIEWED (exit 2)' '# Codex Review'
  printf '===== stderr =====\n%s\n%s\n' \
    'codex-account: quota exhausted on every account' \
    'codex-review: no account left to retry on. NOT reviewed.' >> "$L/T0-r1.log"
  echo "BENCH RESULT: HALTED rounds=1 worktree=$wt"
  exit 0
fi
if [ "$FAKE_FABLE_MODE" = void ]; then
  review 1 'NO-FINDINGS-SIGNAL (read the body below)' '# Claude Review'
  echo '{"type":"result","subtype":"success","is_error":true,"result":"You'"'"'ve hit your limit · resets 5pm"}'
  exit 1
fi
review 1 'FINDINGS (2)' '# Codex Review'
$cmd --kind fix < /dev/null > /dev/null
review 2 'NO-FINDINGS-SIGNAL (read the body below)' '# Codex Review'
git add -A
git -c user.name=f -c user.email=f@f commit -q -m work
[ -n "$FAKE_FABLE_EXTRA" ] && printf '%s\n' "$FAKE_FABLE_EXTRA"
[ -n "$FAKE_FABLE_FOREIGN" ] && echo "$FAKE_FABLE_FOREIGN" >> "$(dirname "$wt")/worker.pids" # a pid that is not the run's
[ -n "$FAKE_FABLE_PLANT" ] && ln -s "$FAKE_FABLE_PLANT" "$(dirname "$wt")/final.diff" # a coder planting a link for the harness to write through
echo "BENCH RESULT: CLEAN rounds=${FAKE_FABLE_ROUNDS:-2} worktree=$wt"
