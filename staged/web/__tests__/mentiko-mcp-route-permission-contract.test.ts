import { readFileSync } from "fs";
import { join } from "path";

const mutatingHandlers: Array<[string, string[]]> = [
  ["app/api/mentiko-mcp/ops/notify/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/tasks/comment/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/tasks/generate/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/tasks/deps/route.ts", ["POST", "DELETE"]],
  ["app/api/mentiko-mcp/ops/tasks/run-chain/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/secrets/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/terminal/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/agents/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/schedules/run/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/decisions/answer/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/decisions/select/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/system/cli-auth/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/templates/route.ts", ["POST"]],
  ["app/api/mentiko-mcp/ops/chains/route.ts", ["POST", "PATCH", "DELETE"]],
  ["app/api/mentiko-mcp/ops/notifications/prefs/route.ts", ["POST"]],
];

describe("MCP ops mutating route permission contract", () => {
  it.each(mutatingHandlers.flatMap(([file, methods]) => methods.map((method) => [file, method])))
  ("checks permissions in %s %s before route work", (file, method) => {
    const source = readFileSync(join(process.cwd(), file), "utf8");
    const handler = source.match(new RegExp(`export (?:async function ${method}\\b|const ${method}\\s*=)[\\s\\S]*?(?=\\nexport (?:async function|const)|$)`))?.[0];

    expect(handler).toBeDefined();
    expect(handler).toContain("requireOpsPermission(");
    expect(handler).toMatch(/if\s*\(perm\)\s*return\s+perm/);
  });
});
