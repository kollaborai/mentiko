import { NextRequest } from "next/server";
import { existsSync } from "fs";
import { join } from "path";
import config from "@/lib/config";
import { requirePermission } from "@/lib/auth/rbac-auth";
import { syncMarketplace } from "@/lib/marketplace/marketplace-sync";
import { BadRequest, Conflict } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";

export const dynamic = "force-dynamic";

function isGitHubRepositoryUrl(value: string): boolean {
  const httpsMatch = value.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\.git)?\/?$/);
  const sshMatch = value.match(/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\.git)?$/);
  const match = httpsMatch || sshMatch;
  return !!match && match[1] !== "." && match[1] !== ".." && match[2] !== "." && match[2] !== "..";
}

export const POST = withErrorHandling(async (request: NextRequest) => {
  const denied = await requirePermission(request, "manage_org");
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new BadRequest("Request body must be valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new BadRequest("Request body must be an object");
  }
  const { url, force = false } = body as { url?: string; force?: boolean };

  if (typeof force !== "boolean") {
    throw new BadRequest("force must be a boolean");
  }
  if (url !== undefined && (typeof url !== "string" || !isGitHubRepositoryUrl(url))) {
    throw new BadRequest("url must be a github.com URL (https or git@)");
  }

  const marketplaceDir = join(config.globalRoot, "marketplace");
  if (!force && existsSync(marketplaceDir) && !existsSync(join(marketplaceDir, ".git"))) {
    throw new Conflict("marketplace/ exists but is not a git repo. Use force=true to re-clone.");
  }

  const result = await syncMarketplace({ url, force });
  return apiSuccess(result);
});
