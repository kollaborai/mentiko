/**
 * Regression tests for the SSH key route: #328 (key comment reaches a shell) and
 * #331 (key id escapes the keys directory on export and delete).
 *
 * Runs the real handlers and the real ssh-keygen. Auth and namespace lookup are
 * mocked; the data root is a temp directory set through MENTIKO_GLOBAL_ROOT.
 *
 * @jest-environment node
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: jest.fn().mockResolvedValue(true),
}));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn().mockResolvedValue("ns-test"),
}));

const BASE = "http://localhost/api/workspaces/ssh-keys";

type Routes = typeof import("@/app/api/workspaces/ssh-keys/route");
let routes: Routes;
let dataRoot: string;
let keysDir: string;
let settingsDir: string;

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), "ssh-keys-test-"));
  process.env.MENTIKO_GLOBAL_ROOT = dataRoot;
  routes = await import("@/app/api/workspaces/ssh-keys/route");
});

beforeEach(() => {
  rmSync(join(dataRoot, "namespaces"), { recursive: true, force: true });
  keysDir = join(dataRoot, "namespaces", "ns-test", "ssh-keys");
  settingsDir = join(dataRoot, "namespaces", "ns-test", "settings");
  mkdirSync(keysDir, { recursive: true });
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, "data.json"), '{"keep":true}');
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

function req(method: string, query = "", body?: object): NextRequest {
  return new Request(`${BASE}${query}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }) as unknown as NextRequest;
}

describe("POST /api/workspaces/ssh-keys", () => {
  it("passes the comment to ssh-keygen as a literal argument (#328)", async () => {
    const marker = join(dataRoot, "marker");
    const comment = `$(touch ${marker})`;

    const res = await routes.POST(req("POST", "", { name: "deploy", comment }));

    expect(existsSync(marker)).toBe(false);
    const body = await res.json();
    expect(body).toMatchObject({ success: true });
    expect(body.data.key.comment).toBe(comment);
  });
});

describe("DELETE /api/workspaces/ssh-keys", () => {
  it("rejects a key id that climbs out of the keys directory and deletes nothing (#331)", async () => {
    const res = await routes.DELETE(req("DELETE", `?id=${encodeURIComponent("../settings/data")}`));

    expect(res.status).toBe(400);
    expect(existsSync(join(settingsDir, "data.json"))).toBe(true);
  });

  it.each(["..", "sub/key", "/etc/passwd"])("rejects non-plain key id %s (#331)", async (id) => {
    const res = await routes.DELETE(req("DELETE", `?id=${encodeURIComponent(id)}`));

    expect(res.status).toBe(400);
    expect(existsSync(join(settingsDir, "data.json"))).toBe(true);
  });

  it("deletes the metadata and key files for a plain key id", async () => {
    writeFileSync(join(keysDir, "key-1-abc.json"), "{}");
    writeFileSync(join(keysDir, "key-1-abc.key"), "PRIVATE");

    const res = await routes.DELETE(req("DELETE", "?id=key-1-abc"));

    expect(res.status).toBe(200);
    expect(existsSync(join(keysDir, "key-1-abc.json"))).toBe(false);
    expect(existsSync(join(keysDir, "key-1-abc.key"))).toBe(false);
  });
});

describe("GET /api/workspaces/ssh-keys?export=private", () => {
  it("rejects a key id that climbs out of the keys directory (#331)", async () => {
    writeFileSync(join(settingsDir, "data.key"), "PRIVATE");

    const res = await routes.GET(req("GET", `?id=${encodeURIComponent("../settings/data")}&export=private`));

    expect(res.status).toBe(400);
  });
});
