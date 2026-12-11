import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import ts from "typescript";

// Scan lifecycle directories, including new files. Explicit exceptions are
// non-lifecycle editing paths and the store's own legacy implementation.
const lifecycleRoots = [
  "app/api/tasks", "app/api/jobs", "app/api/decisions", "app/api/chains/recommend",
  "app/api/runs", "app/api/mentiko-mcp/ops/context/runs", "lib/tasks",
  "lib/decisions", "lib/runs", "lib/runner-v2", "lib/event-artifacts",
];
const nonLifecycle = new Set([
  "app/api/tasks/[id]/route.ts", "app/api/decisions/[id]/research/route.ts",
  "app/api/decisions/[id]/route.ts",
  "lib/tasks/task-store.ts", "lib/tasks/task-creation-service.ts",
  "lib/decisions/decision-run-results.ts",
]);
function sourceFiles(directory: string): string[] {
  return readdirSync(join(process.cwd(), directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && path.endsWith(".ts") && !/\.(test|spec|d)\.ts$/.test(path)
      && !path.includes("/__tests__/") && !nonLifecycle.has(path) ? [path] : [];
  });
}

function unconditionalUpdates(source: string, path: string): number[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const aliases = new Set(["taskUpdate"]);
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        !statement.moduleSpecifier.text.endsWith("task-store")) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
      if ((item.propertyName ?? item.name).text === "taskUpdate") aliases.add(item.name.text);
    }
  }
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      if ((ts.isIdentifier(fn) && aliases.has(fn.text)) ||
          (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression) &&
           namespaces.has(fn.expression.text) && fn.name.text === "taskUpdate")) {
        lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

test("lifecycle paths do not use unconditional taskUpdate", () => {
  const violations = lifecycleRoots.flatMap(sourceFiles).flatMap((path) =>
    unconditionalUpdates(readFileSync(join(process.cwd(), path), "utf8"), path)
      .map((line) => `${path}:${line}`));
  expect(violations).toEqual([]);
});

test("the guard detects direct, renamed, and namespace calls", () => {
  expect(unconditionalUpdates(`
    import { taskUpdate as update } from "@/lib/tasks/task-store";
    import * as store from "@/lib/tasks/task-store";
    taskUpdate(); update(); store.taskUpdate();
  `, "sample.ts")).toHaveLength(3);
});
