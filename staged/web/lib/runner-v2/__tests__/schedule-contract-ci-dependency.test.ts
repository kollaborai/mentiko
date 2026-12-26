import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("schedule contract CI dependencies", () => {
  it("installs croniter in the web Jest job", () => {
    const workflow = readFileSync(join(process.cwd(), "..", ".github", "workflows", "ci.yml"), "utf8");
    const webTestJob = workflow.split("\n  root-tests:")[0];
    expect(webTestJob).toMatch(/- name: Install croniter\s+run: python3 -m pip install croniter==6\.0\.0/);
  });
});
