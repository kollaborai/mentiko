/**
 * @jest-environment node
 */

import Database from "better-sqlite3";
import { NextRequest } from "next/server";

const mockGetDb = jest.fn();
const mockMintSessionToken = jest.fn();
const mockMintSignalToken = jest.fn();

jest.mock("@/lib/auth/auth-server", () => ({ getDb: (...args: unknown[]) => mockGetDb(...args) }));
jest.mock("@/lib/auth/session-token", () => ({ mintSessionToken: (...args: unknown[]) => mockMintSessionToken(...args) }));
jest.mock("@/lib/auth/mcp-signal-token", () => ({ mintSignalToken: (...args: unknown[]) => mockMintSignalToken(...args) }));

import { GET as pollDeviceRoute } from "./route";
import { GET as pollUiRoute } from "../../../ui-control/poll/route";
import { approveDeviceCode, approveUiGrant, createDeviceCode, createUiGrant } from "@/lib/auth/mcp-device-auth";

describe("MCP device and UI-control polling routes", () => {
  let db: Database.Database;

  beforeAll(async () => {
    db = new Database(":memory:");
    mockGetDb.mockResolvedValue(db);
    await createDeviceCode({ verificationBase: "http://localhost" });
  });

  afterAll(() => db.close());

  beforeEach(() => {
    db.exec("DELETE FROM mcp_device_code; DELETE FROM mcp_refresh_token;");
    jest.clearAllMocks();
    mockGetDb.mockResolvedValue(db);
    mockMintSessionToken.mockResolvedValue("session-token-once");
    mockMintSignalToken.mockResolvedValue("signal-token-once");
  });

  it("delivers data credentials only on the first approved device poll", async () => {
    const grant = await createDeviceCode({ verificationBase: "http://localhost" });
    if (!grant) throw new Error("device grant creation failed");
    await approveDeviceCode(grant.user_code, { id: "user-1", namespaceId: "space-1", orgId: "org-1", role: "admin" });
    const request = () => ({
      nextUrl: new URL(`http://localhost/api/mentiko-mcp/auth/device/poll?device_code=${grant.device_code}`),
    }) as unknown as NextRequest;

    const first = await (await pollDeviceRoute(request())).json();
    const secondResponse = await pollDeviceRoute(request());
    const second = await secondResponse.json();

    expect(first).toEqual({ status: "approved", refresh_token: expect.stringMatching(/^mkr_/), session_token: "session-token-once" });
    expect(secondResponse.status).toBe(410);
    expect(second).toEqual({ status: "expired" });
  });

  it("delivers UI signaling credentials only on the first approved poll", async () => {
    const grant = await createUiGrant({ verificationBase: "http://localhost" });
    if (!grant) throw new Error("UI grant creation failed");
    await approveUiGrant(grant.user_code, { id: "user-1" }, "window-session-1");
    const request = () => new Request(`http://localhost/api/mentiko-mcp/ui-control/poll?device_code=${grant.device_code}`);

    const first = await (await pollUiRoute(request())).json();
    const second = await (await pollUiRoute(request())).json();

    expect(first).toEqual({ status: "approved", signaling_token: "signal-token-once", session_id: "window-session-1" });
    expect(second).toEqual({ status: "expired" });
  });
});
