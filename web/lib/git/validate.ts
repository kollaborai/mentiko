import { BadRequest } from "@/lib/api-errors";

/**
 * Validate a chain ID taken from a URL param. Accepts only canonical
 * [A-Za-z0-9_-] values so an invalid ID cannot be rewritten to select another
 * chain directory or escape into another org's git repo.
 *
 * Chain IDs are URL-safe identifiers (kebab-case), so this allowlist matches
 * every legitimate ID and rejects everything that could be a path segment.
 */
export function validateChainId(id: string): string {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
    throw new BadRequest("Invalid chain ID");
  }
  return id;
}
