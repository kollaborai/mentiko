import { NextRequest } from "next/server";
import { spawn } from "child_process";
import { checkAuth } from "@/lib/auth/api-auth";
import { resolveAndValidate, getAllowedRoots } from "@/lib/system/path-validation";
import { BadRequest, Forbidden, Unauthorized } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";

export const dynamic = "force-dynamic";

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build",
  "__pycache__", ".cache", ".turbo", "coverage",
  ".claude", ".vscode", ".gitlab",
]);

export interface SearchResult {
  path: string;
  name: string;
  line: number;
  column: number;
  text: string;
  context: string;
}

function buildExcludeArgs(): string[] {
  const exclude: string[] = [];
  for (const dir of SKIP_DIRS) {
    exclude.push("--exclude-dir", dir);
  }
  const binaryExts = [
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".webp",
    ".woff", ".woff2", ".ttf", ".eot",
    ".zip", ".tar", ".gz", ".bz2", ".xz",
    ".pdf", ".doc", ".docx", ".xls", ".xlsx",
    ".mp4", ".mp3", ".mov", ".avi",
    ".pyc", ".so", ".dylib", ".dll", ".exe",
  ];
  for (const ext of binaryExts) {
    exclude.push("--exclude", `*${ext}`);
  }
  return exclude;
}

const MAX_LINE_LENGTH = 1024 * 1024;

// Runs grep with an argument vector (no shell) and keeps up to `limit` output lines. grep is stopped
// once the limit is reached, as `head -n` used to stop it. Long lines are returned as bounded previews.
function grepLines(
  cwd: string,
  args: string[],
  limit: number,
  literalMatch?: string,
  preserveTail = false,
): Promise<string[]> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    const maxOutputLineLength = preserveTail ? Math.floor(MAX_LINE_LENGTH / 2) : MAX_LINE_LENGTH;
    const maxTailLength = MAX_LINE_LENGTH - maxOutputLineLength - 1;
    let partial = "";
    let partialTail = "";
    let partialTruncated = false;
    let stopped = false;
    const child = spawn("grep", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    const completedLine = () => {
      if (!partialTruncated) return partial;
      if (preserveTail) return `${partial}…${partialTail}`;
      const pathEnd = partial.indexOf("\0");
      const lineNumberEnd = pathEnd === -1 ? -1 : partial.indexOf(":", pathEnd + 1);
      const content = lineNumberEnd === -1 ? "" : partial.slice(lineNumberEnd + 1);
      if (!literalMatch || content.includes(literalMatch)) return `${partial}…`;

      const matchPreview = literalMatch.slice(0, MAX_LINE_LENGTH - 2);
      const prefixLength = Math.max(0, MAX_LINE_LENGTH - matchPreview.length - 2);
      return `${partial.slice(0, prefixLength)}…${matchPreview}…`;
    };
    const stop = () => {
      stopped = true;
      child.kill();
    };
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      if (stopped) return;
      const parts = chunk.split("\n");
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const hasNewline = index < parts.length - 1;
        if (partialTruncated) {
          if (preserveTail) partialTail = `${partialTail}${part}`.slice(-maxTailLength);
        } else {
          const remaining = maxOutputLineLength - partial.length;
          if (part.length > remaining) {
            partial += part.slice(0, remaining);
            partialTruncated = true;
            if (preserveTail) partialTail = part.slice(remaining).slice(-maxTailLength);
          } else {
            partial += part;
          }
        }
        if (hasNewline) {
          lines.push(completedLine());
          partial = "";
          partialTail = "";
          partialTruncated = false;
          if (lines.length >= limit) {
            stop();
            return;
          }
        }
      }
    });
    child.on("error", (error) => {
      console.error("[fs-search] grep spawn failed:", error);
      resolve(lines);
    });
    child.on("close", () => {
      if (!stopped && (partial || partialTruncated)) {
        lines.push(completedLine());
      }
      resolve(lines);
    });
  });
}

export const GET = withErrorHandling(async (request: NextRequest) => {
  if (!(await checkAuth(request))) {
    throw new Unauthorized();
  }

  const workspacePath = request.nextUrl.searchParams.get("workspace");
  const query = request.nextUrl.searchParams.get("query");
  const regexParam = request.nextUrl.searchParams.get("regex");

  if (!workspacePath) {
    throw new BadRequest("workspace param required", { field: "workspace" });
  }
  if (!query) {
    throw new BadRequest("query param required", { field: "query" });
  }
  if (query.length < 2) {
    throw new BadRequest("query too short (min 2 chars)");
  }

  const validated = resolveAndValidate(workspacePath, await getAllowedRoots(request));

  if (!validated) {
    throw new Forbidden("Path not within any registered workspace");
  }

  const useRegex = regexParam === "true";
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const maxResults = 500;

  if (useRegex) {
    // length cap — long patterns are slow regardless of structure
    if (query.length > 200) {
      throw new BadRequest("regex pattern too long (max 200 chars)");
    }

    // reject obvious catastrophic-backtracking shapes:
    //   - nested quantifiers: (a+)+, (a*)+, (a+)*, (a*)*
    //   - repeated alternation inside quantifier: (a|a)+, (ab|cd)+
    // these produce exponential matching time on near-miss input.
    const nestedQuantifier = /(\([^)]*[+*][^)]*\))[+*]/;
    const alternationInQuantifier = /\([^)]*\|[^)]*\)[+*]/;
    if (nestedQuantifier.test(query) || alternationInQuantifier.test(query)) {
      throw new BadRequest("regex pattern contains structures prone to catastrophic backtracking");
    }

    // compile-check: if JS can't parse it, grep probably can't either.
    // catches typos early and gives a clean error instead of grep's stderr.
    try {
      new RegExp(query);
    } catch (e) {
      throw new BadRequest(`invalid regex: ${(e as Error).message}`);
    }
  }

  const grepArgs = [
    "-r",
    "-n",
    "-Z", // NUL separates the path from the line number, even when the path has colons
    "--color=never",
    ...(useRegex ? [] : ["-F"]),
    ...buildExcludeArgs(),
    "-e",
    query,
    ".",
  ];
  const lines = await grepLines(
    validated,
    grepArgs,
    maxResults,
    useRegex || /[\r\n]/.test(query) ? undefined : query,
    useRegex,
  );

  for (const line of lines) {
    if (!line.trim()) continue;

    const filePathEnd = line.indexOf("\0");
    if (filePathEnd === -1) continue;
    const filePath = line.slice(0, filePathEnd);
    if (filePath.includes("Binary")) continue;

    const output = line.slice(filePathEnd + 1);
    const lineNumberEnd = output.indexOf(":");
    if (lineNumberEnd === -1) continue;
    const lineNumStr = output.slice(0, lineNumberEnd);
    const content = output.slice(lineNumberEnd + 1);

    const lineNum = parseInt(lineNumStr, 10);
    if (isNaN(lineNum)) continue;

    const key = `${filePath}:${lineNum}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const relativePath = filePath.startsWith(validated + "/")
      ? filePath.slice(validated.length + 1)
      : filePath;

    results.push({
      path: relativePath,
      name: filePath.split("/").pop() || filePath,
      line: lineNum,
      column: 1,
      text: content.trim(),
      context: "",
    });

    if (results.length >= maxResults) break;
  }

  return apiSuccess({ results });
});
