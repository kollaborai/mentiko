import { NextRequest } from "next/server";
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, realpathSync } from "fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import config, { nsPath } from "@/lib/config";
import { checkAuth } from "@/lib/auth/api-auth";
import { getNamespaceConfig, getNamespaceIdFromRequest } from "@/lib/namespace-config";
import { Unauthorized, BadRequest, NotFound } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";

export const dynamic = "force-dynamic";

interface Rating {
  average: number;
  count: number;
  distribution: Record<number, number>;
  use_count?: number;
}

interface TemplateRatings {
  [templateId: string]: Rating;
}

function getRatings(namespaceId: string): TemplateRatings {
  const file = nsPath(namespaceId, "ratings.json");
  if (existsSync(file)) {
    try {
      const content = readFileSync(file, "utf-8");
      return JSON.parse(content);
    } catch {
      return {};
    }
  }
  return {};
}

function saveRatings(ratings: TemplateRatings, namespaceId: string) {
  writeFileSync(nsPath(namespaceId, "ratings.json"), JSON.stringify(ratings, null, 2));
}

interface Context {
  params: Promise<{ id: string }>;
}

export const POST = withErrorHandling(async (request: NextRequest, context: Context) => {
  if (!(await checkAuth(request))) {
    throw new Unauthorized();
  }

  const namespaceConfig = await getNamespaceConfig(request);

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
  let templateDir: string;
  if (parts[0] === "community" && ["chains", "templates"].includes(parts[1]) && parts.length === 3) {
    // community/{chains|templates}/{slug} -> ~/.mentiko/marketplace/{chains|templates}/{slug}
    rootDir = join(config.globalRoot, "marketplace");
    const subPath = parts.slice(1).join("/");
    templateDir = resolve(rootDir, subPath);
  } else {
    if (parts.length !== 2 || !["examples", "templates"].includes(parts[0])) {
      throw new BadRequest("Invalid template id");
    }
    const [source, dirName] = parts;
    rootDir = source === "examples"
      ? join(config.root, "examples")
      : join(config.root, "templates");
    templateDir = resolve(rootDir, dirName);
  }

  const relativePath = relative(rootDir, templateDir);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new BadRequest("Invalid template id");
  }

  const slug = parts[parts.length - 1];
  const chainPath = join(templateDir, "chain.json");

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

  const readmePath = join(templateDir, "README.md");
  let realReadmePath: string | undefined;
  if (existsSync(readmePath)) {
    realReadmePath = realpathSync(readmePath);
    const realRelativeReadmePath = relative(realRootDir, realReadmePath);
    if (realRelativeReadmePath === ".." || realRelativeReadmePath.startsWith(`..${sep}`) || isAbsolute(realRelativeReadmePath)) {
      throw new BadRequest("Invalid template id");
    }
  }

  // generate unique id for namespace chain
  const baseId = slug.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let uniqueId = baseId;
  let counter = 1;

  while (existsSync(join(namespaceConfig.chainsDir, uniqueId))) {
    uniqueId = `${baseId}-${counter++}`;
  }

  const targetDir = join(namespaceConfig.chainsDir, uniqueId);
  mkdirSync(targetDir, { recursive: true });

  // copy chain.json to namespace chains
  writeFileSync(join(targetDir, "chain.json"), JSON.stringify(chain, null, 2));

  // copy README if exists
  if (realReadmePath) {
    copyFileSync(realReadmePath, join(targetDir, "README.md"));
  }

  // increment use count
  const namespaceId = await getNamespaceIdFromRequest(request);
  const ratings = getRatings(namespaceId);
  if (!ratings[id]) {
    ratings[id] = { average: 0, count: 0, distribution: {}, use_count: 0 };
  }
  ratings[id].use_count = (ratings[id].use_count || 0) + 1;
  saveRatings(ratings, namespaceId);

  // return UI-format chain
  const uiChain = {
    id: uniqueId,
    name: chain.name || uniqueId,
    description: chain.description || "",
    version: chain.version || "1.0",
    agentCount: chain.agents?.length || 0,
    cli: chain.config?.cli || config.cliBin,
    monitor: chain.config?.monitor ?? true,
    maxRounds: chain.config?.max_rounds,
    onComplete: chain.config?.on_complete,
    agents: (chain.agents || []).map((a: unknown) => ({
      id: (a as { id?: string }).id || "",
      name: (a as { name?: string }).name || "",
      role: (a as { role?: string }).role || "",
      triggers: (a as { triggers?: string[] }).triggers || [],
      emits: (a as { emits?: string }).emits || "",
    })),
  };

  return apiSuccess({ chain: uiChain });
});
