import { describe, expect, it } from "vitest";
import {
  TOOL_TRANSCRIPT_OUTPUT_MAX_CHARS,
  toolOutputRawEchoSignature,
} from "./event-projector-tool-output.js";

describe("toolOutputRawEchoSignature", () => {
  it("does not split a surrogate pair at the transcript budget (raw .slice would)", () => {
    // High surrogate of 😀 lands at index 9999; raw slice(0, 10000) keeps it.
    const text = `${"a".repeat(9_999)}😀${"a".repeat(400)}`;
    const broken = text.slice(0, TOOL_TRANSCRIPT_OUTPUT_MAX_CHARS);
    expect(broken).toMatch(/[\uD800-\uDFFF]/);
    expect(broken.charCodeAt(broken.length - 1)).toBe(0xd83d);

    const signature = toolOutputRawEchoSignature(text);
    expect(signature).toBeDefined();
    expect(signature!.rawLength).toBe(text.length);
    expect(signature!.rawPrefix).not.toMatch(/[\uD800-\uDFFF]/);
    expect(signature!.rawPrefix.endsWith("😀")).toBe(false);
    expect(signature!.rawPrefix).toBe("a".repeat(9_999));
  });
});
