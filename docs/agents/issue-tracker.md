# Issue tracker: Local Markdown

Issues and specs for this repo live as markdown files in `.scratch/` (gitignored).

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Comments and conversation history append to the bottom of the file under a `## Comments` heading
- Track dependencies with `Blocked by: NN, NN` and ticket state with `Status: open | claimed | resolved`

## Workflow (Matt Pocock Spec-Driven TDD)

1. **Grill-me:** Resolve product, UX, security, and boundary decisions before writing code.
2. **Spec:** Persist the locked design in `.scratch/<feature-slug>/spec.md`.
3. **Issues:** Break the spec into numbered tickets in `.scratch/<feature-slug>/issues/<NN>-<slug>.md` with explicit acceptance criteria, file boundaries, and `Blocked by` dependencies (parallelizing independent tracks when file ownership is disjoint).
4. **Strict Red → Green → Refactor:** Execute each ticket via behavior-focused TDD through public interfaces, verifying `bun test` (`< 1s`), `bun run typecheck`, and `bun run build`.
