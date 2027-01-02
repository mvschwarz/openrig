// The slice doc and proof-asset URLs keep a document's path intact: every
// segment is percent-encoded, so a file name with "?", "#" or "%" arrives at
// the daemon as that name and not as a query, a fragment or a broken escape.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { proofAssetUrl, useSliceDoc } from "../src/hooks/useSlices.js";

const originalFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof vi.fn>;

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ relPath: "x", content: "" }), { status: 200 }));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("proofAssetUrl", () => {
  it("encodes ? and # in a document path so the request path keeps the file name", () => {
    expect(proofAssetUrl("my-slice", "a?b.md")).toBe("/api/slices/my-slice/proof-asset/a%3Fb.md");
    expect(proofAssetUrl("my-slice", "notes/why#1.md")).toBe("/api/slices/my-slice/proof-asset/notes/why%231.md");
  });

  it("keeps the path separators between segments", () => {
    expect(proofAssetUrl("my-slice", "screenshots/shot 1.png")).toBe("/api/slices/my-slice/proof-asset/screenshots/shot%201.png");
  });
});

describe("useSliceDoc", () => {
  it("requests a document whose name has ? or # as that file, not a query or fragment", async () => {
    renderHook(() => useSliceDoc("my-slice", "notes/why#1.md"), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/slices/my-slice/doc/notes/why%231.md");
  });

  it("requests a plain document path as before", async () => {
    renderHook(() => useSliceDoc("my-slice", "IMPLEMENTATION-PRD.md"), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/slices/my-slice/doc/IMPLEMENTATION-PRD.md");
  });
});
