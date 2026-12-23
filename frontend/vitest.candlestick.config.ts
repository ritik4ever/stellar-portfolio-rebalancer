import { defineConfig } from 'vitest/config'

// Run the chart and query regressions without unrelated Storybook discovery.
export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: [
      'src/components/PriceCandlestick*.test.tsx',
      'src/hooks/queries/usePriceCandlestickQuery.test.ts',
      'src/utils/candleGaps.test.ts',
    ],
    maxWorkers: 1,
  },
})
