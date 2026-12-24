import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import RealtimeStatusBanner from "./RealtimeStatusBanner";

const mockUseRealtimeConnection = vi.hoisted(() => vi.fn());

vi.mock("../context/RealtimeConnectionContext", () => ({
  useRealtimeConnection: mockUseRealtimeConnection,
}));

const baseConnection = {
  reconnect: vi.fn(),
  reconnectInfo: null,
  report: null,
  readinessLoading: false,
  readinessError: null,
};

function connection(overrides: Record<string, unknown> = {}) {
  return { ...baseConnection, state: "connected", ...overrides };
}

describe("RealtimeStatusBanner", () => {
  beforeEach(() => {
    cleanup();
    mockUseRealtimeConnection.mockReturnValue(connection());
  });

  it("does not render warning bar when connected (shows live badge)", () => {
    mockUseRealtimeConnection.mockReturnValue(connection());
    render(<RealtimeStatusBanner />);
    expect(screen.getByText(/live updates/i)).toBeInTheDocument();
  });

  it("shows reconnecting state", () => {
    mockUseRealtimeConnection.mockReturnValue(
      connection({
        state: "reconnecting",
        reconnectInfo: { attempt: 1, maxAttempts: 5, nextRetryMs: 2000 },
      }),
    );
    render(<RealtimeStatusBanner />);
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
  });

  it("shows retry countdown and calls reconnect", () => {
    const reconnect = vi.fn();
    mockUseRealtimeConnection.mockReturnValue({
      state: "reconnecting",
      reconnect,
      reconnectInfo: { attempt: 2, maxAttempts: 5, nextRetryMs: 4200 },
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
    render(<RealtimeStatusBanner />);
    expect(screen.getByText(/reconnecting \(2\/5\)/i)).toBeInTheDocument();
    expect(screen.getByText(/retrying in about 4s/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("shows restrained styling when live updates are paused", () => {
    mockUseRealtimeConnection.mockReturnValue({
      state: "paused",
      reconnect: vi.fn(),
      reconnectInfo: null,
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
    render(<RealtimeStatusBanner />);
    const banner = screen.getByRole("alert");
    expect(screen.getByText(/live updates paused/i)).toBeInTheDocument();
    expect(banner.className).toContain("slate");
  });

  it("shows disconnected styling", () => {
    mockUseRealtimeConnection.mockReturnValue({
      state: "disconnected",
      reconnect: vi.fn(),
      reconnectInfo: null,
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
    render(<RealtimeStatusBanner />);
    const banner = screen.getByRole("alert");
    expect(screen.getByText(/live updates disconnected/i)).toBeInTheDocument();
    expect(banner.className).toContain("red");
  });
});

describe("RealtimeStatusBanner – reconnect and status recovery (SPR-2026-350)", () => {
  beforeEach(() => {
    cleanup();
    mockUseRealtimeConnection.mockReturnValue(
      connection({
        state: "reconnecting",
        reconnectInfo: { attempt: 2, maxAttempts: 5, nextRetryMs: 4000 },
      }),
    );
  });

  it("keeps the latest confirmed connection state after an out-of-order status event", () => {
    const { rerender } = render(<RealtimeStatusBanner />);
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();

    // The latest confirmed status wins even when stale reconnect info arrives with it.
    mockUseRealtimeConnection.mockReturnValue(
      connection({
        state: "connected",
        reconnectInfo: { attempt: 1, maxAttempts: 5, nextRetryMs: 1000 },
      }),
    );
    rerender(<RealtimeStatusBanner />);
    expect(screen.getByText(/live updates/i)).toBeInTheDocument();
    expect(screen.queryByText(/reconnecting/i)).toBeNull();
  });

  it("recovers to the live badge after a reconnect during an active rebalance", () => {
    const { rerender } = render(<RealtimeStatusBanner />);
    expect(screen.getByRole("alert")).toBeInTheDocument();

    mockUseRealtimeConnection.mockReturnValue(connection({ state: "connected" }));
    rerender(<RealtimeStatusBanner />);
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not trigger duplicate resend/reconnect actions on repeated retry clicks", () => {
    const reconnect = vi.fn();
    mockUseRealtimeConnection.mockReturnValue(connection({ state: "disconnected", reconnect }));
    const { rerender } = render(<RealtimeStatusBanner />);

    const retry = screen.getByRole("button", { name: /retry/i });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(retry).toBeDisabled();

    mockUseRealtimeConnection.mockReturnValue(connection({ state: "connected", reconnect }));
    rerender(<RealtimeStatusBanner />);
    expect(screen.getByText(/live updates/i)).toBeInTheDocument();
  });

  it("re-enables Retry after a bounded wait when the connection state does not change", () => {
    vi.useFakeTimers();
    try {
      const reconnect = vi.fn();
      mockUseRealtimeConnection.mockReturnValue(connection({ state: "disconnected", reconnect }));
      render(<RealtimeStatusBanner />);

      const retry = screen.getByRole("button", { name: /retry/i });
      fireEvent.click(retry);
      fireEvent.click(retry);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(retry).toBeDisabled();

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(retry).not.toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RealtimeStatusBanner – small screens and 200% text zoom (SPR-2026-349)", () => {
  const originalFontSize = document.documentElement.style.fontSize;

  afterEach(() => {
    document.documentElement.style.fontSize = originalFontSize;
    cleanup();
  });

  it("keeps the status label and retry control visible without clipping at 320px", () => {
    mockUseRealtimeConnection.mockReturnValue(
      connection({
        state: "reconnecting",
        reconnectInfo: { attempt: 3, maxAttempts: 5, nextRetryMs: 4000 },
      }),
    );
    render(<RealtimeStatusBanner />);

    const alert = screen.getByRole("alert");
    expect(alert.className).toMatch(/max-w-\[calc\(100vw-1\.5rem\)\]/);
    expect(alert.className).toMatch(/left-3/);
    expect(screen.getByText(/reconnecting/i).className).toMatch(/break-words/);
    expect(screen.getByText(/reconnecting/i).className).toMatch(/min-w-0/);
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("keeps controls operable at 200% text zoom", () => {
    document.documentElement.style.fontSize = "32px";
    const reconnect = vi.fn();
    mockUseRealtimeConnection.mockReturnValue(
      connection({
        state: "disconnected",
        reconnectInfo: { attempt: 1, maxAttempts: 5, nextRetryMs: 2000 },
        reconnect,
      }),
    );
    render(<RealtimeStatusBanner />);

    const retry = screen.getByRole("button", { name: /retry/i });
    fireEvent.click(retry);
    expect(reconnect).toHaveBeenCalledOnce();
    expect(screen.getByText(/live updates disconnected/i)).toBeInTheDocument();
  });

  it("keeps the retry countdown visible during scheduled reconnect backoff", () => {
    mockUseRealtimeConnection.mockReturnValue(
      connection({
        state: "reconnecting",
        reconnectInfo: { attempt: 2, maxAttempts: 5, nextRetryMs: 4000 },
      }),
    );
    render(<RealtimeStatusBanner />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/retrying in about 4s/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeEnabled();
  });
});
