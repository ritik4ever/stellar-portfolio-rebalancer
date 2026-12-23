import { test, expect, type Page } from '@playwright/test';

interface FakeSocket {
  readyState: number;
  fail: () => void;
}

async function installFakeWebSocket(page: Page) {
  await page.addInitScript(() => {
    const sockets: FakeSocket[] = [];
    (window as any).__fakeWebSockets = sockets;
    (window as any).__fakeWebSocketCreated = 0;

    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;

      constructor(_url: string) {
        (window as any).__fakeWebSocketCreated += 1;
        sockets.push(this as unknown as FakeSocket);
      }

      fail() {
        if (this.readyState === FakeWebSocket.CLOSED) return;
        this.readyState = FakeWebSocket.CLOSED;
        this.onerror?.(new Event('error'));
        this.onclose?.(new CloseEvent('close'));
      }

      send(_data: string) {}

      close() {
        this.fail();
      }

      addEventListener() {}
      removeEventListener() {}
    }

    (window as any).WebSocket = FakeWebSocket;
  });
}

async function expectInsideViewport(page: Page, selector: string) {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const box = await page.locator(selector).first().boundingBox();
  expect(box).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.y).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
}

for (const textScale of [100, 200]) {
  test(`Realtime status banner stays readable and Retry stays clickable at 320px and ${textScale}% text zoom`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await installFakeWebSocket(page);
    await page.goto('/');
    await page.addStyleTag({ content: `html { font-size: ${textScale}%; }` });

    const banner = page.getByTestId('realtime-status-banner');
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toHaveAttribute('role', 'alert');

    // Check the warning bar geometry while the banner is constrained by the viewport.
    await expectInsideViewport(page, '[data-testid="realtime-status-banner"]');
    await expectInsideViewport(page, '[data-testid="realtime-status-banner"] button');

    // Force the socket to drop, which schedules a reconnect and enables Retry.
    await page.evaluate(() => {
      const sockets = (window as any).__fakeWebSockets as FakeSocket[];
      sockets.forEach((socket) => socket.fail());
    });
    await expect(banner).toContainText(/reconnecting/i);

    const retry = banner.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await expect(retry).toBeEnabled();
    const createdBefore = await page.evaluate(() => (window as any).__fakeWebSocketCreated as number);
    await retry.click();

    // Retry clears the backoff timer and opens a new socket.
    await expect
      .poll(() => page.evaluate(() => (window as any).__fakeWebSocketCreated as number))
      .toBeGreaterThan(createdBefore);
    await expect(banner).toContainText(/connecting to live updates/i);
  });
}
