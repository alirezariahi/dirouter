/** The header's currency choice (card 35.3). */
import { useI18n } from './i18n';
import { CURRENCIES, isDisplayCurrency, useMoney } from './money';

/** The header's currency choice; hidden while no rial rate is known. */
export function CurrencySwitch() {
  const { t } = useI18n();
  const { currency, available, setCurrency } = useMoney();
  if (!available) return null;
  return (
    <select
      aria-label={t.displayCurrency}
      className="rounded-md border border-stone-300 bg-white px-2 py-1 text-sm text-stone-700"
      value={currency}
      onChange={(e) => {
        if (isDisplayCurrency(e.target.value)) setCurrency(e.target.value);
      }}
    >
      {CURRENCIES.map((c) => (
        <option key={c} value={c}>
          {t.currencies[c]}
        </option>
      ))}
    </select>
  );
}
