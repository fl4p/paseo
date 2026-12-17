import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findAgyPidLogFile,
  formatBackoffDelay,
  parseAgyRetryLogLine,
  parseGoDurationMs,
  resolveAgyLogDir,
  summarizeRetryError,
} from "./retry-backoff.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseGoDurationMs", () => {
  it("parses standard Go time.Duration outputs", () => {
    expect(parseGoDurationMs("4s")).toBe(4_000);
    expect(parseGoDurationMs("4.959014872s")).toBeCloseTo(4_959.014872, 4);
    expect(parseGoDurationMs("1m5.5s")).toBe(65_500);
    expect(parseGoDurationMs("500ms")).toBe(500);
    expect(parseGoDurationMs("250µs")).toBeCloseTo(0.25, 6);
    expect(parseGoDurationMs("2h3m4s")).toBe(7_384_000);
  });

  it("rejects empty or malformed strings", () => {
    expect(parseGoDurationMs("")).toBeNull();
    expect(parseGoDurationMs("soon")).toBeNull();
    expect(parseGoDurationMs("4x")).toBeNull();
    expect(parseGoDurationMs("4s trailing")).toBeNull();
  });
});

describe("formatBackoffDelay", () => {
  it("formats sub-second, second, and minute delays concisely", () => {
    expect(formatBackoffDelay(0)).toBe("<1s");
    expect(formatBackoffDelay(450)).toBe("450ms");
    expect(formatBackoffDelay(999.6)).toBe("1s");
    expect(formatBackoffDelay(4_000)).toBe("4s");
    expect(formatBackoffDelay(4_959.01)).toBe("5s");
    expect(formatBackoffDelay(12_958)).toBe("13s");
    expect(formatBackoffDelay(60_000)).toBe("1m");
    expect(formatBackoffDelay(65_400)).toBe("1m 5s");
  });
});

describe("summarizeRetryError", () => {
  it("extracts status and HTTP code from Vertex and Cloud Code errors", () => {
    expect(
      summarizeRetryError(
        "RESOURCE_EXHAUSTED (code 429): Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.",
      ),
    ).toBe("429 RESOURCE_EXHAUSTED");
    expect(summarizeRetryError("UNAVAILABLE (code 503): Service unavailable.")).toBe(
      "503 UNAVAILABLE",
    );
  });

  it("falls back to HTTP status or stripped first sentence for other errors", () => {
    expect(summarizeRetryError("upstream returned HTTP 502 while streaming")).toBe("HTTP 502");
    expect(
      summarizeRetryError(
        "Connection reset by peer. Please refer to https://example.com/help for details.",
      ),
    ).toBe("Connection reset by peer");
  });
});

describe("parseAgyRetryLogLine", () => {
  it("parses real agy machine_generate retry log lines with nested parentheses", () => {
    const line =
      "I1217 17:43:18.254804   29063 machine_generate.go:598] Run: attempt 2 failed (RESOURCE_EXHAUSTED (code 429): Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.), retrying in 4.959014872s";
    const parsed = parseAgyRetryLogLine(line);
    expect(parsed).toEqual({
      attempt: 2,
      rawError:
        "RESOURCE_EXHAUSTED (code 429): Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.",
      delayMs: expect.closeTo(4_959.014872, 4),
    });
  });

  it("ignores unrelated glog lines", () => {
    expect(
      parseAgyRetryLogLine(
        "I1217 17:59:30.165082 53161 http_helpers.go:844] URL: https://aiplatform.googleapis.com/...",
      ),
    ).toBeNull();
    expect(
      parseAgyRetryLogLine(
        "E1217 17:45:49.873540 29063 errorreport.go:271] agent executor error: RESOURCE_EXHAUSTED",
      ),
    ).toBeNull();
  });
});

describe("resolveAgyLogDir and findAgyPidLogFile", () => {
  it("prefers ANTIGRAVITY_APP_DATA_DIR over HOME", () => {
    expect(
      resolveAgyLogDir({
        ANTIGRAVITY_APP_DATA_DIR: "/custom/agy",
        HOME: "/Users/example",
      }),
    ).toBe(path.join("/custom/agy", "log"));
    expect(resolveAgyLogDir({ HOME: "/Users/example" })).toBe(
      path.join("/Users/example", ".gemini", "antigravity-cli", "log"),
    );
  });

  it("finds only the log file matching the exact PID and picks newest on duplicates", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-agy-logdir-"));
    tempDirs.push(dir);
    const logDir = path.join(dir, "log");
    await mkdir(logDir, { recursive: true });

    await writeFile(path.join(logDir, "acp-server-20261217_120000-1234.log"), "other pid\n");
    await writeFile(path.join(logDir, "acp-server-20261217_120000-12345.log"), "other pid2\n");
    expect(await findAgyPidLogFile(logDir, 234)).toBeNull();

    const older = path.join(logDir, "acp-server-20261217_120000-9876.log");
    const newer = path.join(logDir, "acp-server-20261217_130000-9876.log");
    await writeFile(older, "old\n");
    await writeFile(newer, "new\n");
    const tOld = new Date("2026-12-17T12:00:00Z");
    const tNew = new Date("2026-12-17T13:00:00Z");
    await utimes(older, tOld, tOld);
    await utimes(newer, tNew, tNew);

    expect(await findAgyPidLogFile(logDir, 9876)).toBe(newer);
    expect(
      await findAgyPidLogFile(logDir, 9876, {
        minMtimeMs: new Date("2026-12-17T14:00:00Z").getTime(),
      }),
    ).toBeNull();
  });
});
