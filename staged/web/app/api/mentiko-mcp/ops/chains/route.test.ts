import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { DELETE, GET, PATCH } from "./route";

jest.mock("fs", () => ({
  existsSync: jest.fn(),
  mkdirSync: jest.fn(),
  readFileSync: jest.fn(),
  rmSync: jest.fn(),
  writeFileSync: jest.fn(),
}));

jest.mock("@/lib/config", () => ({ orgPath: (...parts: string[]) => `/org/${parts.join("/")}` }));
jest.mock("@/lib/chains/chain-utils", () => ({ getAllChains: jest.fn(() => []) }));
jest.mock("@/lib/ai-engine/mentiko-mcp-ops-auth", () => ({
  requireOpsAuth: jest.fn(async () => ({
    userId: "user-1", sessionId: "session-1", namespaceId: "space-1", orgId: "org-1", scopes: ["chains:write"],
  })),
  requireOpsPermission: jest.fn(() => null),
}));

const mockedExistsSync = existsSync as jest.MockedFunction<typeof existsSync>;
const mockedReadFileSync = readFileSync as jest.MockedFunction<typeof readFileSync>;
const mockedRmSync = rmSync as jest.MockedFunction<typeof rmSync>;
const mockedWriteFileSync = writeFileSync as jest.MockedFunction<typeof writeFileSync>;

describe("MCP chain route slug validation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue(JSON.stringify({ id: "chain-a", name: "Chain A", agents: [] }) as never);
  });

  it.each(["", ".", "..."]) ("rejects invalid GET id %j before filesystem access", async (id) => {
    const response = await GET(new Request(`http://local.test/api/mentiko-mcp/ops/chains?id=${encodeURIComponent(id)}`));

    expect(response.status).toBe(400);
    expect(mockedExistsSync).not.toHaveBeenCalled();
  });

  it.each(["", ".", "...", "   "]) ("rejects invalid DELETE id %j before filesystem access", async (id) => {
    const response = await DELETE(new Request(`http://local.test/api/mentiko-mcp/ops/chains?id=${encodeURIComponent(id)}`));

    expect(response.status).toBe(400);
    expect(mockedExistsSync).not.toHaveBeenCalled();
    expect(mockedRmSync).not.toHaveBeenCalled();
  });

  it.each(["", ".", "..."]) ("rejects invalid rename source id %j before filesystem access", async (id) => {
    const response = await PATCH(new Request("http://local.test/api/mentiko-mcp/ops/chains", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, name: "renamed" }),
    }));

    expect(response.status).toBe(400);
    expect(mockedExistsSync).not.toHaveBeenCalled();
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it.each(["", ".", "..."]) ("rejects invalid renamed slug %j before filesystem access", async (name) => {
    const response = await PATCH(new Request("http://local.test/api/mentiko-mcp/ops/chains", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "chain-a", name }),
    }));

    expect(response.status).toBe(400);
    expect(mockedExistsSync).not.toHaveBeenCalled();
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it.each(["", ".", "..."]) ("rejects invalid attach chainId %j before filesystem access", async (chainId) => {
    const response = await PATCH(new Request("http://local.test/api/mentiko-mcp/ops/chains", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "attach_agent", chainId, agentId: "agent-a" }),
    }));

    expect(response.status).toBe(400);
    expect(mockedExistsSync).not.toHaveBeenCalled();
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });
});
