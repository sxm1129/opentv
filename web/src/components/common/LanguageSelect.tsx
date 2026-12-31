import { languageNames, locales, systemLanguageLabel, type LanguagePreference, type Locale } from '../../i18n/locale';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { SelectDropdown } from './SelectDropdown';

// Kept local to avoid pulling web/src/i18n/index.ts (canvas-discard chunk) into locale boot graph.
const PUBLIC_LOCALES: readonly Locale[] = ['zh-CN', 'en-US'];

export function visibleLanguageLocales(
  choice: LanguagePreference,
  showExperimental = false,
): readonly Locale[] {
  if (showExperimental) return locales;
  return locales.filter(value => PUBLIC_LOCALES.includes(value) || value === choice);
}

export function LanguageSelect({
  compact = false,
  showExperimental = false,
}: {
  compact?: boolean;
  showExperimental?: boolean;
}) {
  const standalone = useAppStore(s => s.standalone);
  const choice = useAppStore(s => s.languagePreference);
  const locale = useAppStore(s => s.locale);
  const setLocale = useAppStore(s => s.setLocale);
  const t = useI18n();
  const languages = visibleLanguageLocales(choice, showExperimental).map(value => ({
    value,
    label: languageNames[value],
  }));
  return (
    <SelectDropdown
      size="sm"
      placement="bottom-end"
      variant={compact ? 'ghost' : 'secondary'}
      style={compact ? undefined : { minWidth: 170 }}
      ariaLabel={t.app.language}
      testId={compact ? 'locale-toggle-btn' : 'settings-language-select'}
      value={choice}
      onValueChange={value => setLocale(value as LanguagePreference)}
      options={standalone ? [{ value: 'system', label: systemLanguageLabel[locale] }, ...languages] : languages}
    />
  );
}
