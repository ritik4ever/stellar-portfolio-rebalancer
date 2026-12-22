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
});
