#!/bin/sh
# Builds the made-up source repo the example ticket kit (tickets/T1) points at: a parent commit without slugifyMany()
# and a "merged" commit with it, plus a bare origin. Fixed authors and dates make the SHAs match tickets/T1/ticket.json.
# usage: examples/make-example-repo.sh <dir>   then: export BENCH_SOURCE_REPO=<dir>/repo
set -e
[ -n "$1" ] || { echo "usage: $0 <dir>" >&2; exit 2; }
if [ -e "$1/repo" ] || [ -e "$1/origin.git" ]; then echo "$1/repo or $1/origin.git exists; pick a new dir" >&2; exit 1; fi
mkdir -p "$1"
d=$(CDPATH= cd -- "$1" && pwd -P) # absolute, so the origin URL works from inside repo/
[ -n "$d" ] || exit 1
r="$d/repo"; mkdir -p "$r/test"
# No user or system git config (hooks, templates, signing, object format), so the SHAs are the same everywhere.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1
unset GIT_CONFIG GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_TEMPLATE_DIR GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
XDG_CONFIG_HOME=$(mktemp -d); export XDG_CONFIG_HOME # no default ignore or attributes file either
trap 'rm -rf "$XDG_CONFIG_HOME"' EXIT
export GIT_AUTHOR_NAME=example GIT_AUTHOR_EMAIL=example@example.com GIT_COMMITTER_NAME=example GIT_COMMITTER_EMAIL=example@example.com
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
git -C "$r" init -q -b main --object-format=sha1
cat > "$r/package.json" <<'JSON'
{ "name": "slugify-demo", "private": true, "type": "module", "scripts": { "test": "node --test" } }
JSON
cat > "$r/index.js" <<'JS'
export function slugify(s) {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
JS
cat > "$r/test/slugify.test.js" <<'JS'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../index.js';

test('slugify lower-cases and dashes', () => assert.equal(slugify(' Hello, World '), 'hello-world'));
JS
git -C "$r" add -A
git -C "$r" -c commit.gpgsign=false commit -q -m 'slugify'
cat >> "$r/index.js" <<'JS'

/** Slugs for a list, in order; a slug already taken gets the first free -2, -3 ... suffix. */
export function slugifyMany(list) {
  const used = new Set();
  return list.map((s) => {
    const base = slugify(s);
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    return slug;
  });
}
JS
cat > "$r/test/slugify-many.test.js" <<'JS'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugifyMany } from '../index.js';

test('slugifyMany suffixes repeats', () => assert.deepEqual(slugifyMany(['A b', 'a B', 'c']), ['a-b', 'a-b-2', 'c']));
JS
git -C "$r" add -A
git -C "$r" -c commit.gpgsign=false commit -q -m 'slugifyMany'
git init -q --bare -b main --object-format=sha1 "$d/origin.git"
git -C "$r" remote add origin "$d/origin.git"
git -C "$r" push -q origin main
echo "parent $(git -C "$r" rev-parse HEAD~1)"
echo "merged $(git -C "$r" rev-parse HEAD)"
