#!/bin/sh
# A minimal skills repo: the orchestrator skill (the default pinned path) and an unrelated path.
set -e
d="$1"
mkdir -p "$d/ec-implement" "$d/docs"
echo impl > "$d/ec-implement/SKILL.md"
echo review > "$d/ec-implement/review.md"
echo docs > "$d/docs/readme.md"
git -C "$d" init -q -b main
git -C "$d" add -A
git -C "$d" -c user.name=t -c user.email=t@t commit -q -m init
