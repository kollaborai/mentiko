import { promises as fs } from "fs";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
      headers: new Headers(),
    }),
  },
}));

jest.mock("@/lib/config", () => {
  const path = jest.requireActual("path") as typeof import("path");
  const namespaceRoot = () => process.env.EMAIL_PROCESS_TEST_ROOT || "";

  return {
    nsPath: (namespaceId: string, ...segments: string[]) =>
      path.join(namespaceRoot(), "namespaces", namespaceId, ...segments),
    orgPath: (namespaceId: string, orgId: string, ...segments: string[]) =>
      path.join(
        namespaceRoot(),
        "namespaces",
        namespaceId,
        ...(orgId === "default" ? [] : ["orgs", orgId]),
        ...segments
      ),
  };
});

jest.mock("@/lib/auth/rbac-auth", () => ({
  requirePermission: jest.fn(async () => null),
}));

jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: jest.fn(async () => "scout"),
  getOrgIdFromRequest: jest.fn(async () => "org-a"),
}));

import { orgPath } from "@/lib/config";
import { writeEmail, saveInboxes, readEmail } from "@/lib/email/email-storage";
import { GET as pollEmails } from "../poll/route";
import { POST as processEmails } from "./route";

const namespaceId = "scout";
const orgId = "org-a";
const folder = "emails/inbox-a";
const chainId = "chain-a";
const inbox = {
  id: "inbox-a",
  name: "Inbox A",
  address: "inbox-a@example.com",
  folder,
  chainId,
  enabled: true,
  allowAttachments: false,
  createdAt: "2026-12-22T00:00:00.000Z",
  updatedAt: "2026-12-22T00:00:00.000Z",
  secretVersion: 1,
};

const originalFetch = global.fetch;
const mockFetch = jest.fn();

function makeRequest(method: "GET" | "POST"): NextRequest {
  return {
    method,
    url: `http://localhost/api/email/${method === "GET" ? "poll" : "process"}`,
    headers: new Headers(),
  } as unknown as NextRequest;
}

async function seedUnreadEmail(): Promise<void> {
  await saveInboxes(namespaceId, orgId, [inbox]);
  const chainPath = join(orgPath(namespaceId, orgId, "chains"), chainId, "chain.json");
  await fs.mkdir(join(orgPath(namespaceId, orgId, "chains"), chainId), { recursive: true });
  await fs.writeFile(chainPath, JSON.stringify({ id: chainId }));
  await writeEmail(namespaceId, orgId, folder, {
    internalId: "message-1",
    receivedAt: "2026-12-22T00:00:00.000Z",
    from: "sender@example.com",
    to: [inbox.address],
    subject: "Named organization email",
    inboxAddress: inbox.address,
    attachments: [],
    source: "custom",
    processingState: "unread",
  });
}

describe("email routes for named organizations", () => {
  beforeEach(() => {
    process.env.EMAIL_PROCESS_TEST_ROOT = mkdtempSync(join(tmpdir(), "email-process-route-"));
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { runId: "run-1" } }),
    });
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    rmSync(process.env.EMAIL_PROCESS_TEST_ROOT!, { recursive: true, force: true });
    delete process.env.EMAIL_PROCESS_TEST_ROOT;
    mockFetch.mockReset();
    global.fetch = originalFetch;
  });

  it("counts unread messages stored under the organization path", async () => {
    await seedUnreadEmail();

    const response = await pollEmails(makeRequest("GET"));
    const body = await response.json();

    expect(body.data.counts[inbox.id]).toBe(1);
    expect(body.data.total).toBe(1);
  });

  it("processes unread messages stored under the organization path", async () => {
    await seedUnreadEmail();

    const response = await processEmails(makeRequest("POST"));
    const body = await response.json();

    expect(body.data.processed).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(await readEmail(namespaceId, orgId, folder, "processed", "message-1")).not.toBeNull();
  });
});
