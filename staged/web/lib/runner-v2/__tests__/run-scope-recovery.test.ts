/** @jest-environment node */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAllScopedRunJsonPaths } from "@/lib/runner-v2/run-scope";

it("finds recovery jobs in each namespace, organization and project without walking workspaces", () => {
  const root = mkdtempSync(join(tmpdir(), "mentiko-recovery-scopes-"));
  const expected = [
    "namespaces/default/runs/run-a",
    "namespaces/team/orgs/engineering/runs/run-b",
    "namespaces/team/orgs/engineering/projects/project/runs/run-c",
    "namespaces/other/projects/project/runs/run-d",
  ].map((relative) => {
    const dir = join(root, relative);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "run.json");
    writeFileSync(path, "{}");
    return path;
  });
  const unrelated = join(root, "namespaces/team/workspaces/repo/runs/run-unrelated");
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, "run.json"), "{}");
  expect(discoverAllScopedRunJsonPaths(root, join(root, "namespaces/default"))).toEqual(expected.sort());
  const configured = join(root, "custom-runs", "run-custom");
  mkdirSync(configured, { recursive: true });
  writeFileSync(join(configured, "run.json"), "{}");
  expect(discoverAllScopedRunJsonPaths(root, join(root, "namespaces/default"), join(root, "custom-runs")))
    .toEqual([...expected, join(configured, "run.json")].sort());
});
