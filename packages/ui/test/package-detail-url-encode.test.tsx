// Package detail, install history, journal and rollback requests percent-encode
// the package/install id in the URL, so an id with a reserved character still
// requests that one package or install instead of another path.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import {
  usePackageInfo,
  useInstallHistory,
  useJournalEntries,
  useRollbackInstall,
} from "../src/hooks/usePackageDetail.js";

const originalFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof vi.fn>;

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  fetchSpy = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 }));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("package detail URL encoding", () => {
  it("encodes a package id with a slash or question mark in usePackageInfo", async () => {
    renderHook(() => usePackageInfo("pkg/1?x"), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/packages/pkg%2F1%3Fx");
  });

  it("encodes the package id in the installs request", async () => {
    renderHook(() => useInstallHistory("pkg/1?x"), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/packages/pkg%2F1%3Fx/installs");
  });

  it("encodes the install id in the journal request", async () => {
    renderHook(() => useJournalEntries("inst#2"), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/packages/installs/inst%232/journal");
  });

  it("encodes the install id in the rollback request", async () => {
    const { result } = renderHook(() => useRollbackInstall("pkg-1"), { wrapper: makeWrapper() });
    result.current.mutate("inst#2");
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/packages/inst%232/rollback");
  });

  it("leaves a plain id unchanged", async () => {
    renderHook(() => usePackageInfo("pkg-1"), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe("/api/packages/pkg-1");
  });
});
