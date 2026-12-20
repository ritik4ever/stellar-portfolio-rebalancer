import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        environment: 'jsdom',
        setupFiles: ['./src/test/setup.ts'],
        include: [
            'src/components/Consent*.test.tsx',
            'src/hooks/mutations/useConsentMutation.test.tsx',
            'src/utils/consentDecision.test.ts',
            'src/utils/legalPolicyVersion.test.ts',
        ],
        maxWorkers: 2,
    },
})
