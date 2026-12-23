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
  let engineVersion: string;
  let engineImportable: boolean;

  beforeEach(() => {
    jest.resetModules();
    engineVersion = "0.20.0";
    engineImportable = true;
    const spawnSyncMock = jest.requireMock("child_process").spawnSync as jest.Mock;
    spawnSyncMock.mockImplementation(
      (_command: string, args: string[]) => {
        if (args[0] === "-c" && args[1]?.includes("importlib.metadata")) {
          return { status: 0, stdout: `${engineVersion}\n`, stderr: "" };
        }
        if (args[0] === "-m" && args[1] === "pip") {
          engineVersion = "0.16.1";
          engineImportable = true;
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "-c" && args[1]?.includes("import kollabor_engine")) {
          return { status: engineImportable ? 0 : 1, stdout: "", stderr: "" };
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

    expect(jest.requireMock("child_process").spawnSync).toHaveBeenCalledWith(
      "python",
      ["-m", "pip", "install", "--user", "kollabor-engine==0.16.1"],
      { stdio: "inherit" },
    );
  });

  it("reinstalls the pinned engine when its module cannot import", async () => {
    engineVersion = "0.16.1";
    engineImportable = false;

    await import("./setup");

    expect(jest.requireMock("child_process").spawnSync).toHaveBeenCalledWith(
      "python",
      ["-m", "pip", "install", "--user", "kollabor-engine==0.16.1"],
      { stdio: "inherit" },
    );
  });
});
