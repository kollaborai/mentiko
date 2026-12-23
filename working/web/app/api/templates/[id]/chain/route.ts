import { NextRequest } from "next/server";
import { readFileSync, existsSync, realpathSync } from "fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import config from "@/lib/config";
import { checkAuth } from "@/lib/auth/api-auth";
import { Unauthorized, BadRequest, NotFound } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";

export const dynamic = "force-dynamic";

interface Context {
  params: Promise<{ id: string }>;
}

export const GET = withErrorHandling(async (request: NextRequest, context: Context) => {
  if (!(await checkAuth(request))) {
    throw new Unauthorized();
  }

  const { id } = await context.params;
  let decodedId: string;
  try {
    decodedId = decodeURIComponent(id);
  } catch {
    throw new BadRequest("Invalid template id");
  }
  const parts = decodedId.split("/");

  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new BadRequest("Invalid template id");
  }

  if (parts.length < 2) {
    throw new BadRequest("Invalid template id");
  }

  let rootDir: string;
  let chainPath: string;
  if (parts[0] === "community" && ["chains", "templates"].includes(parts[1]) && parts.length === 3) {
    // community/{chains|templates}/{slug} -> ~/.mentiko/marketplace/{chains|templates}/{slug}/chain.json
    rootDir = join(config.globalRoot, "marketplace");
    const subPath = parts.slice(1).join("/");
    chainPath = resolve(rootDir, subPath, "chain.json");
  } else {
    if (parts.length !== 2 || !["examples", "templates"].includes(parts[0])) {
      throw new BadRequest("Invalid template id");
    }
    const [source, dirName] = parts;
    rootDir = source === "examples"
      ? join(config.root, "examples")
      : join(config.root, "templates");
    chainPath = resolve(rootDir, dirName, "chain.json");
  }

  const relativePath = relative(rootDir, chainPath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new BadRequest("Invalid template id");
  }

  if (!existsSync(chainPath)) {
    throw new NotFound("Template", id);
  }

  const realRootDir = realpathSync(rootDir);
  const realChainPath = realpathSync(chainPath);
  const realRelativePath = relative(realRootDir, realChainPath);
  if (realRelativePath === ".." || realRelativePath.startsWith(`..${sep}`) || isAbsolute(realRelativePath)) {
    throw new BadRequest("Invalid template id");
  }

  const chain = JSON.parse(readFileSync(realChainPath, "utf-8"));

  return apiSuccess({ chain });
});
