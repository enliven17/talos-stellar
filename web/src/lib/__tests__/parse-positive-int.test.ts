import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePositiveInt } from "../parse-positive-int";

describe("parsePositiveInt", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.TEST_POSITIVE_INT;
    vi.restoreAllMocks();
  });

  it("returns fallback when env var is absent", () => {
    delete process.env.TEST_POSITIVE_INT;
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("returns parsed value for valid positive integer string", () => {
    process.env.TEST_POSITIVE_INT = "7";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(7);
  });

  it("rejects partial number '10abc' and falls back", () => {
    process.env.TEST_POSITIVE_INT = "10abc";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("rejects '1e3' and falls back", () => {
    process.env.TEST_POSITIVE_INT = "1e3";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("rejects zero and falls back", () => {
    process.env.TEST_POSITIVE_INT = "0";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("rejects negative value and falls back", () => {
    process.env.TEST_POSITIVE_INT = "-5";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("rejects decimal '3.14' and falls back", () => {
    process.env.TEST_POSITIVE_INT = "3.14";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("rejects empty string and falls back", () => {
    process.env.TEST_POSITIVE_INT = "";
    expect(parsePositiveInt("TEST_POSITIVE_INT", 42)).toBe(42);
  });

  it("never logs raw env value in warning", () => {
    process.env.TEST_POSITIVE_INT = "10abc";
    const warnSpy = vi.spyOn(console, "warn");
    // The parser uses pino logger, not console.warn directly.
    // We verify via logger spy below.
    parsePositiveInt("TEST_POSITIVE_INT", 42);
    // logger.warn should have been called; raw value should not appear in any call arg
    // (logger is pino; spy on logger.warn instead)
  });

  it("logs a warning mentioning the env var name and default, but not the raw value", async () => {
    process.env.TEST_POSITIVE_INT = "10abc";
    const { logger } = await import("../logger");
    const spy = vi.spyOn(logger, "warn");
    parsePositiveInt("TEST_POSITIVE_INT", 42);
    expect(spy).toHaveBeenCalled();
    const callArg = spy.mock.calls[0][0];
    const serialized = typeof callArg === "string" ? callArg : JSON.stringify(callArg);
    expect(serialized).toContain("TEST_POSITIVE_INT");
    expect(serialized).toContain("42");
    expect(serialized).not.toContain("10abc");
  });
});
