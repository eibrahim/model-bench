# Plan: T1, slugifyMany()

Approach: add one exported function next to `slugify()` in `index.js` that maps the list through `slugify()` and
keeps the set of slugs already used; a taken slug gets the first numeric suffix not yet in the set.

Modules involved: `index.js` only; tests go in `test/`.

Risks and edge cases:
- Empty input returns an empty array.
- Suffixes are per slug, not global: `['a', 'b', 'a']` gives `a, b, a-2`.
- A title whose own slug ends in a number can collide with a generated one (`['A', 'A', 'A-2']`): check against
  every slug used so far, not a per-slug counter.
- Titles that differ only in case or punctuation produce the same slug and so count as repeats.
- `slugify()` keeps its current behaviour; existing tests must still pass.
