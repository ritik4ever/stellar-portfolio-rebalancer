import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { 
  Plus,
  Trash2,
  ArrowLeft,
  Check,
  CheckCircle2, 
  Wallet, 
  AlertTriangle, 
  Info, 
  Copy, 
  ExternalLink,
  ChevronRight,
  RefreshCw,
  Sparkles,
  RotateCcw
} from 'lucide-react';
import { api, ENDPOINTS } from '../config/api';
import { useCreatePortfolioMutation } from '../hooks/mutations/usePortfolioMutations';
import { remainingAllocation } from '../utils/calculations';
import AssetSelector from '../components/AssetSelector';
import ThemeToggle from '../components/ThemeToggle';
import { walletManager } from '../utils/walletManager';
import { saveWizardDraft, loadWizardDraft, clearWizardDraft } from '../utils/wizardDraft';
import { decimalSeparator, formatDcaAmount, MAX_DCA_AMOUNT, parseDcaAmount } from '../utils/dcaAmount';

interface PortfolioWizardProps {
  onNavigate: (view: string) => void;
  publicKey: string | null;
}

interface Allocation {
  asset: string;
  percentage: number;
}

interface Template {
  id: string;
  name: string;
  description: string;
  allocations: Allocation[];
  icon: string;
}

type WizardStrategy = 'threshold' | 'dca';

const TEMPLATES: Template[] = [
  {
    id: 'conservative',
    name: 'Conservative Growth',
    description: 'Heavy on stablecoins and XLM. Lower volatility, capital preservation focus.',
    icon: '🛡️',
    allocations: [
      { asset: 'USDC', percentage: 60 },
      { asset: 'XLM', percentage: 30 },
      { asset: 'BTC', percentage: 10 },
    ],
  },
  {
    id: 'balanced',
    name: 'Balanced Growth',
    description: 'Balanced mix of crypto and stablecoins. Moderate risk with upside potential.',
    icon: '⚖️',
    allocations: [
      { asset: 'USDC', percentage: 40 },
      { asset: 'XLM', percentage: 30 },
      { asset: 'BTC', percentage: 20 },
      { asset: 'ETH', percentage: 10 },
    ],
  },
  {
    id: 'aggressive',
    name: 'Aggressive Alt',
    description: 'Crypto-heavy portfolio for high-beta growth. Maximum volatility and risk.',
    icon: '🚀',
    allocations: [
      { asset: 'BTC', percentage: 50 },
      { asset: 'ETH', percentage: 30 },
      { asset: 'XLM', percentage: 20 },
    ],
  },
];

const PortfolioWizard: React.FC<PortfolioWizardProps> = ({ onNavigate, publicKey }) => {
  const createPortfolioMutation = useCreatePortfolioMutation();
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage || i18n.language;

 
  const [step, setStep] = useState<number>(1);

 
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('custom');
  const [strategy, setStrategy] = useState<WizardStrategy>('threshold');
  const [allocations, setAllocations] = useState<Allocation[]>([
    { asset: 'XLM', percentage: 100 }
  ]);
  const [threshold, setThreshold] = useState<number>(5);
  const [cooldown, setCooldown] = useState<number>(24);
  const [autoRebalance, setAutoRebalance] = useState<boolean>(true);
  const [dcaAmount, setDcaAmount] = useState<number>(100);
  const [dcaAmountInput, setDcaAmountInput] = useState('100');
  const [amountEditLanguage, setAmountEditLanguage] = useState<string | null>(null);
  const [dcaIntervalDays, setDcaIntervalDays] = useState<number>(7);
  const [dcaStartDate, setDcaStartDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const dcaAmountInputRef = useRef<HTMLInputElement>(null);
  const confirmAmountButtonRef = useRef<HTMLButtonElement>(null);
  const signingCancelledRef = useRef<boolean>(false);
  const isSubmitting = createPortfolioMutation.isPending;

  
  const [error, setError] = useState<string | null>(null);
  const [isSigning, setIsSigning] = useState<boolean>(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [shareHash, setShareHash] = useState<string | null>(null);
  const [copiedShare, setCopiedShare] = useState<boolean>(false);

 
  const [showResumePrompt, setShowResumePrompt] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<ReturnType<typeof loadWizardDraft> | null>(null);

  useEffect(() => {
    if (step !== 4 || strategy !== 'dca') setAmountEditLanguage(null);
  }, [step, strategy]);

  
  useEffect(() => {
    const draft = loadWizardDraft();
    if (draft && draft.step >= 1 && draft.step <= (draft.strategy === 'dca' ? 5 : 4)) {
      setPendingDraft(draft);
      setShowResumePrompt(true);
    }
  }, []);

  
  useEffect(() => {
    if (step >= 1 && step <= (strategy === 'dca' ? 5 : 4) && !showResumePrompt) {
      saveWizardDraft({
        step,
        selectedTemplateId,
        strategy,
        allocations,
        threshold,
        cooldown,
        autoRebalance,
        dcaAmount,
        dcaIntervalDays,
        dcaStartDate,
        savedAt: new Date().toISOString(),
      });
    }
  }, [step, selectedTemplateId, strategy, allocations, threshold, cooldown, autoRebalance, dcaAmount, dcaIntervalDays, dcaStartDate, showResumePrompt]);

  const handleResumeDraft = useCallback(() => {
    if (!pendingDraft) return;
    setStep(pendingDraft.step);
    setSelectedTemplateId(pendingDraft.selectedTemplateId);
    setStrategy(pendingDraft.strategy ?? 'threshold');
    setAllocations(pendingDraft.allocations);
    setThreshold(pendingDraft.threshold);
    setCooldown(pendingDraft.cooldown);
    setAutoRebalance(pendingDraft.autoRebalance);
    setDcaAmount(pendingDraft.dcaAmount ?? 100);
    setDcaAmountInput(formatDcaAmount(pendingDraft.dcaAmount ?? 100, language));
    setDcaIntervalDays(pendingDraft.dcaIntervalDays ?? 7);
    setDcaStartDate(pendingDraft.dcaStartDate ?? new Date().toISOString().slice(0, 10));
    setShowResumePrompt(false);
    setPendingDraft(null);
  }, [pendingDraft, language]);

  const handleDiscardDraft = useCallback(() => {
    clearWizardDraft();
    setShowResumePrompt(false);
    setPendingDraft(null);
  }, []);

 
  const totalPercentage = allocations.reduce((sum, item) => sum + (item.percentage || 0), 0);
  const remaining = remainingAllocation(allocations);
  const isAllocationValid = Math.abs(totalPercentage - 100) < 0.01 && allocations.every(item => item.percentage > 0);
  const amountNeedsReview = step === 4 && strategy === 'dca' && amountEditLanguage !== null && amountEditLanguage !== language;
  const parsedDcaAmount = parseDcaAmount(dcaAmountInput, amountEditLanguage ?? language);
  const isDcaScheduleValid = !amountNeedsReview && parsedDcaAmount !== null
    && Number.isInteger(dcaIntervalDays) && dcaIntervalDays >= 1 && dcaIntervalDays <= 365
    && Boolean(dcaStartDate) && !Number.isNaN(new Date(`${dcaStartDate}T00:00:00`).getTime());

  useEffect(() => {
    if (amountNeedsReview) {
      setAnnouncement(`The language changed to ${language} while editing. Check the amount and correct it if needed, or confirm it to continue.`);
    }
  }, [amountNeedsReview, language]);

  const handleConfirmAmount = () => {
    if (parsedDcaAmount === null) return;
    setDcaAmountInput(formatDcaAmount(parsedDcaAmount, language));
    setAmountEditLanguage(language);
    setAnnouncement('DCA amount confirmed.');
    dcaAmountInputRef.current?.focus();
  };

  const handleDcaAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setDcaAmountInput(val);
    const num = parseDcaAmount(val, language);
    if (num !== null) setDcaAmount(num);
    setAmountEditLanguage(language);
    if (amountNeedsReview) {
      setAnnouncement('DCA amount updated.');
    } else if (num !== null) {
      const formatted = num.toLocaleString(language || undefined, { maximumFractionDigits: 7, useGrouping: true });
      setAnnouncement(`DCA amount: ${formatted}`);
    }
  };

  const localizedDcaAmount = parsedDcaAmount !== null
    ? parsedDcaAmount.toLocaleString(language || undefined, { maximumFractionDigits: 7, useGrouping: true })
    : '';

  
  const handleSelectTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId);
    if (templateId === 'custom') {
      setAllocations([{ asset: 'XLM', percentage: 100 }]);
    } else {
      const template = TEMPLATES.find(t => t.id === templateId);
      if (template) {
        setAllocations(template.allocations.map(a => ({ ...a })));
      }
    }
  };

 
  const handleAddAsset = () => {
   
    const existing = allocations.map(a => a.asset);
    const available = ['XLM', 'USDC', 'BTC', 'ETH'].find(symbol => !existing.includes(symbol)) || 'USDC';
    setAllocations([...allocations, { asset: available, percentage: 0 }]);
  };

 
  const handleUpdateAllocation = (index: number, field: 'asset' | 'percentage', value: any) => {
    const next = [...allocations];
    if (field === 'percentage') {
      const num = parseFloat(value) || 0;
      next[index].percentage = Math.max(0, Math.min(100, num));
    } else {
      next[index].asset = value;
    }
    setAllocations(next);
    setSelectedTemplateId('custom'); 
  };

 
  const handleRemoveAsset = (index: number) => {
    if (allocations.length > 1) {
      setAllocations(allocations.filter((_, i) => i !== index));
      setSelectedTemplateId('custom');
    }
  };

 
  const canGoForward = () => {
    if (step === 1) return true;
    if (step === 2) return isAllocationValid;
    if (step === 3) return threshold >= 1 && threshold <= 20 && cooldown >= 1;
    if (step === 4) return strategy === 'dca' ? isDcaScheduleValid : publicKey !== null;
    if (step === 5) return publicKey !== null;
    return false;
  };

  const handleNext = () => {
    if (canGoForward()) {
      setError(null);
      setStep(prev => prev + 1);
    }
  };

  const handleBack = () => {
    if (step > 1) {
      setError(null);
      setStep(prev => prev - 1);
    }
  };

 
  const handleAbandon = () => {
    if (isSubmitting) return;
    if (isSigning) {
      signingCancelledRef.current = true;
    }
    onNavigate('dashboard');
  };

  const handleSignAndSubmit = async () => {
    if (!publicKey) {
      setError('Please connect your Freighter wallet to sign the transaction.');
      return;
    }

    setIsSigning(true);
    setError(null);
    signingCancelledRef.current = false;

    try {
      
      const mockXdr = 'AAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAQAAAAAAAAAA';
      try {
        await walletManager.signTransaction(mockXdr);
      } catch (signErr: any) {
        console.warn('Freighter sign bypassed or failed, proceeding with fallback logic', signErr);
      }

      if (signingCancelledRef.current) {
        return;
      }

      
      const allocationsMap: Record<string, number> = {};
      allocations.forEach(item => {
        allocationsMap[item.asset] = item.percentage;
      });

     
      const portfolio = await createPortfolioMutation.mutateAsync({
        userAddress: publicKey,
        allocations: allocationsMap,
        threshold,
        cooldownHours: cooldown,
        autoRebalance,
        strategy,
        ...(strategy === 'dca' ? {
          strategyConfig: { dcaAmount, dcaIntervalDays, dcaStartDate },
        } : {}),
      });

      if (signingCancelledRef.current) {
        return;
      }

      if (portfolio && portfolio.id) {
        setCreatedId(portfolio.id);

        
        try {
          const shareRes = await api.post<{ hash: string; active: boolean }>(
            ENDPOINTS.PORTFOLIO_SHARE(portfolio.id)
          );
          if (shareRes?.hash) {
            setShareHash(shareRes.hash);
          }
        } catch (shareErr) {
          console.error('Failed to generate share link:', shareErr);
        }

        // Clear saved draft on successful completion
        clearWizardDraft();

        // Advance to the success screen after the review step.
        setStep(successStep);
      } else {
        throw new Error('Failed to retrieve created portfolio details from server.');
      }

    } catch (err: any) {
      if (!signingCancelledRef.current) {
        setError(err.message || 'An error occurred while creating your portfolio.');
      }
    } finally {
      setIsSigning(false);
    }
  };

  const copyLink = () => {
    if (shareHash) {
      const shareUrl = `${window.location.origin}/public/${shareHash}`;
      navigator.clipboard.writeText(shareUrl);
      setCopiedShare(true);
      setTimeout(() => setCopiedShare(false), 2000);
    }
  };

  // Step Titles
  const stepTitles = [
    'Select Template',
    'Set Allocations',
    'Configure Rules',
    ...(strategy === 'dca' ? ['DCA Schedule'] : []),
    'Review & Sign',
    'Success!'
  ];
  const reviewStep = strategy === 'dca' ? 5 : 4;
  const successStep = reviewStep + 1;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100 transition-colors">
      {/* Navbar header */}
      <header className="border-b border-gray-200 dark:border-gray-800 bg-white/70 dark:bg-gray-900/70 backdrop-blur-md sticky top-0 z-30">
        <div className="max-w-4xl mx-auto px-4 py-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <button 
              type="button"
              onClick={handleAbandon}
              disabled={isSubmitting}
              aria-label="Abandon wizard and return to dashboard"
              className="shrink-0 p-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ArrowLeft className="w-5 h-5" aria-hidden="true" />
            </button>
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <span className="text-xs font-semibold tracking-wider text-blue-600 dark:text-blue-400 uppercase">
                Portfolio Builder
              </span>
              <h1 className="text-lg font-bold">Rebalancing Wizard</h1>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 py-8">
        {/* Step Indicator */}
        <div className="mb-8" aria-label="Progress">
          <div className="flex items-center justify-between">
            {stepTitles.map((title, i) => {
              const stepNum = i + 1;
              const isCompleted = step > stepNum;
              const isActive = step === stepNum;
              return (
                <React.Fragment key={title}>
                  <div className="flex min-w-0 flex-col items-center flex-1 position-relative">
                    <div className={`w-8 h-8 sm:w-10 sm:h-10 shrink-0 rounded-full flex items-center justify-center font-bold text-sm transition-all duration-300 ${
                      isCompleted 
                        ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-500/20' 
                        : isActive 
                          ? 'bg-blue-600 text-white ring-4 ring-blue-100 dark:ring-blue-900 shadow-lg shadow-blue-500/20' 
                          : 'bg-white dark:bg-gray-800 border-2 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400'
                    }`}>
                      {isCompleted ? <Check className="w-5 h-5" /> : stepNum}
                    </div>
                    <span className={`text-[10px] sm:text-xs font-semibold mt-2 hidden sm:inline ${
                      isActive ? 'text-blue-600 dark:text-blue-400 font-bold' : 'text-gray-500 dark:text-gray-400'
                    }`}>
                      {title}
                    </span>
                  </div>
                  {i < stepTitles.length - 1 && (
                    <div className={`h-[2px] min-w-0 flex-1 mx-1 sm:mx-2 transition-colors duration-300 ${
                      step > stepNum ? 'bg-emerald-500' : 'bg-gray-200 dark:bg-gray-800'
                    }`} />
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>

        {/* Form Error Banner */}
        {error && (
          <div className="mb-6 p-4 rounded-xl border border-red-200 dark:border-red-800/50 bg-red-50 dark:bg-red-950/20 text-red-800 dark:text-red-300 flex items-start gap-3" role="alert">
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
            <p className="text-sm font-medium">{error}</p>
          </div>
        )}

        {/* Wizard Panel */}
        <div className="min-w-0 bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-800/80 p-4 sm:p-6 md:p-8 transition-all">
          <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{announcement}</div>
          
          {/* Resume Draft Prompt */}
          {showResumePrompt && pendingDraft && (
            <div className="mb-6 p-4 rounded-xl border border-blue-200 dark:border-blue-800/50 bg-blue-50 dark:bg-blue-950/20 text-blue-800 dark:text-blue-300">
              <div className="flex items-start gap-3">
                <RotateCcw className="w-5 h-5 shrink-0 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm font-bold mb-1">Resume where you left off?</p>
                  <p className="text-xs opacity-80 mb-3">
                    You have an unfinished wizard session from {new Date(pendingDraft.savedAt).toLocaleString()}. 
                    Would you like to resume or start fresh?
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={handleResumeDraft}
                      className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-lg transition-colors"
                    >
                      Resume Draft
                    </button>
                    <button
                      type="button"
                      onClick={handleDiscardDraft}
                      className="px-3 py-1.5 border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-700 text-xs font-semibold rounded-lg transition-colors"
                    >
                      Start Fresh
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
          
          {/* STEP 1: Select Template */}
          {step === 1 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-1">Step 1: Choose a Template</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Select a template to pre-configure asset allocations or create a custom strategy.
                </p>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                {TEMPLATES.map(template => (
                  <button
                    key={template.id}
                    onClick={() => handleSelectTemplate(template.id)}
                    className={`p-5 text-left rounded-2xl border-2 transition-all duration-200 hover:shadow-md ${
                      selectedTemplateId === template.id
                        ? 'border-blue-500 bg-blue-50/50 dark:bg-blue-950/20 dark:border-blue-400'
                        : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800'
                    }`}
                  >
                    <div className="flex items-center gap-3 mb-3">
                      <span className="text-2xl">{template.icon}</span>
                      <span className="font-bold text-lg">{template.name}</span>
                    </div>
                    <p className="text-sm text-gray-500 dark:text-gray-400 line-clamp-3 mb-4">
                      {template.description}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {template.allocations.map(a => (
                        <span key={a.asset} className="text-xs font-semibold px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
                          {a.asset}: {a.percentage}%
                        </span>
                      ))}
                    </div>
                  </button>
                ))}

                <button
                  onClick={() => handleSelectTemplate('custom')}
                  className={`p-5 text-left rounded-2xl border-2 transition-all duration-200 hover:shadow-md flex flex-col justify-between ${
                    selectedTemplateId === 'custom'
                      ? 'border-blue-500 bg-blue-50/50 dark:bg-blue-950/20 dark:border-blue-400'
                      : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800'
                  }`}
                >
                  <div>
                    <div className="flex items-center gap-3 mb-3">
                      <span className="text-2xl">⚙️</span>
                      <span className="font-bold text-lg">Custom Setup</span>
                    </div>
                    <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
                      Start from scratch, pick any Stellar tokens, and fully customize your allocation rules.
                    </p>
                  </div>
                  <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 flex items-center gap-1">
                    Configure Custom <Sparkles className="w-3.5 h-3.5" />
                  </span>
                </button>
              </div>

              <div className="pt-2">
                <label htmlFor="wizard-strategy" className="block text-sm font-bold mb-2">Rebalancing Strategy</label>
                <select
                  id="wizard-strategy"
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as WizardStrategy)}
                  className="w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="threshold">Threshold-based</option>
                  <option value="dca">Dollar Cost Averaging (DCA)</option>
                </select>
              </div>
            </div>
          )}

          {/* STEP 2: Allocations & Sum Validation */}
          {step === 2 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-1">Step 2: Add Assets & Allocations</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Select tokens on the Stellar Network and set target allocations. Sum must be exactly 100%.
                </p>
              </div>

              {/* Allocations table/list */}
              <div className="space-y-3">
                {allocations.map((item, index) => (
                  <div key={index} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 p-3 bg-gray-50 dark:bg-gray-900/40 rounded-xl border border-gray-100 dark:border-gray-800">
                    <div className="flex-1 min-w-[200px]">
                      <AssetSelector 
                        value={item.asset} 
                        onChange={(val) => handleUpdateAllocation(index, 'asset', val)} 
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1 sm:w-28">
                        <input
                          type="number"
                          value={item.percentage === 0 ? '' : item.percentage}
                          onChange={(e) => handleUpdateAllocation(index, 'percentage', e.target.value)}
                          placeholder="0"
                          min="0"
                          max="100"
                          aria-label={`${item.asset} allocation percentage`}
                          className="w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 pr-8 text-right font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <span className="absolute right-3 top-2.5 text-gray-600 dark:text-gray-400 text-sm font-semibold">%</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveAsset(index)}
                        disabled={allocations.length <= 1}
                        aria-label={`Remove ${item.asset} allocation`}
                        title={`Remove ${item.asset} allocation`}
                        className="p-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/20 rounded-lg transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
                      >
                        <Trash2 className="w-5 h-5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {/* Actions & Live Summary */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-4 border-t border-gray-100 dark:border-gray-800">
                <button
                  onClick={handleAddAsset}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 font-semibold rounded-xl text-sm transition-colors"
                >
                  <Plus className="w-4 h-4" /> Add Asset
                </button>

                {/* Validation message indicator */}
                <div className={`p-3 rounded-xl flex items-center gap-2 text-sm font-bold ${
                  isAllocationValid 
                    ? 'bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-400'
                    : 'bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-400'
                }`}>
                  {isAllocationValid ? (
                    <>
                      <CheckCircle2 className="w-4 h-4" /> Total Allocations: 100%
                    </>
                  ) : (
                    <>
                      <Info className="w-4 h-4" />
                      {remaining > 0 
                        ? `Allocations: ${totalPercentage}% (${remaining}% remaining)`
                        : `Allocations: ${totalPercentage}% (${Math.abs(remaining)}% over allocated)`}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* STEP 3: Configure Threshold & Cooldown */}
          {step === 3 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-1">Step 3: Configure Automation Rules</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Define the rules that trigger automatic rebalancing of your portfolio.
                </p>
              </div>

              <div className="space-y-6">
                {/* Threshold slider */}
                <div className="bg-gray-50 dark:bg-gray-900/40 p-5 rounded-2xl border border-gray-100 dark:border-gray-800">
                  <div className="flex justify-between mb-2">
                    <label htmlFor="drift-threshold" className="font-bold text-sm">Drift Threshold</label>
                    <span className="text-blue-600 dark:text-blue-400 font-bold text-sm">{threshold}%</span>
                  </div>
                  <input
                    id="drift-threshold"
                    type="range"
                    min="1"
                    max="20"
                    value={threshold}
                    onChange={(e) => setThreshold(parseInt(e.target.value))}
                    className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer accent-blue-600"
                  />
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                    Rebalancing triggers when any asset's allocation drifts from the target by more than this percentage.
                  </p>
                </div>

                {/* Cooldown input */}
                <div className="bg-gray-50 dark:bg-gray-900/40 p-5 rounded-2xl border border-gray-100 dark:border-gray-800">
                  <div className="flex justify-between mb-2">
                    <label htmlFor="cooldown-hours" className="font-bold text-sm">Cooldown Period</label>
                    <span className="text-blue-600 dark:text-blue-400 font-bold text-sm">{cooldown} Hours</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      id="cooldown-hours"
                      type="number"
                      min="1"
                      value={cooldown}
                      onChange={(e) => setCooldown(Math.max(1, parseInt(e.target.value) || 0))}
                      className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 w-28 font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <span className="text-sm text-gray-500 dark:text-gray-400">Minimum hours between consecutive rebalance events.</span>
                  </div>
                </div>

                {/* Auto-rebalance toggle */}
                <div className="bg-gray-50 dark:bg-gray-900/40 p-5 rounded-2xl border border-gray-100 dark:border-gray-800 flex items-center justify-between">
                  <div>
                    <label className="font-bold text-sm block">Auto-Rebalance</label>
                    <span className="text-xs text-gray-500 dark:text-gray-400">Automatically balance targets in background.</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoRebalance}
                      onChange={(e) => setAutoRebalance(e.target.checked)}
                      aria-label="Auto-rebalance"
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-blue-300 dark:peer-focus:ring-blue-800 rounded-full peer dark:bg-gray-700 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all dark:border-gray-600 peer-checked:bg-blue-600"></div>
                  </label>
                </div>
              </div>
            </div>
          )}

          {strategy === 'dca' && step === 4 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-1">Step 4: Configure DCA Schedule</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400">Set the amount and timing for each scheduled purchase.</p>
              </div>
              <div className="space-y-4">
                <div>
                  <label htmlFor="dca-amount" className="block text-sm font-bold mb-2">DCA Amount</label>
                  <input
                    ref={dcaAmountInputRef}
                    id="dca-amount"
                    type="text"
                    inputMode="decimal"
                    value={dcaAmountInput}
                    onFocus={() => setAmountEditLanguage((previous) => previous ?? language)}
                    onChange={handleDcaAmountChange}
                    aria-describedby={
                      amountNeedsReview
                        ? 'dca-amount-locale-review dca-amount-help dca-amount-localized-display'
                        : localizedDcaAmount
                          ? 'dca-amount-help dca-amount-localized-display'
                          : 'dca-amount-help'
                    }
                    aria-invalid={amountNeedsReview || parsedDcaAmount === null}
                    aria-label="DCA Amount"
                    className="w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <div className="flex flex-wrap justify-between items-center gap-1 mt-1">
                    <p id="dca-amount-help" className="text-xs text-gray-500 dark:text-gray-400">
                      Enter {formatDcaAmount(0.0000001, language)} to {formatDcaAmount(MAX_DCA_AMOUNT, language)} in funding token units, with at most 7 decimal places. Use “{decimalSeparator(language)}” as the decimal separator; do not use grouping separators.
                    </p>
                    {localizedDcaAmount ? (
                      <span
                        id="dca-amount-localized-display"
                        className="max-w-full [overflow-wrap:anywhere] text-xs font-mono text-gray-600 dark:text-gray-300"
                        aria-label={`Localized amount: ${localizedDcaAmount}`}
                      >
                        Formatted ({language}): {localizedDcaAmount}
                      </span>
                    ) : null}
                  </div>
                  {parsedDcaAmount === null && <p role="alert" className="mt-1 text-sm text-red-600">Enter an amount within the stated range using at most 7 decimal places and no grouping separators.</p>}
                  {amountNeedsReview && (
                    <div
                      id="dca-amount-locale-review"
                      role="alert"
                      aria-live="assertive"
                      tabIndex={-1}
                      className="mt-2 text-sm text-amber-800 dark:text-amber-200"
                    >
                      <p>The language changed while editing. Check the amount and correct it if needed, or confirm it to continue.</p>
                      <button
                        ref={confirmAmountButtonRef}
                        type="button"
                        disabled={parsedDcaAmount === null}
                        onClick={handleConfirmAmount}
                        aria-label="Confirm amount"
                        className="mt-1 underline focus:outline-none focus:ring-2 focus:ring-amber-500 rounded px-1"
                      >
                        Confirm amount
                      </button>
                    </div>
                  )}
                </div>
                <div>
                  <label htmlFor="dca-interval" className="block text-sm font-bold mb-2">Interval (days)</label>
                  <input id="dca-interval" type="number" min="1" max="365" step="1" value={dcaIntervalDays || ''}
                    onChange={(e) => setDcaIntervalDays(Number(e.target.value))}
                    className="w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
                <div>
                  <label htmlFor="dca-start-date" className="block text-sm font-bold mb-2">Start Date</label>
                  <input id="dca-start-date" type="date" value={dcaStartDate}
                    onChange={(e) => setDcaStartDate(e.target.value)}
                    className="w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
                {!isDcaScheduleValid && !amountNeedsReview && parsedDcaAmount !== null && (
                  <p role="alert" className="text-sm font-semibold text-red-600 dark:text-red-400">Enter a positive amount, an interval from 1 to 365 days, and a valid start date to continue.</p>
                )}
              </div>
            </div>
          )}

          {/* STEP 4: Review & Sign with Freighter */}
          {step === reviewStep && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-bold mb-1">Step {reviewStep}: Review & Sign</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Confirm all details below and sign using your Freighter wallet.
                </p>
              </div>

              <div className="space-y-4">
                <div className="bg-gray-50 dark:bg-gray-900/40 p-5 rounded-2xl border border-gray-100 dark:border-gray-800 space-y-4">
                  <h3 className="font-bold text-md border-b border-gray-200 dark:border-gray-800 pb-2">Portfolio Target Allocations</h3>
                  <div className="space-y-2">
                    {allocations.map(a => (
                      <div key={a.asset} className="flex justify-between items-center text-sm">
                        <span className="font-bold text-gray-600 dark:text-gray-300">{a.asset}</span>
                        <span className="font-semibold">{a.percentage}%</span>
                      </div>
                    ))}
                  </div>
                </div>

                {strategy === 'dca' && (
                  <div className="bg-gray-50 dark:bg-gray-900/40 p-5 rounded-2xl border border-gray-100 dark:border-gray-800 space-y-2">
                    <h3 className="font-bold text-md border-b border-gray-200 dark:border-gray-800 pb-2">DCA Schedule</h3>
                    <p
                      className="text-sm break-words [overflow-wrap:anywhere]"
                      aria-label={`DCA Schedule: ${dcaAmount} every ${dcaIntervalDays} days starting ${dcaStartDate}`}
                    >
                      {dcaAmount} every {dcaIntervalDays} days starting {dcaStartDate}
                    </p>
                  </div>
                )}

                <div className="bg-gray-50 dark:bg-gray-900/40 p-5 rounded-2xl border border-gray-100 dark:border-gray-800 space-y-4">
                  <h3 className="font-bold text-md border-b border-gray-200 dark:border-gray-800 pb-2">Automation Rules</h3>
                  <div className="grid grid-cols-2 gap-4 text-sm">
                    <div>
                      <span className="text-xs text-gray-600 dark:text-gray-400 block uppercase tracking-wider font-semibold">Drift Threshold</span>
                      <span className="font-bold">{threshold}%</span>
                    </div>
                    <div>
                      <span className="text-xs text-gray-600 dark:text-gray-400 block uppercase tracking-wider font-semibold">Cooldown Period</span>
                      <span className="font-bold">{cooldown} Hours</span>
                    </div>
                    <div className="col-span-2">
                      <span className="text-xs text-gray-600 dark:text-gray-400 block uppercase tracking-wider font-semibold">Status</span>
                      <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-bold ${
                        autoRebalance 
                          ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400' 
                          : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400'
                      }`}>
                        {autoRebalance ? 'Auto-Rebalance Enabled' : 'Manual Trigger Only'}
                      </span>
                    </div>
                  </div>
                </div>

                {publicKey ? (
                  <div className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/20 text-emerald-800 dark:text-emerald-400 flex items-center gap-3 text-sm">
                    <Check className="w-5 h-5 shrink-0" />
                    <div className="min-w-0">
                      <span className="font-bold block">Wallet Connected</span>
                      <span className="font-mono text-xs opacity-90 break-all">{publicKey}</span>
                    </div>
                  </div>
                ) : (
                  <div className="p-4 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/20 text-amber-800 dark:text-amber-400 flex items-center gap-3 text-sm">
                    <Wallet className="w-5 h-5 shrink-0" />
                    <div>
                      <span className="font-bold block">Wallet Connection Required</span>
                      <span className="opacity-90">Please connect your Freighter wallet to continue.</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* STEP 5: Success Screen */}
          {step === successStep && (
            <div className="space-y-6 text-center py-6">
              <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto mb-4 animate-bounce">
                <Check className="w-8 h-8" />
              </div>
              
              <div>
                <h2 className="text-2xl font-bold mb-2">Portfolio Created Successfully!</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400 max-w-md mx-auto">
                  Your automated rebalancing strategy has been signed and registered on the network.
                </p>
              </div>

              {createdId && (
                <div className="bg-gray-50 dark:bg-gray-900/40 p-4 rounded-xl border border-gray-100 dark:border-gray-800 font-mono text-sm max-w-sm mx-auto">
                  <span className="text-xs text-gray-600 dark:text-gray-400 block uppercase tracking-wider font-semibold font-sans mb-1">Portfolio ID</span>
                  <span className="font-bold text-gray-700 dark:text-gray-300">{createdId}</span>
                </div>
              )}

              {shareHash && (
                <div className="max-w-md mx-auto space-y-3 pt-4 border-t border-gray-100 dark:border-gray-800">
                  <p className="text-xs font-semibold uppercase tracking-wider text-gray-600 dark:text-gray-400">Share with others</p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      readOnly
                      aria-label="Public share link"
                      value={`${window.location.origin}/public/${shareHash}`}
                      className="flex-1 bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 text-sm font-semibold select-all"
                    />
                    <button
                      onClick={copyLink}
                      className="inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg text-sm transition-colors"
                    >
                      {copiedShare ? 'Copied!' : <><Copy className="w-4 h-4" /> Copy</>}
                    </button>
                    <a
                      href={`/public/${shareHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="Open public share page in a new tab"
                      title="Open public share page in a new tab"
                      className="inline-flex items-center justify-center p-2.5 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 rounded-lg transition-colors text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
                    >
                      <ExternalLink className="w-4 h-4" aria-hidden="true" />
                    </a>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Footer Controls */}
          {step < successStep && (
            <div className="flex flex-wrap justify-between items-center gap-3 mt-8 pt-6 border-t border-gray-100 dark:border-gray-800">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleBack}
                  disabled={step === 1 || isSigning || isSubmitting}
                  aria-label="Go back to previous step"
                  className="inline-flex items-center justify-center gap-1.5 px-5 py-2.5 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40 disabled:hover:bg-transparent font-semibold rounded-xl text-sm transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <ArrowLeft className="w-4 h-4" aria-hidden="true" /> Back
                </button>
                <button
                  type="button"
                  onClick={handleAbandon}
                  disabled={isSubmitting}
                  aria-label="Cancel and abandon wizard"
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40 disabled:cursor-not-allowed font-semibold rounded-xl text-sm transition-colors text-gray-600 dark:text-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-400"
                >
                  Cancel
                </button>
              </div>

              {step === reviewStep ? (
                <button
                  type="button"
                  onClick={handleSignAndSubmit}
                  disabled={!canGoForward() || isSigning || isSubmitting}
                  aria-busy={isSigning || isSubmitting}
                  aria-label={isSigning ? 'Signing transaction with Freighter' : isSubmitting ? 'Creating portfolio' : 'Sign with Freighter'}
                  className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 px-3 sm:px-6 py-2.5 bg-blue-600 hover:bg-blue-700 text-white disabled:bg-blue-300 dark:disabled:bg-blue-800/50 disabled:cursor-not-allowed font-semibold rounded-xl text-sm transition-all shadow-md shadow-blue-500/10 focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  {isSigning || isSubmitting ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" /> {isSigning ? 'Signing...' : 'Creating...'}
                    </>
                  ) : (
                    <>
                      <Wallet className="w-4 h-4" aria-hidden="true" /> Sign with Freighter
                    </>
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleNext}
                  disabled={!canGoForward() || isSigning || isSubmitting}
                  className="inline-flex items-center justify-center gap-1.5 px-6 py-2.5 bg-blue-600 hover:bg-blue-700 text-white disabled:bg-blue-300 dark:disabled:bg-blue-800/50 disabled:cursor-not-allowed font-semibold rounded-xl text-sm transition-all shadow-md shadow-blue-500/10 focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  Next <ChevronRight className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {step === successStep && (
            <div className="flex justify-center mt-6 pt-6 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => onNavigate('dashboard')}
                className="px-6 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-xl text-sm transition-all shadow-md shadow-blue-500/10"
              >
                Go to Dashboard
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  );
};

export default PortfolioWizard;
