/**
 * Canonical agent-profile argv parsing.
 *
 * `pipe_flag` and `permission_flag` are argv fragments, not single CLI
 * arguments. Every launcher parses them here so one profile cannot mean two
 * different argv vectors depending on which launcher read it: the shell
 * command compiler (agent-profile.ts) renders these tokens quoted, and the
 * detached job worker passes them straight to spawn().
 *
 * Kept dependency-free on purpose — the job worker is bundled standalone by
 * esbuild, so this module must not reach into config, storage, or secrets.
 */

export function normalizePermissionFlag(cli: string, permissionFlag: string | undefined): string | undefined {
  if (cli === "codex" && permissionFlag === "--yolo") {
    // Older bundled profiles persisted Codex's undocumented short alias. Keep
    // those profiles runnable while emitting the documented CLI contract.
    return "--dangerously-bypass-approvals-and-sandbox";
  }
  if (
    cli === "claude"
    && (
      permissionFlag === "--dangerously-skip-permissions"
      || permissionFlag === "--allow-dangerously-skip-permissions --permission-mode bypassPermissions"
    )
  ) {
    return "--dangerously-skip-permissions";
  }
  return permissionFlag;
}

/** Resolve a profile's `permission_flag` into individual argv tokens. */
export function resolveProfilePermissionArgs(cli: string, permissionFlag: string | undefined): string[] {
  const normalized = normalizePermissionFlag(cli, permissionFlag);
  return normalized ? splitProfileArgumentString(normalized, "permission_flag") : [];
}

/**
 * Tokenize a profile argv fragment using the small shell-like syntax profiles
 * are authored in. Shell splitting would make the launcher both incorrect and
 * unsafe; retaining the fragment as one token makes multi-flag profiles fail.
 * Malformed input throws rather than silently yielding a different argv.
 */
export function splitProfileArgumentString(value: string, field: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  const characters = Array.from(value);

  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];

    if (quote === "'") {
      if (character === "'") quote = undefined;
      else token += character;
      continue;
    }

    if (quote === '"') {
      if (character === '"') {
        quote = undefined;
      } else if (character === "\\") {
        const next = characters[index + 1];
        if (next === undefined) throw new Error(`Invalid ${field}: unterminated escape or quote`);
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          token += next;
          index += 1;
        } else {
          token += "\\";
        }
      } else {
        token += character;
      }
      continue;
    }

    if (character === "\\") {
      const next = characters[index + 1];
      if (next === undefined) throw new Error(`Invalid ${field}: unterminated escape or quote`);
      token += next;
      started = true;
      index += 1;
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started) {
        tokens.push(token);
        token = "";
        started = false;
      }
      continue;
    }
    token += character;
    started = true;
  }

  if (quote) throw new Error(`Invalid ${field}: unterminated escape or quote`);
  if (started) tokens.push(token);
  return tokens;
}
