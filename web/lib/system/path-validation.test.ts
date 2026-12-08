import { homedir } from "os";
import { getAllowedRoots, resolveAndValidate } from "./path-validation";

jest.mock("@/lib/config", () => ({
  config: { root: "/app", workspaceDir: "/app/workspace" },
}));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn(async () => "namespace"),
  getOrgIdFromRequest: jest.fn(async () => "org"),
}));
jest.mock("@/lib/workspaces/workspace-storage", () => ({
  listWorkspaces: jest.fn(() => [{ path: "/registered/workspace" }]),
}));

describe("filesystem allowed roots", () => {
  const originalBroadRoots = process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS;

  afterEach(() => {
    if (originalBroadRoots === undefined) {
      delete process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS;
    } else {
      process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS = originalBroadRoots;
    }
  });

  it("rejects arbitrary server-home paths unless broad roots are enabled", async () => {
    delete process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS;

    const roots = await getAllowedRoots({} as never);

    expect(roots).toContain("/registered/workspace");
    expect(roots).not.toContain(homedir());
    expect(resolveAndValidate(`${homedir()}/.ssh/id_ed25519`, roots)).toBeNull();
  });

  it("includes the server home when broad roots are explicitly enabled", async () => {
    process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS = "true";

    const roots = await getAllowedRoots({} as never);

    expect(roots).toContain(homedir());
    expect(resolveAndValidate(`${homedir()}/.ssh/id_ed25519`, roots)).toBe(`${homedir()}/.ssh/id_ed25519`);
  });
});
