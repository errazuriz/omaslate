#!/usr/bin/env bun
import {
  formatWalkerMenuLines,
  matchWalkerSelection,
  runSnippetsCli,
  WALKER_PLACEHOLDER,
} from "../src/bridge/snippets-cli.ts";

export {
  formatWalkerMenuLines,
  matchWalkerSelection,
  runSnippetsCli,
  WALKER_PLACEHOLDER,
};

if (import.meta.main) {
  const exitCode = await runSnippetsCli(process.argv.slice(2));
  process.exit(exitCode);
}
