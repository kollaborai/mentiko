import type { NextRequest } from "next/server";
import { GET as readme } from "./readme/route";
import { GET as chain } from "./chain/route";
import { POST as use } from "./use/route";
import { POST as createTemplate } from "../route";
import { checkAuth } from "@/lib/auth/api-auth";
import { getNamespaceConfig } from "@/lib/namespace-config";
import { existsSync, readFileSync } from "fs";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({ getNamespaceConfig: jest.fn(), getNamespaceIdFromRequest: jest.fn() }));
jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: { globalRoot: "/sandbox", root: "/app" },
}));
jest.mock("fs", () => ({
  existsSync: jest.fn(),
  readFileSync: jest.fn(),
}));

const mockCheckAuth = jest.mocked(checkAuth);
const mockGetNamespaceConfig = jest.mocked(getNamespaceConfig);
const mockExistsSync = jest.mocked(existsSync);
const mockReadFileSync = jest.mocked(readFileSync);

function request(body?: unknown) {
  return {
    method: arguments.length ? "POST" : "GET",
    url: "http://localhost/api/templates",
    json: async () => body,
  } as NextRequest;
}

describe("template and community path containment", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckAuth.mockResolvedValue(true);
    mockGetNamespaceConfig.mockResolvedValue({ chainsDir: "/namespace/chains", templatesDir: "/namespace/templates" } as Awaited<ReturnType<typeof getNamespaceConfig>>);
  });

  it.each([
    ["examples/../../outside", readme],
    ["community/../../outside", readme],
    ["examples/../../outside", chain],
    ["community/../../outside", chain],
    ["examples/../../outside", use],
    ["community/../../outside", use],
  ])("rejects traversal id %s", async (id, handler) => {
    const response = await handler(request(), { params: Promise.resolve({ id }) });

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it("rejects a chain id that escapes the namespace before reading or writing", async () => {
    const response = await createTemplate(request({ chainId: "../../outside" }));

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it("rejects a non-string chain id as invalid input", async () => {
    const response = await createTemplate(request({ chainId: 42 }));

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });
});
