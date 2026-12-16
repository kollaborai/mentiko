jest.mock("next/server", () => {
  class MockNextResponse {
    status: number;
    _body: unknown;
    constructor(body?: unknown, init?: { status?: number }) {
      this.status = init?.status ?? 200;
      this._body = body;
    }
    async text() { return typeof this._body === "string" ? this._body : JSON.stringify(this._body); }
    static json(body: unknown, init?: { status?: number }) {
      return new MockNextResponse(body, init);
    }
  }
  return { NextResponse: MockNextResponse };
});

jest.mock("@/lib/ai-engine/mentiko-mcp-ops-auth", () => ({
  requireOpsAuth: jest.fn().mockResolvedValue({
    userId: "user-1",
    sessionId: "session-1",
    namespaceId: "tenant-a",
    orgId: "engineering",
    role: "member",
    scopes: [],
  }),
}));

jest.mock("@/lib/workspaces/workspace-storage", () => ({
  listWorkspaces: jest.fn().mockReturnValue([{ id: "w1", path: "/tmp/work" }]),
}));

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { listWorkspaces } from "@/lib/workspaces/workspace-storage";
import { GET } from "./route";

describe("/api/mentiko-mcp/ops/fs", () => {
  test("rejects paths that only share an allowed-root prefix", async () => {
    const res = await GET(new Request(
      "http://localhost/api/mentiko-mcp/ops/fs?action=list_dir&path=/tmp/work-secret",
    ));

    expect(res.status).toBe(403);
  });

  test("bounds tree traversal when depth is malformed", async () => {
    const root = mkdtempSync(join(tmpdir(), "mentiko-fs-tree-"));
    mkdirSync(join(root, "level-1", "level-2", "level-3"), { recursive: true });
    (listWorkspaces as jest.Mock).mockReturnValue([{ id: "w1", path: root }]);

    try {
      const res = await GET(new Request(
        "http://localhost/api/mentiko-mcp/ops/fs?action=tree&depth=bad",
      ));
      const body = JSON.parse(await res.text());

      expect(body.tree[0].children[0].children).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("bounds find_files results when maxResults is malformed", async () => {
    const root = mkdtempSync(join(tmpdir(), "mentiko-fs-find-"));
    (listWorkspaces as jest.Mock).mockReturnValue([{ id: "w1", path: root }]);
    for (let i = 0; i < 25; i++) {
      writeFileSync(join(root, `match-${i}.txt`), "");
    }

    try {
      const res = await GET(new Request(
        "http://localhost/api/mentiko-mcp/ops/fs?action=find_files&maxResults=bad",
      ));
      const body = JSON.parse(await res.text());

      expect(body.matches).toHaveLength(20);
      expect(body.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
