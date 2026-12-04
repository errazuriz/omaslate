import { homedir } from "node:os";

/**
 * Redacts occurrences of the host user's home directory prefix to `~`
 * in client-visible error strings and paths so host usernames are not leaked.
 */
export function redactHomePath(input: string, homeDir = homedir()): string {
  const normalizedHome = homeDir.replace(/[/\\]+$/, "");
  if (!normalizedHome) return input;
  const escaped = normalizedHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}(?=$|[/\\\\\\s'",;:)])`, "g");
  return input.replace(re, "~");
}
