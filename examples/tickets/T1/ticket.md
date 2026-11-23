# T1: Add slugifyMany()

We turn page titles into URL slugs with `slugify()` in `index.js`. A section can hold several pages with the same
title, and their slugs then collide.

Add `slugifyMany(list)`, exported from `index.js`. It takes an array of strings and returns their slugs in the same
order, all different. The first occurrence of a slug keeps it. A later one that is already taken gets the first of
`-2`, `-3`, ... that makes it unique, including against slugs that already end in a number. An empty list returns an
empty list.

Acceptance:
- `slugifyMany(['A b', 'a B', 'c'])` returns `['a-b', 'a-b-2', 'c']`.
- `slugifyMany(['A', 'A', 'A-2'])` returns three different slugs: `['a', 'a-2', 'a-2-2']`.
- `slugify()` itself does not change.
- The change has tests.
