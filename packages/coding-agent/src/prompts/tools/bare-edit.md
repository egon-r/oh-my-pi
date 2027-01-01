Edit existing files; create new ones with bash. Input:
`@@:open <path>`, then `@@:find` + exact old lines, then `@@:rep` + new lines (`@@:repn` replaces every match; no new lines deletes).
`@@:before` / `@@:after` + lines insert next to the found text.
A `…` line in find keeps omitted text; repeat it in the new lines.
Prefix a literal header line with `\`.
