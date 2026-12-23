import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import RealtimeStatusBanner from "./RealtimeStatusBanner";

const mockUseRealtimeConnection = vi.hoisted(() => vi.fn());

vi.mock("../context/RealtimeConnectionContext", () => ({
  useRealtimeConnection: mockUseRealtimeConnection,
}));

describe("RealtimeStatusBanner", () => {
  beforeEach(() => {
    cleanup();
    mockUseRealtimeConnection.mockReturnValue({
      state: "connected",
      reconnect: vi.fn(),
      reconnectInfo: null,
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
  });

  it("does not render warning bar when connected (shows live badge)", () => {
    mockUseRealtimeConnection.mockReturnValue({
      state: "connected",
      reconnect: vi.fn(),
      reconnectInfo: null,
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
    render(<RealtimeStatusBanner />);
    expect(screen.getByText(/live updates/i)).toBeInTheDocument();
  });

  it("shows reconnecting state", () => {
    mockUseRealtimeConnection.mockReturnValue({
      state: "reconnecting",
      reconnect: vi.fn(),
      reconnectInfo: null,
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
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

  it("bounds width and wraps content for 320px viewports and 200% text zoom", () => {
    mockUseRealtimeConnection.mockReturnValue({
      state: "reconnecting",
      reconnect: vi.fn(),
      reconnectInfo: { attempt: 3, maxAttempts: 5, nextRetryMs: 8000 },
      report: null,
      readinessLoading: false,
      readinessError: null,
    });
    render(<RealtimeStatusBanner />);
    const banner = screen.getByRole("alert");
    const retryButton = screen.getByRole("button", { name: /retry/i });

    expect(banner.className).toContain("max-w-[calc(100vw-1.5rem)]");
    expect(banner.className).toContain("pointer-events-none");
    expect(banner.firstElementChild?.className).toContain("flex-wrap");
    expect(retryButton.className).toContain("pointer-events-auto");
    expect(retryButton.className).toContain("shrink-0");
    expect(retryButton.className).toContain("whitespace-nowrap");
  });

  it("keeps controls and latest confirmed execution state visible and operable during a reconnect", () => {
    const reconnect = vi.fn();
    const onConfirmAction = vi.fn();

    mockUseRealtimeConnection.mockReturnValue({
      state: "reconnecting",
      reconnect,
      reconnectInfo: { attempt: 1, maxAttempts: 5, nextRetryMs: 2000 },
      report: null,
      readinessLoading: false,
      readinessError: null,
    });

    const { rerender } = render(
      <div style={{ width: "320px", fontSize: "200%" }}>
        <RealtimeStatusBanner />
        <section aria-label="Active rebalance">
          <p role="status">Latest confirmed execution: Rebalance #42 confirmed</p>
          <button type="button" onClick={onConfirmAction}>
            View execution details
          </button>
        </section>
      </div>,
    );

    expect(screen.getByText(/reconnecting \(1\/5\)/i)).toBeVisible();
    expect(
      screen.getByText(/latest confirmed execution: rebalance #42 confirmed/i),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(reconnect).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: /view execution details/i }),
    );
    expect(onConfirmAction).toHaveBeenCalledTimes(1);

    mockUseRealtimeConnection.mockReturnValue({
      state: "connected",
      reconnect,
      reconnectInfo: null,
      report: null,
      readinessLoading: false,
      readinessError: null,
    });

    rerender(
      <div style={{ width: "320px", fontSize: "200%" }}>
        <RealtimeStatusBanner />
        <section aria-label="Active rebalance">
          <p role="status">Latest confirmed execution: Rebalance #42 confirmed</p>
          <button type="button" onClick={onConfirmAction}>
            View execution details
          </button>
        </section>
      </div>,
    );

    expect(screen.getByText(/live updates/i)).toBeVisible();
    expect(
      screen.getByText(/latest confirmed execution: rebalance #42 confirmed/i),
    ).toBeVisible();
  });
});
