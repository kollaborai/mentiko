import type { NextRequest } from "next/server";
import { GET as readme } from "./readme/route";
import { GET as chain } from "./chain/route";
import { POST as use } from "./use/route";
import { POST as createTemplate } from "../route";
import { checkAuth } from "@/lib/auth/api-auth";
import { getNamespaceConfig, getNamespaceIdFromRequest } from "@/lib/namespace-config";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";

jest.mock("@/lib/auth/api-auth", () => ({ checkAuth: jest.fn() }));
jest.mock("@/lib/namespace-config", () => ({ getNamespaceConfig: jest.fn(), getNamespaceIdFromRequest: jest.fn() }));
jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: { globalRoot: "/sandbox", root: "/app" },
  nsPath: jest.fn((namespaceId: string, file: string) => `/namespace/${namespaceId}/${file}`),
}));
jest.mock("fs", () => ({
  existsSync: jest.fn(),
  readFileSync: jest.fn(),
  realpathSync: jest.fn((path: string) => path),
  writeFileSync: jest.fn(),
  mkdirSync: jest.fn(),
  copyFileSync: jest.fn(),
}));

const mockCheckAuth = jest.mocked(checkAuth);
const mockGetNamespaceConfig = jest.mocked(getNamespaceConfig);
const mockGetNamespaceIdFromRequest = jest.mocked(getNamespaceIdFromRequest);
const mockExistsSync = jest.mocked(existsSync);
const mockReadFileSync = jest.mocked(readFileSync);
const mockRealpathSync = jest.mocked(realpathSync);
const mockWriteFileSync = jest.mocked(writeFileSync);
const mockMkdirSync = jest.mocked(mkdirSync);
const mockCopyFileSync = jest.mocked(copyFileSync);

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
    mockGetNamespaceIdFromRequest.mockResolvedValue("default");
  });

  it.each([readme, chain, use])("accepts a listed community template ID", async (handler) => {
    mockExistsSync.mockImplementation((path) => !String(path).startsWith("/namespace/chains/"));
    mockReadFileSync.mockImplementation(((path: string) =>
      path.endsWith("README.md") ? "community template" : JSON.stringify({ name: "Demo", agents: [] })) as unknown as typeof readFileSync);

    const response = handler === use
      ? await use(request(), { params: Promise.resolve({ id: "community/templates/demo" }) })
      : await handler(request(), { params: Promise.resolve({ id: "community/templates/demo" }) });

    expect(response.status).toBe(200);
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

  it.each([
    ["community/chains/demo", readme],
    ["community/chains/demo", chain],
    ["community/chains/demo", use],
  ])("rejects a symlinked file outside the root for %s", async (id, handler) => {
    mockExistsSync.mockReturnValue(true);
    mockRealpathSync.mockImplementation(((path: string) =>
      path.endsWith("README.md") || path.endsWith("chain.json") ? "/outside/file" : path) as typeof realpathSync);

    const response = await handler(request(), { params: Promise.resolve({ id }) });

    expect(response.status).toBe(400);
    expect(mockReadFileSync).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("rejects an outside README symlink before creating a destination", async () => {
    mockExistsSync.mockImplementation((path) => !String(path).startsWith("/namespace/chains/"));
    mockReadFileSync.mockImplementation(((path: string) =>
      path.endsWith("chain.json") ? JSON.stringify({ name: "Demo", agents: [] }) : "Demo README") as unknown as typeof readFileSync);
    mockRealpathSync.mockImplementation(((path: string) =>
      path.endsWith("README.md") ? "/outside/README.md" : path) as typeof realpathSync);

    const response = await use(request(), { params: Promise.resolve({ id: "community/chains/demo" }) });

    expect(response.status).toBe(400);
    expect(mockMkdirSync).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockCopyFileSync).not.toHaveBeenCalled();
  });

  it("rejects a chain file symlink outside the namespace before creating a template", async () => {
    mockExistsSync.mockReturnValue(true);
    mockRealpathSync.mockImplementation(((path: string) =>
      path.endsWith("chain.json") ? "/outside/chain.json" : path) as typeof realpathSync);

    const response = await createTemplate(request({ chainId: "linked-chain" }));

    expect(response.status).toBe(400);
    expect(mockReadFileSync).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("rejects a template destination symlink outside the namespace before writing", async () => {
    mockExistsSync.mockReturnValue(true);
    mockRealpathSync.mockImplementation(((path: string) =>
      path === "/namespace/templates/linked" ? "/outside/linked" : path) as typeof realpathSync);
    mockReadFileSync.mockImplementation((() => "{\"name\":\"demo\"}") as unknown as typeof readFileSync);

    const response = await createTemplate(request({ chainId: "chain-1", name: "linked" }));

    expect(response.status).toBe(400);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ["examples/bad%", readme],
    ["examples/bad%", chain],
    ["examples/bad%", use],
  ])("rejects malformed percent escape in template id %s", async (id, handler) => {
    const response = await handler(request(), { params: Promise.resolve({ id }) });

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ["community/agents/demo", readme],
    ["community/agents/demo", chain],
    ["community/agents/demo", use],
    ["community/chains/demo/extra", readme],
    ["community/chains/demo/extra", chain],
    ["community/chains/demo/extra", use],
  ])("rejects community IDs outside chains/{slug}: %s", async (id, handler) => {
    mockExistsSync.mockReturnValue(false);

    const response = await handler(request(), { params: Promise.resolve({ id }) });

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it("does not return a README from an unsupported marketplace collection", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((() => "unrelated README") as unknown as typeof readFileSync);

    const response = await readme(request(), { params: Promise.resolve({ id: "community/agents/demo" }) });

    expect(response.status).toBe(400);
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ["examples/", readme],
    ["examples/", chain],
    ["examples/", use],
    ["examples/.", readme],
    ["community/chains/", readme],
    ["community/chains/", chain],
    ["community/chains/", use],
    ["community//demo", readme],
  ])("rejects template id with an empty or dot path component: %s", async (id, handler) => {
    mockExistsSync.mockReturnValue(false);
    const response = await handler(request(), { params: Promise.resolve({ id }) });

    expect(response.status).toBe(400);
    expect(mockExistsSync).not.toHaveBeenCalled();
  });

  it("rejects a chain ID that sanitizes to an empty fallback template slug", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((() => "{}") as unknown as typeof readFileSync);

    const response = await createTemplate(request({ chainId: "日本" }));

    expect(response.status).toBe(400);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });
});
