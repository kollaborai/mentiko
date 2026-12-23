/** @jest-environment node */

const checkAuth = jest.fn<Promise<boolean>, [Request]>();

class ApiProblem extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: (...args: [Request]) => checkAuth(...args),
}));
jest.mock("@/lib/api-errors", () => ({
  BadRequest: class BadRequest extends ApiProblem {
    constructor(message: string) { super(400, message); }
  },
  Unauthorized: class Unauthorized extends ApiProblem {
    constructor() { super(401, "Authentication required"); }
  },
}));
jest.mock("@/lib/api-response", () => ({
  apiSuccess: (data: unknown) => ({ status: 200, data }),
  withErrorHandling: (handler: (...args: never[]) => Promise<unknown>) => async (...args: never[]) => {
    try { return await handler(...args); }
    catch (error) {
      const problem = error as ApiProblem;
      return { status: problem.statusCode || 500 };
    }
  },
}));
jest.mock("@/lib/config", () => ({
  orgPath: () => "/unused",
}));
jest.mock("@/lib/namespace-config", () => ({
  getNamespaceIdFromRequest: async () => "default",
  getOrgIdFromRequest: async () => "default",
}));
jest.mock("@/lib/runner-v2/git-integration", () => ({
  isGitRepository: () => false,
  readGitBranchComparison: jest.fn(),
  readGitStatus: jest.fn(),
}));

function request(): Request {
  return new Request("http://localhost/api/chains/deploy-prod/git/status");
}

describe("Git status route chain ID validation", () => {
  beforeEach(() => checkAuth.mockResolvedValue(true));

  it("returns 400 for a noncanonical ID instead of selecting the stripped existing ID", async () => {
    const { GET } = await import("./route");
    const response = await GET(request() as never, {
      params: Promise.resolve({ id: "deploy-prod!" }),
    });

    expect(response.status).toBe(400);
  });

  it("continues accepting canonical chain IDs", async () => {
    const { GET } = await import("./route");
    const response = await GET(request() as never, {
      params: Promise.resolve({ id: "deploy-prod" }),
    });

    expect(response.status).toBe(200);
  });

  it.each([
    ["empty", ""],
    ["missing", undefined],
    ["overlong", "a".repeat(101)],
    ["non-ASCII", "déploy-prod"],
  ])("returns 400 for a %s chain ID", async (_kind, id) => {
    const { GET } = await import("./route");
    const response = await GET(request() as never, {
      params: Promise.resolve({ id: id as string }),
    });

    expect(response.status).toBe(400);
  });
});
