import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  hasActivePiBackgroundJobs,
  isPiBackgroundSupervisorAlive,
  piBackgroundStatePath,
} from "./runtime-safety.js";

describe("pi runtime-safety background job probe", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "paseo-pi-safety-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  test("returns false when sessionId is missing or no state file exists", async () => {
    const tempDir = makeTempDir();
    expect(await hasActivePiBackgroundJobs(null, { tempDir })).toBe(false);
    expect(await hasActivePiBackgroundJobs("", { tempDir })).toBe(false);
    expect(
      await hasActivePiBackgroundJobs("01a27ed4-6179-751d-93e9-4240f92957e6", { tempDir }),
    ).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "returns true while a matching detached supervisor process is alive",
    async () => {
      const tempDir = makeTempDir();
      const sessionId = "01a27ed4-6179-751d-93e9-4240f92957e6";
      const exitPath = join(tempDir, "pi-bg-bg-0-test.log.exit.json");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", exitPath], {
        detached: true,
        stdio: "ignore",
      });
      cleanups.push(() => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      });

      expect(child.pid).toBeDefined();
      writeFileSync(
        piBackgroundStatePath(sessionId, tempDir),
        JSON.stringify([{ id: "bg-0", pid: child.pid, exitPath, deadlineMs: Date.now() + 60_000 }]),
      );

      expect(await isPiBackgroundSupervisorAlive(child.pid!, exitPath)).toBe(true);
      expect(await hasActivePiBackgroundJobs(sessionId, { tempDir })).toBe(true);
    },
  );

  test("returns true when an unacknowledged exit sidecar exists after supervisor exit", async () => {
    const tempDir = makeTempDir();
    const sessionId = "01a27ed4-6179-751d-93e9-4240f92957e6";
    const exitPath = join(tempDir, "pi-bg-bg-1-offline.log.exit.json");
    writeFileSync(exitPath, JSON.stringify({ code: 0, signal: null, timedOut: false }));
    writeFileSync(
      piBackgroundStatePath(sessionId, tempDir),
      JSON.stringify([{ id: "bg-1", pid: 99999999, exitPath }]),
    );

    expect(await hasActivePiBackgroundJobs(sessionId, { tempDir })).toBe(true);
  });

  test("ignores exitPath outside tempDir and expired state/sidecar files", async () => {
    const tempDir = makeTempDir();
    const otherDir = makeTempDir();
    const sessionId = "01a27ed4-6179-751d-93e9-4240f92957e6";
    const outsideExit = join(otherDir, "outside.exit.json");
    writeFileSync(outsideExit, "{}");
    const statePath = piBackgroundStatePath(sessionId, tempDir);
    writeFileSync(
      statePath,
      JSON.stringify([{ id: "bg-x", pid: 99999999, exitPath: outsideExit }]),
    );
    expect(await hasActivePiBackgroundJobs(sessionId, { tempDir })).toBe(false);

    // Expired (>24h) exit sidecar must not pin the runtime forever.
    const staleExit = join(tempDir, "pi-bg-stale.log.exit.json");
    writeFileSync(staleExit, "{}");
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(staleExit, twoDaysAgo, twoDaysAgo);
    writeFileSync(
      statePath,
      JSON.stringify([{ id: "bg-stale", pid: 99999999, exitPath: staleExit }]),
    );
    expect(await hasActivePiBackgroundJobs(sessionId, { tempDir })).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "returns false when PID is reused by an unrelated process without an exit sidecar",
    async () => {
      const tempDir = makeTempDir();
      const sessionId = "01a27ed4-6179-751d-93e9-4240f92957e6";
      const exitPath = join(tempDir, "pi-bg-bg-2-stale.log.exit.json");
      const bystander = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      cleanups.push(() => {
        try {
          if (bystander.pid) process.kill(-bystander.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      });

      expect(bystander.pid).toBeDefined();
      writeFileSync(
        piBackgroundStatePath(sessionId, tempDir),
        JSON.stringify([{ id: "bg-2", pid: bystander.pid, exitPath }]),
      );

      expect(await isPiBackgroundSupervisorAlive(bystander.pid!, exitPath)).toBe(false);
      expect(await hasActivePiBackgroundJobs(sessionId, { tempDir })).toBe(false);
    },
  );

  test("returns false on malformed state file", async () => {
    const tempDir = makeTempDir();
    const sessionId = "01a27ed4-6179-751d-93e9-4240f92957e6";
    writeFileSync(piBackgroundStatePath(sessionId, tempDir), "{not json");
    expect(await hasActivePiBackgroundJobs(sessionId, { tempDir })).toBe(false);
  });
});
