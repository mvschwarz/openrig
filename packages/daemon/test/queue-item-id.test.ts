import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const randomBytes = vi.hoisted(() => vi.fn());

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomBytes };
});

import { newQitemId } from "../src/domain/queue-repository.js";

/**
 * The suffix comes from `randomBytes`, not `Math.random()`, and the id keeps its
 * `qitem-<14-digit UTC stamp>-<8 hex>` shape. An id is an identifier rather than a secret, so these
 * tests pin where the bytes come from and the shape; none of them claims that guessing an id is
 * impossible.
 */
describe("newQitemId", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T12:34:56.789Z"));
    randomBytes.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks randomBytes for four bytes and renders them as the suffix", () => {
    randomBytes.mockReturnValue(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    expect(newQitemId()).toBe("qitem-20261206123456-deadbeef");
    expect(randomBytes).toHaveBeenCalledTimes(1);
    expect(randomBytes).toHaveBeenCalledWith(4);
  });

  it("uses the UTC stamp of the current second", () => {
    randomBytes.mockReturnValue(Buffer.from([0x00, 0x00, 0x00, 0x01]));
    expect(newQitemId()).toBe("qitem-20261206123456-00000001");
  });

  it("keeps the qitem-<14-digit UTC stamp>-<8 hex> shape", () => {
    randomBytes.mockReturnValue(Buffer.from([0x01, 0x23, 0x45, 0x67]));
    expect(newQitemId()).toMatch(/^qitem-\d{14}-[0-9a-f]{8}$/);
  });

  it("takes a fresh draw for each id", () => {
    randomBytes
      .mockReturnValueOnce(Buffer.from([0x00, 0x00, 0x00, 0x01]))
      .mockReturnValueOnce(Buffer.from([0x00, 0x00, 0x00, 0x02]));
    expect(newQitemId()).toBe("qitem-20261206123456-00000001");
    expect(newQitemId()).toBe("qitem-20261206123456-00000002");
    expect(randomBytes).toHaveBeenCalledTimes(2);
  });
});