import { NextRequest } from "next/server";
import { checkAuth } from "@/lib/auth/api-auth";
import { getNamespaceConfig } from "@/lib/namespace-config";
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from "fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { Unauthorized, BadRequest, NotFound } from "@/lib/api-errors";
import { withErrorHandling, apiSuccess } from "@/lib/api-response";

export const dynamic = "force-dynamic";

export const POST = withErrorHandling(async (request: NextRequest) => {
  if (!(await checkAuth(request))) {
    throw new Unauthorized();
  }

  const body = await request.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new BadRequest("Request body must be an object");
  }
  const { chainId, name, description, category, tags } = body;

  if (typeof chainId !== "string" || !chainId.trim()) {
    throw new BadRequest("chainId must be a non-empty string");
  }

  const { chainsDir, templatesDir } = await getNamespaceConfig(request);

  // Read the chain file
  const chainPath = resolve(chainsDir, chainId, "chain.json");
  const chainRelativePath = relative(chainsDir, chainPath);
  if (chainRelativePath === ".." || chainRelativePath.startsWith(`..${sep}`) || isAbsolute(chainRelativePath)) {
    throw new BadRequest("Invalid chainId");
  }
  if (!existsSync(chainPath)) {
    throw new NotFound("Chain", chainId);
  }

  const realChainsDir = realpathSync(chainsDir);
  const realChainPath = realpathSync(chainPath);
  const realChainRelativePath = relative(realChainsDir, realChainPath);
  if (realChainRelativePath === ".." || realChainRelativePath.startsWith(`..${sep}`) || isAbsolute(realChainRelativePath)) {
    throw new BadRequest("Invalid chainId");
  }

  const chainContent = readFileSync(realChainPath, "utf-8");
  const chainData = JSON.parse(chainContent);

  // Generate slug from name or use chain id
  const slug = name
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || chainId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!slug) {
    throw new BadRequest("Could not create a template slug from the chain ID");
  }

  // Create template directory
  const templateDir = resolve(templatesDir, slug);
  const templateRelativePath = relative(templatesDir, templateDir);
  if (templateRelativePath === ".." || templateRelativePath.startsWith(`..${sep}`) || isAbsolute(templateRelativePath)) {
    throw new BadRequest("Invalid template slug");
  }
  if (!existsSync(templateDir)) {
    mkdirSync(templateDir, { recursive: true });
  }

  const realTemplatesDir = realpathSync(templatesDir);
  const realTemplateDir = realpathSync(templateDir);
  const realTemplateRelativePath = relative(realTemplatesDir, realTemplateDir);
  if (
    realTemplateRelativePath === ".." ||
    realTemplateRelativePath.startsWith(`..${sep}`) ||
    isAbsolute(realTemplateRelativePath)
  ) {
    throw new BadRequest("Invalid template slug");
  }

  // Create template metadata
  const template = {
    id: `template/${slug}`,
    slug,
    name: name || chainData.name || chainId,
    description: description || chainData.description || "",
    category: category || "general",
    tags: tags?.split(",").map((t: string) => t.trim()).filter(Boolean) || [],
    chain: chainData,
    createdAt: new Date().toISOString(),
    author: "user",
  };

  // Write template file
  writeFileSync(join(realTemplateDir, "template.json"), JSON.stringify(template, null, 2));

  // Copy chain.json for compatibility
  writeFileSync(join(realTemplateDir, "chain.json"), JSON.stringify(chainData, null, 2));

  return apiSuccess({ template });
});

// GET is handled by /api/templates/list/route.ts
export const GET = withErrorHandling(async (request: NextRequest) => {
  if (!(await checkAuth(request))) {
    throw new Unauthorized();
  }

  const { templatesDir } = await getNamespaceConfig(request);

  if (!existsSync(templatesDir)) {
    return apiSuccess({ templates: [] });
  }

  const { readdirSync, readFileSync } = await import("fs");
  const templates = [];

  const entries = readdirSync(templatesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const templatePath = join(templatesDir, entry.name, "template.json");
    if (!existsSync(templatePath)) continue;

    try {
      const content = readFileSync(templatePath, "utf-8");
      const template = JSON.parse(content);
      templates.push(template);
    } catch {
      // skip malformed entries
    }
  }

  return apiSuccess({ templates });
});
