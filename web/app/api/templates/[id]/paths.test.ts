import type { NextRequest } from "next/server";
import { GET as readme } from "./readme/route";
import { GET as chain } from "./chain/route";
import { checkAuth } from "@/lib/auth/api-auth";
import { existsSync, readFileSync } from "fs";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn() }));
jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: { globalRoot: "/sandbox", root: "/app" },
}));
jest.mock("fs", () => ({
  existsSync: jest.fn(),
  readFileSync: jest.fn(),
}));

const mockCheckAuth = jest.mocked(checkAuth);
const mockExistsSync = jest.mocked(existsSync);
const mockReadFileSync = jest.mocked(readFileSync);

function request() {
  return { method: "GET", url: "http://localhost/api/templates" } as NextRequest;
}

describe("template and community path containment", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckAuth.mockResolvedValue(true);
  });

  it.each([
    ["examples/../../outside", readme],
    ["community/../../outside", readme],
    ["examples/../../outside", chain],
    ["community/../../outside", chain],
  ])("rejects traversal id %s", async (id, handler) => {
    const response = await handler(request(), { params: Promise.resolve({ id }) });

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });
});
