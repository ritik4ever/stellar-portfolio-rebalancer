import { expect, type Page } from '@playwright/test'

/** CI / cold Vite can be slow to hydrate; avoid default 5s timeouts on wallet UI. */
export const E2E_UI_TIMEOUT = 30_000

export async function connectMockWallet(page: Page) {
    // Treat consent as already accepted so wallet-connection flows reach the app
    // without a separate consent-gate step.
    await page.route('**/consent/status*', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ accepted: true }),
        })
    })
    // The mock wallet cannot sign the backend auth challenge, so return test tokens.
    await page.route('**/api/auth/login', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                data: {
                    accessToken: 'e2e-access-token',
                    refreshToken: 'e2e-refresh-token',
                    expiresIn: 3600,
                    refreshExpiresIn: 86400,
                },
            }),
        })
    })
    const connect = page.getByRole('button', { name: /Connect Wallet/i }).first()
    await expect(connect).toBeVisible({ timeout: E2E_UI_TIMEOUT })
    await connect.click()
    const mock = page.getByRole('button', { name: /Mock Wallet \(Test\)/i })
    await expect(mock).toBeVisible({ timeout: E2E_UI_TIMEOUT })
    await mock.click()
}
