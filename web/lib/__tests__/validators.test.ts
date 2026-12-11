import { validateChainConfig } from "../validators";

describe("validateChainConfig on_complete", () => {
  it.each([{}, 42, true, [], null])("rejects non-string value %p without throwing", (on_complete) => {
    const result = validateChainConfig({ on_complete });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      "on_complete: must be a string or one of: stop, notify, webhook, or chain:<name>",
    ]);
  });

  it.each(["stop", "notify", "webhook", "chain:deploy"])("accepts supported action %s", (on_complete) => {
    expect(validateChainConfig({ on_complete })).toEqual({ valid: true, errors: [] });
  });
});
