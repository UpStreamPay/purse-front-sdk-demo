import { ChallengePanel } from './ChallengePanel';
import { Field, Pills, Toggle } from '../ui/controls';
import { solutionId, type Checkout as CheckoutState } from './useCheckout';

/** The shopper's side: order, card form, the 3DS toggles and Pay. */
export function Checkout({ checkout }: { checkout: CheckoutState }) {
  const {
    order,
    solutions,
    cards,
    picked,
    setPicked,
    brands,
    brand,
    setBrand,
    threeDS,
    setThreeDS,
    revealed,
    toggleReveal,
    formReady,
    savedCardMode,
    setSavedCardMode,
    savedCard,
    setSavedCard,
    wallet,
    walletLoading,
    loadWallet,
    paying,
    challenging,
    challengeOpen,
    closeChallenge,
    notice,
    derived,
    pay,
  } = checkout;

  const canPay =
    formReady &&
    (!savedCardMode ||
      !!(savedCard.walletTokenId && savedCard.entityId && savedCard.customerReference));

  return (
    <section className="rounded-2xl border border-border bg-surface p-5">
      <h2 className="m-0 mb-3 text-sm font-bold">Checkout</h2>

      {notice && (
        <p className="m-0 mb-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[12.5px] text-amber-900">
          {notice}
        </p>
      )}

      {order && (
        <div className="mb-4 flex items-baseline justify-between rounded-lg bg-bg px-3 py-2">
          <span className="text-xs text-muted">Order total</span>
          <span className="font-mono text-base font-semibold">
            {(order.amount / 100).toFixed(2)} {order.currency}
          </span>
        </div>
      )}

      {solutions.length > 0 && (
        <div className="mb-4">
          <Label>Eligible solutions</Label>
          <Pills
            items={solutions}
            keyOf={solutionId}
            labelOf={s => `${s.method} · ${s.partner}`}
            selected={s => picked === solutionId(s)}
            // Only card solutions can be paid with this form.
            disabled={s => !cards.some(c => solutionId(c) === solutionId(s))}
            onSelect={s => setPicked(solutionId(s))}
          />
        </div>
      )}

      <div className="mb-3">
        <Toggle
          checked={savedCardMode}
          onChange={setSavedCardMode}
          label="Pay with a saved card"
          hint="threeDSSavedCard() — the card stays in oneWallet"
        />
      </div>

      <div className="relative flex flex-col gap-2.5">
        {savedCardMode ? (
          <>
            <TextInput
              label="Merchant (entity id, ↻ Restart to apply)"
              value={savedCard.entityId}
              onChange={entityId => setSavedCard({ entityId })}
            />
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <TextInput
                  label="Customer reference (↻ Restart to apply)"
                  value={savedCard.customerReference}
                  onChange={customerReference => setSavedCard({ customerReference })}
                />
              </div>
              <button
                onClick={loadWallet}
                disabled={walletLoading || !savedCard.customerReference}
                className="h-[44px] rounded-[10px] border border-border bg-white px-3 text-xs cursor-pointer hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-45 font-[inherit]"
              >
                {walletLoading ? 'Loading…' : 'Load wallet'}
              </button>
            </div>
            {wallet && wallet.length > 0 && (
              <Pills
                items={wallet}
                keyOf={t => t.id}
                labelOf={t =>
                  [t.description?.display_token ?? t.id, t.description?.brand_name, t.scope.partner]
                    .filter(Boolean)
                    .join(' · ')
                }
                selected={t => t.id === savedCard.walletTokenId}
                onSelect={t => setSavedCard({ walletTokenId: t.id })}
              />
            )}
            <TextInput
              label="Wallet token id"
              value={savedCard.walletTokenId}
              onChange={walletTokenId => setSavedCard({ walletTokenId })}
            />
            <Field label="CVV" id="sf-cvv" />
          </>
        ) : (
          <>
            <Field label="Card number" id="sf-pan" />
            <Field label="Cardholder" id="sf-name" />
            <div className="grid grid-cols-2 gap-2.5">
              <Field label="Expiry" id="sf-exp" />
              <Field label="CVV" id="sf-cvv" />
            </div>
          </>
        )}
        {paying && <div className="scanning absolute inset-0 overflow-hidden rounded-xl" />}

        <ChallengePanel
          open={challengeOpen}
          running={challenging}
          status={derived.steps.find(s => s.id === 'challenge')?.detail}
          onClose={closeChallenge}
        />
      </div>

      {!savedCardMode && brands.length > 1 && (
        <div className="mt-3">
          <Label>Co-branded — pick a network</Label>
          <Pills
            items={brands}
            keyOf={b => b}
            labelOf={b => b.replace(/_/g, ' ').toLowerCase()}
            selected={b => brand === b}
            onSelect={setBrand}
          />
        </div>
      )}

      <div className="mt-4 flex flex-col gap-2 border-t border-border pt-3">
        {!savedCardMode && (
          <Toggle
            checked={threeDS}
            onChange={setThreeDS}
            label="Arm 3DS on submit"
            hint="threeDS: { enabled: true } — versioning + device fingerprint"
          />
        )}
        <Toggle
          checked={revealed}
          onChange={toggleReveal}
          label="Reveal the hidden frame"
          hint="Arm before paying — the 3DS Method frame is torn down seconds after"
        />
      </div>

      <button
        onClick={pay}
        disabled={!canPay || paying || !picked}
        className="mt-4 w-full rounded-xl bg-accent px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer border-0 font-[inherit]"
      >
        {paying ? 'Authenticating…' : canPay ? 'Pay' : formReady ? 'Fill in the saved card' : 'Loading Secure Fields…'}
      </button>
    </section>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <p className="m-0 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
      {children}
    </p>
  );
}

function TextInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block">
      <Label>{label}</Label>
      <input
        value={value}
        onChange={e => onChange(e.target.value.trim())}
        spellCheck={false}
        className="sf-field w-full font-mono text-[13px] outline-none"
      />
    </label>
  );
}
