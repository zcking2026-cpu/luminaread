import type { AdminSettingsView, PublicSettings } from '../../shared/types/settings';
import { BudgetConfigSection } from './settings/BudgetConfigSection';
import { PermissionsSecuritySection } from './settings/PermissionsSecuritySection';
import { PricingSettingsSection } from './settings/PricingSettingsSection';
import { ProviderConfigSection } from './settings/ProviderConfigSection';
import { ReadingPreferencesSection } from './settings/ReadingPreferencesSection';
import { UsageAndCacheSection } from './settings/UsageAndCacheSection';
import { useSettingsSync } from './settings/useSettingsSync';

export interface SettingsViewProps {
  onSettingsChanged?: (settings: AdminSettingsView | PublicSettings) => void;
}

export function SettingsView({ onSettingsChanged }: SettingsViewProps) {
  const sync = useSettingsSync({ onSettingsChanged });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <ProviderConfigSection
        primaryProvider={sync.settings.primaryProvider}
        selectedPreset={sync.selectedPreset}
        primaryApiKeyInput={sync.primaryApiKeyInput}
        primaryApiKeyClearRequested={sync.primaryApiKeyClearRequested}
        primaryApiKeyPlaceholder={sync.primaryApiKeyPlaceholder}
        primaryOriginChangedWithKey={sync.primaryOriginChangedWithKey}
        onApplyPreset={sync.applyPreset}
        onUpdatePrimary={sync.updatePrimary}
        onPrimaryApiKeyInputChange={sync.handlePrimaryApiKeyInputChange}
        onRequestClearPrimaryApiKey={sync.handleRequestClearPrimaryApiKey}
        onCancelClearPrimaryApiKey={sync.handleCancelClearPrimaryApiKey}
        models={sync.models}
        loadingModels={sync.loadingModels}
        testing={sync.testing}
        fastModels={sync.fastModels}
        loadingFastModels={sync.loadingFastModels}
        testingFast={sync.testingFast}
        fastStatusMessage={sync.fastStatusMessage}
        statusMessage={sync.statusMessage}
        onListModels={sync.handleListModels}
        onTestConnection={sync.handleTestConnection}
        onSave={sync.handleSave}
        enableFastModel={sync.enableFastModel}
        onToggleEnableFastModel={sync.setEnableFastModel}
        fastDraft={sync.fastDraft}
        onUpdateFastDraft={sync.updateFastDraft}
        fastApiKeyInput={sync.fastApiKeyInput}
        fastApiKeyClearRequested={sync.fastApiKeyClearRequested}
        fastApiKeyPlaceholder={sync.fastApiKeyPlaceholder}
        fastOriginChangedWithKey={sync.fastOriginChangedWithKey}
        onFastApiKeyInputChange={sync.handleFastApiKeyInputChange}
        onRequestClearFastApiKey={sync.handleRequestClearFastApiKey}
        onCancelClearFastApiKey={sync.handleCancelClearFastApiKey}
      />

      <PricingSettingsSection
        primaryProvider={sync.settings.primaryProvider}
        fastProvider={sync.fastDraft}
        enableFastModel={sync.enableFastModel}
        customModelPricing={sync.settings.customModelPricing}
        primaryPriceDraft={sync.primaryPriceDraft}
        fastPriceDraft={sync.fastPriceDraft}
        onPrimaryPriceDraftChange={sync.setPrimaryPriceDraft}
        onFastPriceDraftChange={sync.setFastPriceDraft}
      />

      <PermissionsSecuritySection
        permissionState={sync.permissionState}
        permissionNotice={sync.permissionNotice}
        displayedPrimaryOrigin={sync.displayedPrimaryOrigin}
        displayedFastOrigin={sync.displayedFastOrigin}
        effectiveAllSitesChecked={sync.effectiveAllSitesChecked}
        enabledSiteOrigins={sync.enabledSiteOrigins}
        storageAccessRestricted={sync.settings.storageAccessRestricted}
        onAuthorizeProviderOrigin={sync.handleAuthorizeProviderOrigin}
        onToggleAllSitesAutoAttach={sync.handleToggleAllSitesAutoAttach}
        onRemoveSiteAutoAttachOrigin={sync.handleRemoveSiteAutoAttachOrigin}
      />

      <ReadingPreferencesSection
        autoSaveLookups={sync.settings.autoSaveLookups}
        showSelectionTrigger={sync.settings.showSelectionTrigger}
        globalDoNotDisturb={sync.settings.globalDoNotDisturb}
        highlightKeyPoints={sync.settings.highlightKeyPoints}
        translationStyle={sync.settings.translationStyle}
        bilingualStyle={sync.settings.bilingualStyle}
        theme={sync.settings.theme}
        mutedDomains={sync.settings.mutedDomains}
        showFloatingDock={sync.settings.showFloatingDock}
        autoRestorePageTranslation={sync.settings.autoRestorePageTranslation}
        hiddenDockDomains={sync.settings.hiddenDockDomains}
        persistScopedPreferences={sync.settings.persistScopedPreferences ?? true}
        sitePreferences={sync.settings.sitePreferences}
        articlePreferences={sync.settings.articlePreferences}
        proactiveAssistEnabled={sync.settings.proactiveAssistEnabled ?? false}
        onUpdateFields={sync.updateSettingsFields}
        onHighlightKeyPointsChange={sync.setHighlightKeyPointsLocal}
        onTranslationStyleChange={sync.setTranslationStyleLocal}
        onShowFloatingDockChange={sync.setShowFloatingDockLocal}
        onRestoreHiddenDockDomain={sync.handleRestoreHiddenDockDomain}
        onPersistScopedPreferencesChange={sync.handlePersistScopedPreferencesChange}
        onClearScopedPreference={sync.handleClearScopedPreference}
        onSave={sync.handleSave}
      />

      <UsageAndCacheSection
        commands={sync.commands}
        cacheCount={sync.cacheCount}
        clearingCache={sync.clearingCache}
        cacheNotice={sync.cacheNotice}
        onClearCache={sync.handleClearCache}
        onSave={sync.handleSave}
        usageSummary={sync.usageSummary}
        clearingUsage={sync.clearingUsage}
        usageNotice={sync.usageNotice}
        onClearUsageLogs={sync.handleClearUsageLogs}
      />

      <BudgetConfigSection
        budgetConfig={sync.settings.budgetConfig}
        budgetStatus={sync.budgetStatus}
        primaryProvider={sync.settings.primaryProvider}
        fastProvider={sync.fastDraft}
        enableFastModel={sync.enableFastModel}
        customModelPricing={sync.settings.customModelPricing}
        savingBudget={sync.savingBudget}
        resettingBudget={sync.resettingBudget}
        budgetNotice={sync.budgetNotice}
        onSaveBudgetConfig={sync.saveBudgetConfig}
        onResetBudgetCounter={sync.resetBudgetCounter}
      />
    </div>
  );
}
