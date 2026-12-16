// The dashboard's hosts read and the network's machine directory: a machine the directory lists with no route from this daemon
// (status "unrouted") is never offered as a host to select or read, so the host level and the fleet read stay as they were.
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useHosts } from "../src/hooks/useHosts.js";

const mockFetch = vi.fn();
globalThis.fetch = mockFetch as unknown as typeof fetch;
afterEach(() => { cleanup(); mockFetch.mockReset(); });

function wrapper({ children }: { children: ReactNode }): ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const answer = (hosts: unknown[]) => new Response(JSON.stringify({ ownName: "home", selected: "local", hosts, pullReceivers: [], networks: [{ id: "net-1", state: "fresh" }] }),
  { status: 200, headers: { "Content-Type": "application/json" } });

describe("useHosts with a machine directory", () => {
  it("keeps paired machines and leaves out the ones the directory lists without a route", async () => {
    mockFetch.mockResolvedValueOnce(answer([
      { id: "box-b", machineId: "host-b", transport: "http", url: "http://10.0.0.2:7433", selected: false, status: "reachable", directory: [{ networkId: "net-1" }] },
      { id: "directory:host-c", machineId: "host-c", transport: null, status: "unrouted", terminal: false, directory: [{ networkId: "net-1" }] },
    ]));
    const { result } = renderHook(() => useHosts(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data!.hosts.map((h) => h.id)).toEqual(["box-b"]);
  });

  it("with no paired machine, a directory-only answer gives no hosts, so an empty registry keeps today's tree", async () => {
    mockFetch.mockResolvedValueOnce(answer([
      { id: "directory:host-c", machineId: "host-c", transport: null, status: "unrouted", terminal: false, directory: [{ networkId: "net-1" }] },
    ]));
    const { result } = renderHook(() => useHosts(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data!.hosts).toEqual([]);
  });
});
