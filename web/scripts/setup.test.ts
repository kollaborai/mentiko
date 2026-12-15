import { spawnSync } from "child_process";

jest.mock("child_process", () => ({
  spawnSync: jest.fn(),
}));

jest.mock("fs", () => ({
  ...jest.requireActual("fs"),
  existsSync: jest.fn(() => false),
  readFileSync: jest.fn((path: string) =>
    String(path).endsWith("kollabor-engine-version") ? "0.16.1\n" : "",
  ),
  writeFileSync: jest.fn(),
}));

describe("npm run setup Kollabor engine pin", () => {
  beforeEach(() => {
    let engineVersion = "0.20.0";
    (spawnSync as jest.Mock).mockImplementation(
      (_command: string, args: string[]) => {
        if (args[0] === "-c" && args[1]?.includes("importlib.metadata")) {
          return { status: 0, stdout: `${engineVersion}\n`, stderr: "" };
        }
        if (args[0] === "-m" && args[1] === "pip") {
          engineVersion = "0.16.1";
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "-c" && args[1]?.includes("import kollabor_engine")) {
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "-c" && args[1]?.includes("import kollabor")) {
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    );
  });

  it("reinstalls an importable engine when its installed version differs from the repo pin", async () => {
    await import("./setup");

    expect(spawnSync).toHaveBeenCalledWith(
      "python",
      ["-m", "pip", "install", "--user", "kollabor-engine==0.16.1"],
      { stdio: "inherit" },
    );
  });
});
