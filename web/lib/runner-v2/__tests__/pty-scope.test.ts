/** @jest-environment node */

const mockList = jest.fn();
const mockCreateClient = jest.fn((..._args: unknown[]) => ({ list: mockList }));
jest.mock("@/lib/pty/pty-client", () => ({ createPtyClient: (...args: unknown[]) => mockCreateClient(...args) }));
jest.mock("@/lib/config", () => ({
  __esModule: true,
  default: {
    globalRoot: "/data", namespaceId: "default", orgId: "default",
    ptyDaemonName: "configured-daemon", ptyManagerDir: "/pty",
  },
  derivePtyDaemonName: (root: string, ns: string, org: string) => `derived:${root}:${ns}:${org}`,
}));

import { getScopedLiveSessions, runnerV2PtyEnv } from "@/lib/runner-v2/pty-scope";

it("honors the configured daemon for its own scope and isolates other scopes", async () => {
  expect(runnerV2PtyEnv({ MENTIKO_GLOBAL_ROOT: "/data", NAMESPACE_ID: "default", ORG_ID: "default" }).PTY_DAEMON)
    .toBe("configured-daemon");
  expect(runnerV2PtyEnv({ MENTIKO_GLOBAL_ROOT: "/data", NAMESPACE_ID: "team", ORG_ID: "org", PTY_DAEMON: "wrong" }).PTY_DAEMON)
    .toBe("derived:/data:team:org");
  mockList.mockResolvedValue([{ name: "live", alive: true }, { name: "dead", alive: false }]);
  await expect(getScopedLiveSessions("team", "org")).resolves.toEqual(new Set(["live"]));
  expect(mockCreateClient).toHaveBeenCalledWith(expect.objectContaining({
    NAMESPACE_ID: "team", ORG_ID: "org", PTY_DAEMON: "derived:/data:team:org",
  }));
  mockList.mockRejectedValueOnce(new Error("daemon unavailable"));
  await expect(getScopedLiveSessions("team", "org")).rejects.toThrow("daemon unavailable");
});
