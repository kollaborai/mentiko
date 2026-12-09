jest.mock("@/lib/config", () => ({
  config: { root: "/srv/mentiko", workspaceDir: "/srv/mentiko/workspace" },
}));

jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn(async () => "acme"),
  getOrgIdFromRequest: jest.fn(async () => "org"),
}));

jest.mock("@/lib/workspaces/workspace-storage", () => ({
  listWorkspaces: jest.fn(() => [{ path: "/workspaces/project" }]),
}));

jest.mock("node:os", () => ({
  ...jest.requireActual("node:os"),
  homedir: () => "/users/alice",
}));

import { getAllowedRoots } from "@/lib/system/path-validation";

describe("getAllowedRoots", () => {
  const originalBroadRoots = process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS;

  afterEach(() => {
    if (originalBroadRoots === undefined) {
      delete process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS;
    } else {
      process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS = originalBroadRoots;
    }
  });

  it("restricts filesystem access to registered workspaces by default", async () => {
    delete process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS;

    await expect(getAllowedRoots({} as never)).resolves.toEqual([
      "/workspaces/project",
    ]);
  });

  it("includes broad roots only when explicitly enabled", async () => {
    process.env.MENTIKO_FS_ALLOW_BROAD_ROOTS = "true";

    await expect(getAllowedRoots({} as never)).resolves.toEqual([
      "/srv/mentiko",
      "/srv/mentiko/workspace",
      "/users/alice",
      "/workspaces/project",
    ]);
  });
});
