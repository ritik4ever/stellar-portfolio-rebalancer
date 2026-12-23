import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import Onboarding, { resetOnboarding, isOnboardingComplete } from './Onboarding'

function showTour() {
  render(<Onboarding />)
  act(() => {
    vi.advanceTimersByTime(600)
  })
}

describe('Onboarding', () => {
  beforeEach(() => {
    cleanup()
    localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('opens after the delay and not before', () => {
    render(<Onboarding />)
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
    act(() => {
      vi.advanceTimersByTime(2)
    })
    expect(screen.getByRole('dialog', { name: 'Onboarding tour' })).toBeTruthy()
    expect(screen.getByText('Connect Your Wallet')).toBeTruthy()
  })

  it('stays hidden when onboarding is already complete', () => {
    localStorage.setItem('onboarding-completed', '1')
    render(<Onboarding />)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
  })

  it('navigates steps, jumps via dots and completes the tour', () => {
    const onDismiss = vi.fn()
    render(<Onboarding onDismiss={onDismiss} />)
    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(screen.queryByRole('button', { name: 'Previous step' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Next step' }))
    expect(screen.getByText('Create a Portfolio')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Previous step' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Previous step' }))
    expect(screen.getByText('Connect Your Wallet')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Go to step 4' }))
    expect(screen.getByText('Enable Auto-Rebalance')).toBeTruthy()
    expect(screen.getByText('Skip tour')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Go to step 2' }))
    expect(screen.getByText('Create a Portfolio')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Go to step 4' }))
    fireEvent.click(screen.getByRole('button', { name: 'Complete tour' }))

    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('onboarding-completed')).toBe('1')
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
    expect(isOnboardingComplete()).toBe(true)
  })

  it('supports keyboard navigation and escape to dismiss', () => {
    const onDismiss = vi.fn()
    render(<Onboarding onDismiss={onDismiss} />)
    act(() => {
      vi.advanceTimersByTime(600)
    })

    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(screen.getByText('Connect Your Wallet')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('Create a Portfolio')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(screen.getByText('Connect Your Wallet')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
  })

  it('dismisses via skip, backdrop and close button without closing from inside clicks', () => {
    const onDismiss = vi.fn()
    render(<Onboarding onDismiss={onDismiss} />)
    act(() => {
      vi.advanceTimersByTime(600)
    })

    fireEvent.click(document.getElementById('onboarding-description')!.querySelector('p')!)
    expect(onDismiss).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Onboarding tour' })).toBeTruthy()

    fireEvent.click(screen.getByRole('dialog', { name: 'Onboarding tour' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
  })

  it('dismisses from skip without an onDismiss callback', () => {
    showTour()
    fireEvent.click(screen.getByText('Skip'))
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
  })

  it('dismisses from the close button', () => {
    const onDismiss = vi.fn()
    render(<Onboarding onDismiss={onDismiss} />)
    act(() => {
      vi.advanceTimersByTime(600)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss onboarding' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
  })

  it('completes on the last step through keyboard navigation', () => {
    render(<Onboarding />)
    act(() => {
      vi.advanceTimersByTime(600)
    })
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
    expect(localStorage.getItem('onboarding-completed')).toBe('1')
  })

  it('still opens when localStorage reads throw', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    render(<Onboarding />)
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByRole('dialog', { name: 'Onboarding tour' })).toBeTruthy()
    expect(isOnboardingComplete()).toBe(false)
  })

  it('handles localStorage write failures and reset failures', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    showTour()
    fireEvent.click(screen.getByRole('button', { name: 'Go to step 4' }))
    expect(() => fireEvent.click(screen.getByRole('button', { name: 'Complete tour' }))).not.toThrow()
    expect(screen.queryByRole('dialog', { name: 'Onboarding tour' })).toBeNull()
    expect(() => resetOnboarding()).not.toThrow()
  })
})
