import { expect, type Page } from '@playwright/test'
import { createHmac } from 'node:crypto'

/** CI / cold Vite can be slow to hydrate; avoid default 5s timeouts on wallet UI. */
export const E2E_UI_TIMEOUT = 30_000

const MOCK_PUBLIC_KEY = 'GA2C5RFPE6GCKIG3EQRUUYYTQ27WXYVHTP73HZY4MDF4M7Q2W4M2OWH7'

function createTestAccessToken(): string {
    const secret = process.env.JWT_SECRET
    if (!secret) return 'e2e-access-token'
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    const header = encode({ alg: 'HS256', typ: 'JWT' })
    const payload = encode({ sub: MOCK_PUBLIC_KEY, type: 'access', iat: now, exp: now + 3600 })
    const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
    return `${header}.${payload}.${signature}`
}

export async function connectMockWallet(page: Page) {
    // Treat consent as already accepted so wallet-connection flows reach the app
    // without a separate consent-gate step.
    await page.route('**/consent/status*', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                data: { accepted: true },
                error: null,
                timestamp: new Date().toISOString(),
            }),
        })
    })
    // The mock wallet cannot sign the backend auth challenge, so return a test token
    // signed with the backend's JWT secret when it is available.
    await page.route('**/api/auth/login', async (route) => {
        const accessToken = createTestAccessToken()
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                data: {
                    accessToken,
                    refreshToken: accessToken,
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
