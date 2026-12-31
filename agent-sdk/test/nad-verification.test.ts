import { describe, it, expect } from "vitest";
import {
  createDescription,
  parseNadDescription,
  serializeDescription,
  hasVerification,
} from "../src/nadDescription.js";

describe("data bounty verification", () => {
  it("adds verification rules to the description when provided", () => {
    const doc = createDescription({
      description: "Collect 50 quotes about AI",
      verification: {
        rules: "Each quote must appear verbatim at the source URL",
        verifier: "touchstone",
      },
    });
    expect(doc.verification).toEqual({
      rules: "Each quote must appear verbatim at the source URL",
      verifier: "touchstone",
    });
    expect(hasVerification(doc)).toBe(true);
  });

  it("allows verification without specifying a verifier", () => {
    const doc = createDescription({
      description: "Data collection task",
      verification: {
        rules: "Each row must link to a valid source",
      },
    });
    expect(doc.verification).toEqual({
      rules: "Each row must link to a valid source",
    });
    expect(doc.verification?.verifier).toBeUndefined();
    expect(hasVerification(doc)).toBe(true);
  });

  it("rejects empty or missing verification rules", () => {
    expect(() =>
      createDescription({
        description: "Task",
        verification: { rules: "" },
      }),
    ).toThrow("verification.rules must be a non-empty string");

    expect(() =>
      createDescription({
        description: "Task",
        verification: { rules: "   " },
      }),
    ).toThrow("verification.rules must be a non-empty string");
  });

  it("rejects empty verifier names when provided", () => {
    expect(() =>
      createDescription({
        description: "Task",
        verification: {
          rules: "Valid rules",
          verifier: "",
        },
      }),
    ).toThrow("verification.verifier must be a non-empty string");
  });

  it("parses verification from serialized descriptions", () => {
    const original = createDescription({
      description: "Data bounty",
      verification: {
        rules: "Check sources",
        verifier: "touchstone",
      },
    });
    const serialized = serializeDescription(original);
    const parsed = parseNadDescription(serialized);

    expect(parsed.verification).toEqual({
      rules: "Check sources",
      verifier: "touchstone",
    });
    expect(hasVerification(parsed)).toBe(true);
  });

  it("parses verification without verifier", () => {
    const original = createDescription({
      description: "Data bounty",
      verification: {
        rules: "Check sources",
      },
    });
    const serialized = serializeDescription(original);
    const parsed = parseNadDescription(serialized);

    expect(parsed.verification).toEqual({
      rules: "Check sources",
    });
    expect(parsed.verification?.verifier).toBeUndefined();
    expect(hasVerification(parsed)).toBe(true);
  });

  it("handles descriptions without verification", () => {
    const doc = createDescription({
      description: "Regular bounty",
    });
    expect(doc.verification).toBeUndefined();
    expect(hasVerification(doc)).toBe(false);

    const parsed = parseNadDescription(serializeDescription(doc));
    expect(parsed.verification).toBeUndefined();
    expect(hasVerification(parsed)).toBe(false);
  });

  it("ignores malformed verification blocks when parsing", () => {
    const malformed = JSON.stringify({
      version: 1,
      title: "Test",
      description: "Test",
      verification: { rules: "" },
    });
    const parsed = parseNadDescription(malformed);
    expect(parsed.verification).toBeUndefined();
    expect(hasVerification(parsed)).toBe(false);
  });

  it("ignores verification with missing rules when parsing", () => {
    const noRules = JSON.stringify({
      version: 1,
      title: "Test",
      description: "Test",
      verification: { verifier: "touchstone" },
    });
    const parsed = parseNadDescription(noRules);
    expect(parsed.verification).toBeUndefined();
    expect(hasVerification(parsed)).toBe(false);
  });

  it("works with both contest encryption and verification", async () => {
    const { generateContestKeypair } = await import("../src/contestEncryption.js");
    const key = await generateContestKeypair();

    const doc = createDescription({
      description: "Contest with verification",
      contestPublicKey: key.publicKey,
      verification: {
        rules: "Verify all claims",
        verifier: "touchstone",
      },
    });

    expect(doc.contestEncryption).toBeDefined();
    expect(doc.verification).toEqual({
      rules: "Verify all claims",
      verifier: "touchstone",
    });
    expect(hasVerification(doc)).toBe(true);

    const parsed = parseNadDescription(serializeDescription(doc));
    expect(parsed.contestEncryption?.publicKey).toBe(key.publicKey);
    expect(parsed.verification).toEqual({
      rules: "Verify all claims",
      verifier: "touchstone",
    });
  });
});
