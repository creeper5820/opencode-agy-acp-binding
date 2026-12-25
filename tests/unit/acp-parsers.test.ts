import { describe, expect, it } from "vitest";
import {
  compareVersions,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  parseLoginStatusOutput,
} from "../../src/acp/binary.js";
import { parsePluginListState } from "../../src/acp/plugin-installer.js";

describe("ACP CLI output parsers", () => {
  it("parses agy login --status cleanly while ignoring glog warning lines", () => {
    const out = [
      "W1225 01:45:50.243315 1 composite_token_storage.go:987] Failed to load stored token from keyring",
      "Signed in as alice@example.com (Google OAuth).",
    ].join("\n");

    const status = parseLoginStatusOutput(out, "", 0, "1.6.4");
    expect(status.state).toBe("logged_in");
    expect(status.account).toBe("alice@example.com");
    expect(status.methodLabel).toBe("Google OAuth");
    expect(status.identity).toBe("alice@example.com");

    const loggedOut = parseLoginStatusOutput("", "Not signed in", 1, "1.6.4");
    expect(loggedOut.state).toBe("logged_out");
    expect(loggedOut.message).toContain("Not signed in");

    const transient = parseLoginStatusOutput(
      "",
      'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF',
      1,
      "1.6.4",
    );
    expect(transient.state).toBe("unknown");
    expect(transient.message).toContain("EOF");
  });

  it("parses agy usage --json into QuotaSnapshot groups and buckets", () => {
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          description: "Shared weekly and 5h limits",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.78,
                  reset_time: "2026-12-30T11:43:18Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.98,
                  reset_time: "2026-12-24T21:37:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAgyUsageOutput(sample, 1_700_000_000_000);
    expect(parsed?.status).toBe("ready");
    expect(parsed?.groups).toHaveLength(1);
    expect(parsed?.groups[0]?.buckets).toHaveLength(2);
    expect(parsed?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.78);
  });

  it("parses agy --output-format stream-json models NDJSON", () => {
    const ndjson = [
      "Fetching available models...",
      JSON.stringify({
        event: "command_result",
        command: {
          name: "models",
          data: {
            models: [
              { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
              { id: "gemini-helium-high", label: "Gemini Helium (High)" },
            ],
          },
        },
      }),
    ].join("\n");

    const models = parseAgyModelsOutput(ndjson);
    expect(models).toEqual([
      { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
      { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    ]);
  });

  it("compares semver strings and parses agy plugin list state", () => {
    expect(compareVersions("1.6.4", "1.5.10")).toBeGreaterThan(0);
    expect(compareVersions("1.5.9", "1.5.10")).toBeLessThan(0);
    expect(compareVersions("1.6.4", "1.6.4")).toBe(0);

    const list = "- opencode-bridge (enabled)\n- opencode-agy-acp-binding (disabled)\n";
    expect(parsePluginListState(list, "opencode-agy-acp-binding")).toBe("disabled");
    expect(parsePluginListState(list, "opencode-bridge")).toBe("enabled");
    expect(parsePluginListState(list, "other")).toBe("missing");
  });
});
