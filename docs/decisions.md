# Design decisions

## The scanner never uses a model

A wrong link is worse than a missing one, because the target reader cannot spot it. Links come only from the syntax tree and framework conventions. Agent text sits in a separate file, is labelled in the UI, and has no way to add a link.

## Link functions, not files

File-level graphs overstate reach: importing one helper would appear to pull in every query in that file. The scanner attributes each usage to its enclosing top-level declaration and follows named imports through barrels. This costs more than regex or import-only parsing, and it is what makes statements like "this route never touches the database" defensible.

## Use ts-morph, not tree-sitter, and do not load dependencies

v0.1 targets one stack, so resolving names correctly matters more than language coverage. The checker runs with `noResolve` and `noLib`: it binds names within each file, while wiredmap resolves imports itself. Scanning works before `npm install` and ignores `node_modules`.

## Two states: proven and unknown

Saying "safe" or "unused" by default would claim more than static analysis knows. "No database access" is only stated when the whole path was traced with nothing left unknown. Reach labels say "no reference found" rather than "dead code".

## Explanations are tied to a file hash

When a file changes, its old explanation is dropped instead of quietly becoming wrong, and the agent only rereads what changed.

## Reduce the drawing, and say so

Drawing every connection makes an unreadable graph past a few blocks. Views cap the blocks, show neighbours as whole groups, and keep the strongest wires. The legend states how many connections were left out, and the full list stays in the details panel.

## The report cannot phone home

The map bundles its libraries and fonts into one file, and a Content-Security-Policy blocks network access. A report people may share should not depend on trusting the tool's authors.
