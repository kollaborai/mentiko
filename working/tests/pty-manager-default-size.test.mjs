#!/usr/bin/env node
import assert from "node:assert/strict";
import { PtyManager } from "../lib/pty-manager.mjs";

const manager = new PtyManager();
try {
  manager.spawn("default-size", "/bin/sh", ["-c", "stty size"]);
  const session = manager.get("default-size");
  let output = "";
  const childSize = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("child size timed out")), 5000);
    session.proc.stdout.on("data", (data) => { output += data.toString(); });
    session.proc.once("exit", () => {
      clearTimeout(timeout);
      resolve(output.trim());
    });
  });

  assert.equal(session.info().terminalSize, "200x50");
  assert.equal(childSize, "50 200");
} finally {
  manager.destroyAll();
}
