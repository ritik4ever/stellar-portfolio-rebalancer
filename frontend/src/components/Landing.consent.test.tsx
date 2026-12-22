import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({ get: vi.fn() }))

vi.mock('./WalletSelector', () => ({
  WalletSelector: ({ onConnect }: { onConnect: (pk: string) => void }) => (
    <button type="button" onClick={() => onConnect('GLANDINGCONSENT')}>Pick wallet</button>
  ),
}))
vi.mock('./SystemStatusPanel', () => ({ default: () => null }))
vi.mock('./ThemeToggle', () => ({ default: () => null }))
vi.mock('../config/api', () => ({ api: { get: mocks.get }, ENDPOINTS: { CONSENT_STATUS: '/c' } }))

import Landing from './Landing'
import { LEGAL_BUNDLE_VERSION } from '../content/legalMetadata'
import { legalDocumentText, publishLegalBundleVersion, sha256Hex } from '../utils/legalPolicyVersion'
import { beginConsentDecision } from '../utils/consentDecision'

afterEach(cleanup)
beforeEach(() => {
  localStorage.clear()
  mocks.get.mockReset()
})

async function pickWallet() {
  const onConnectWallet = vi.fn()
  const onNeedsConsent = vi.fn()
  render(
    <Landing onNavigate={vi.fn()} onConnectWallet={onConnectWallet} onNeedsConsent={onNeedsConsent} isConnecting={false} publicKey={null} />,
  )
  fireEvent.click(screen.getAllByRole('button', { name: /connect wallet/i })[0])
  fireEvent.click(screen.getByRole('button', { name: 'Pick wallet' }))
  await waitFor(() => expect(onConnectWallet.mock.calls.length + onNeedsConsent.mock.calls.length).toBe(1))
  return { onConnectWallet, onNeedsConsent }
}

describe('Landing wallet selection consent gate', () => {
  it('connects when the server record is bound to the current policy version', async () => {
    mocks.get.mockResolvedValue({ accepted: true, documentVersion: await sha256Hex(legalDocumentText(LEGAL_BUNDLE_VERSION)) })
    const { onConnectWallet, onNeedsConsent } = await pickWallet()
    expect(onConnectWallet).toHaveBeenCalledTimes(1)
    expect(onNeedsConsent).not.toHaveBeenCalled()
  })

  it('re-prompts when the accepted record is for an older policy version', async () => {
    mocks.get.mockResolvedValue({ accepted: true, documentVersion: await sha256Hex(legalDocumentText(LEGAL_BUNDLE_VERSION)) })
    publishLegalBundleVersion('2099.01.01')
    const { onConnectWallet, onNeedsConsent } = await pickWallet()
    expect(onNeedsConsent).toHaveBeenCalledWith('GLANDINGCONSENT')
    expect(onConnectWallet).not.toHaveBeenCalled()
  })

  it('re-prompts while the latest explicit decision is a withdrawal', async () => {
    mocks.get.mockResolvedValue({ accepted: true, documentVersion: await sha256Hex(legalDocumentText(LEGAL_BUNDLE_VERSION)) })
    beginConsentDecision('GLANDINGCONSENT', 'withdraw')
    const { onNeedsConsent } = await pickWallet()
    expect(onNeedsConsent).toHaveBeenCalledWith('GLANDINGCONSENT')
  })
})
