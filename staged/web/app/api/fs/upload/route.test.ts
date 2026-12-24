/**
 * Regression tests for the upload route: archive extraction ran a shell string built from the
 * uploaded file name and the target folder.
 *
 * Runs the real handler with the real zip, unzip and tar. Auth and path validation are mocked; the
 * target is a temp folder. An uploaded name cannot hold a slash (the route keeps only its base name),
 * so the marker an injected command writes is a relative name. Each test runs with the temp folder as
 * its working directory, so the marker lands there.
 *
 * @jest-environment node
 */
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NextRequest } from "next/server";

jest.mock("@/lib/auth/api-auth", () => ({
  checkAuth: jest.fn().mockResolvedValue(true),
}));
jest.mock("@/lib/system/path-validation", () => ({
  // Accept the requested folder as given; containment is not what this test covers.
  resolveAndValidate: (rawPath: string) => rawPath,
  getAllowedRoots: jest.fn().mockResolvedValue([]),
}));

const MARKER = "shell-ran-here";
const EXTENSION = { zip: ".zip", tgz: ".tgz", tar: ".tar" } as const;
const MIME = { zip: "application/zip", tgz: "application/gzip", tar: "application/x-tar" } as const;

type Kind = keyof typeof EXTENSION;
type Routes = typeof import("@/app/api/fs/upload/route");

let routes: Routes;
let root: string;
let previousCwd: string;
let target: string;

beforeAll(async () => {
  routes = await import("@/app/api/fs/upload/route");
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "upload-test-"));
  target = join(root, "workspace");
  mkdirSync(target);
  previousCwd = process.cwd();
  process.chdir(root);
});

afterEach(() => {
  process.chdir(previousCwd);
  rmSync(root, { recursive: true, force: true });
});

// A real archive holding one file, hello.txt.
function archiveBytes(kind: Kind): Uint8Array<ArrayBuffer> {
  const src = join(root, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "hello.txt"), "hello\n");
  const out = join(root, `fixture${EXTENSION[kind]}`);
  if (kind === "zip") execFileSync("zip", ["-q", "-r", out, "."], { cwd: src });
  else if (kind === "tgz") execFileSync("tar", ["czf", out, "-C", src, "."]);
  else execFileSync("tar", ["cf", out, "-C", src, "."]);
  return Uint8Array.from(readFileSync(out));
}

function uploadReq(fileName: string, kind: Kind): NextRequest {
  const form = new FormData();
  form.append("file", new File([archiveBytes(kind)], fileName, { type: MIME[kind] }));
  form.append("extractTo", target);
  // The setup file replaces the global Request, so the route gets a request-shaped object: it only reads formData().
  return { formData: async () => form } as unknown as NextRequest;
}

describe("POST /api/fs/upload", () => {
  it.each(["zip", "tgz", "tar"] as const)("extracts a %s archive into a folder named after it", async (kind) => {
    const res = await routes.POST(uploadReq(`project${EXTENSION[kind]}`, kind));

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toMatchObject({ name: "project", fileCount: 1, path: join(target, "project") });
    expect(readFileSync(join(data.path, "hello.txt"), "utf8")).toBe("hello\n");
  });

  it.each(["zip", "tgz", "tar"] as const)(
    "extracts a %s archive whose name holds shell syntax, and runs none of it",
    async (kind) => {
      const name = `bad $(touch ${MARKER}) \`touch ${MARKER}\` it's${EXTENSION[kind]}`;

      const res = await routes.POST(uploadReq(name, kind));

      expect(existsSync(join(root, MARKER))).toBe(false);
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.name).toBe(`bad $(touch ${MARKER}) \`touch ${MARKER}\` it's`);
      expect(readFileSync(join(data.path, "hello.txt"), "utf8")).toBe("hello\n");
      // the temp copy of the upload is removed after extraction
      expect(readdirSync(tmpdir()).filter((entry) => entry.includes(MARKER))).toEqual([]);
    }
  );
});
