import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { Securefields } from '@purse-eu/web-sdk';
import {
  browserData,
  createPayment,
  fetchEligibleSolutions,
  fetchOrder,
  fetchSavedCards,
  pollPayment,
  proxyBase,
  type CardSolution,
  type OrderInfo,
  type WalletToken,
} from '@shared/proxy';
import { getEnv, setEnv } from '@shared/env';
import { challengeData, runChallenge } from '@shared/three-ds';
import { secureFieldsEnvironment } from '../config';
import * as probe from '../probe';
import { derive } from '../steps';
import { bootSecureFields, threeDSSavedCard, type Handle, type SavedCard } from './secureFields';
import { CHALLENGE_SLOT } from './ChallengePanel';

export const solutionId = ({ partner, method }: CardSolution) => `${partner}:${method}`;

export type Checkout = ReturnType<typeof useCheckout>;

/**
 * The whole flow of the showcase: order → eligible solutions → Secure Fields →
 * submit → create_payment → challenge → confirm. Every step drops a probe mark;
 * the timeline is derived from those plus the traffic the probe observed.
 */
export function useCheckout() {
  const events = useSyncExternalStore(probe.subscribe, probe.getSnapshot);

  const [order, setOrder] = useState<OrderInfo | null>(null);
  const [cards, setCards] = useState<CardSolution[]>([]);
  const [solutions, setSolutions] = useState<CardSolution[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [threeDS, setThreeDS] = useState(true);
  const [brands, setBrands] = useState<Securefields.Brand[]>([]);
  const [brand, setBrand] = useState<Securefields.Brand | null>(null);
  const [formReady, setFormReady] = useState(false);
  const [paying, setPaying] = useState(false);
  const [challenging, setChallenging] = useState(false);
  const [challengeOpen, setChallengeOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [browserNode, setBrowserNode] = useState<Record<string, unknown> | undefined>();

  // Pay with a card saved in oneWallet instead of typing one. Its token id and
  // owner are the ⚙ Config values, so the inputs and the panel stay in step.
  const [savedCardMode, setSavedCardMode] = useState(false);
  const [savedCard, setSavedCardState] = useState<SavedCard>(() => ({
    walletTokenId: getEnv('VITE_PURSE_WALLET_TOKEN_ID'),
    entityId: getEnv('VITE_PURSE_ENTITY_ID'),
    customerReference: getEnv('VITE_PURSE_CUSTOMER_REFERENCE'),
  }));
  const [wallet, setWallet] = useState<WalletToken[] | null>(null);
  const [walletLoading, setWalletLoading] = useState(false);

  const handle = useRef<Handle | null>(null);
  // A saved card always runs 3DS: there is no submit() for the toggle to arm.
  const derived = derive(events, threeDS || savedCardMode, savedCardMode);

  const setSavedCard = useCallback((patch: Partial<SavedCard>) => {
    setSavedCardState(prev => ({ ...prev, ...patch }));
    if (patch.walletTokenId !== undefined) {
      setEnv('VITE_PURSE_WALLET_TOKEN_ID', patch.walletTokenId);
    }
    if (patch.entityId !== undefined) {
      setEnv('VITE_PURSE_ENTITY_ID', patch.entityId);
    }
    if (patch.customerReference !== undefined) {
      setEnv('VITE_PURSE_CUSTOMER_REFERENCE', patch.customerReference);
    }
  }, []);

  // Alfred's wallet route, scoped to the merchant typed above (entityId() reads it back).
  const loadWallet = useCallback(async () => {
    setWalletLoading(true);
    setNotice(null);
    try {
      const tokens = await fetchSavedCards(savedCard.customerReference);
      setWallet(tokens);
      if (tokens.length === 0) {
        setNotice('No active saved card for this merchant and customer.');
      } else {
        setSavedCard({ walletTokenId: tokens[0].id });
      }
    } catch (e) {
      setWallet(null);
      setNotice(`${(e as Error).message}. Type the wallet token id instead.`);
    } finally {
      setWalletLoading(false);
    }
  }, [savedCard.customerReference, setSavedCard]);

  // ── Steps 1 & 2: order + eligible solutions ───────────────────────────────
  useEffect(() => {
    if (!proxyBase()) {
      setNotice('No proxy URL. Set VITE_PURSE_PROXY_URL in .env.local, or type one into ⚙ Config.');
      return;
    }
    let cancelled = false;

    (async () => {
      try {
        probe.mark('flow:start', { environment: secureFieldsEnvironment(), proxy: proxyBase() });
        const info = await fetchOrder();
        if (cancelled) return;
        probe.mark('order:done', { amount: info.amount, currency: info.currency });
        setOrder(info);

        const { solutions: all, cards: cardSolutions } = await fetchEligibleSolutions(info.eligibleBody);
        if (cancelled) return;
        probe.mark('eligible:done', { count: all.length, cards: cardSolutions.length });
        setSolutions(all);
        setCards(cardSolutions);
        if (cardSolutions.length === 0) {
          setNotice('No credit-card solution is eligible for this order — nothing to run 3DS against.');
          return;
        }
        // Prefer a real acquirer over uspmock: the mock always comes back
        // PENDING with a redirect, so the demo would never reach AUTHORIZED.
        const preferred = cardSolutions.find(c => c.partner !== 'uspmock') ?? cardSolutions[0];
        setPicked(solutionId(preferred));
      } catch (e) {
        if (cancelled) return;
        const message = (e as Error).message;
        probe.mark('flow:error', { error: message });
        // A failed cross-origin fetch says only "Failed to fetch" — name the host.
        setNotice(
          /failed to fetch|networkerror|load failed/i.test(message)
            ? `Cannot reach the merchant backend at ${proxyBase()}. Is it running?`
            : message,
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // ── Step 3: mount Secure Fields. `threeDS` is an init option, so flipping it
  // tears the instance down and mounts a fresh one. ──────────────────────────
  useEffect(() => {
    if (cards.length === 0) return;
    setFormReady(false);
    handle.current?.sf.destroy();
    handle.current = null;

    const tenantId = getEnv('VITE_PURSE_SECUREFIELDS_TENANT_ID');
    const apiKey = getEnv('VITE_PURSE_API_KEY');
    if (!tenantId || !apiKey) {
      setNotice('Set the Tenant ID and API Key in .env.local, or in ⚙ Config.');
      return;
    }

    let cancelled = false;

    // `ready` can fire before the boot promise resolves, so enabling Pay on it
    // alone races: the click would land while the instance is still null.
    let ready = false;
    const enableIfReady = () => {
      if (!cancelled && ready && handle.current) setFormReady(true);
    };

    bootSecureFields({
      tenantId,
      apiKey,
      // A saved card runs its 3DS through threeDSSavedCard(): the CVV-only form
      // is never armed, its submit() only tokenises the CVV.
      threeDS: threeDS && !savedCardMode,
      cvvOnly: savedCardMode,
      onReady: () => {
        if (cancelled) return;
        probe.mark('form:ready');
        probe.mark(threeDS || savedCardMode ? '3ds:armed' : '3ds:off');
        ready = true;
        enableIfReady();
      },
      onBrands: detected => {
        if (cancelled) return;
        setBrands(detected);
        setBrand(prev => (detected.includes(prev as Securefields.Brand) ? prev : null));
      },
    })
      .then(h => {
        if (cancelled) {
          h.sf.destroy();
          return;
        }
        handle.current = h;
        enableIfReady();
      })
      .catch(e => {
        if (cancelled) return;
        probe.mark('flow:error', { error: (e as Error).message });
        setNotice(`Secure Fields failed to load: ${(e as Error).message}`);
      });

    return () => {
      cancelled = true;
    };
  }, [cards.length, threeDS, savedCardMode]);

  // ── Step 6: the challenge, when the fingerprint was not enough ────────────
  const challenge = useCallback(async (blob: string) => {
    // Committed synchronously, so the panel is on screen before the SDK mounts
    // the iframe into it.
    flushSync(() => {
      setChallengeOpen(true);
      setChallenging(true);
    });
    probe.mark('challenge:start');
    try {
      const outcome = await runChallenge({ challengeData: blob, container: CHALLENGE_SLOT });
      probe.mark('challenge:done', outcome);
      // Settled by the notification message: take the panel away. A timeout or an
      // abort keeps it up, with the reason on it.
      if (outcome.reason === 'message') setChallengeOpen(false);
    } catch (e) {
      // An unusable blob throws. Mark it, or the timeline challenges forever.
      probe.mark('challenge:done', { status: 'error', reason: (e as Error).message });
      setNotice(`3DS challenge failed: ${(e as Error).message}`);
    }
    setChallenging(false);
  }, []);

  // ── Step 7: only the API is authoritative, and it settles a beat late ─────
  const confirm = useCallback(async (paymentId?: string) => {
    if (!paymentId) return;
    probe.mark('confirm:start', { payment_id: paymentId });
    probe.mark('confirm:done', await pollPayment(paymentId));
  }, []);

  // ── Steps 4 & 5: tokenise (3DS runs inside), then create the payment ──────
  const pay = useCallback(async () => {
    const h = handle.current;
    // A listed saved card brings its own partner/method; a typed token id or a
    // new card uses the eligible solution picked above.
    const listed = savedCardMode ? wallet?.find(t => t.id === savedCard.walletTokenId) : undefined;
    const solution = listed?.scope ?? cards.find(c => solutionId(c) === picked);
    if (!h || !order || !solution) {
      return;
    }
    // The order (and eligible_solutions) was opened for the customer configured
    // at load: an edit since then only applies after a restart.
    if (savedCardMode && savedCard.customerReference !== order.customerReference) {
      setNotice('The customer reference changed since the order was opened: ↻ Restart to apply it.');
      return;
    }

    setPaying(true);
    setNotice(null);

    try {
      let card: { vault_form_token: string; wallet_token?: string };
      let transId: string | undefined;

      if (savedCardMode) {
        probe.mark('tokenize:start', { threeDS: true, savedCard });
        // The CVV first: some acquirers (CentralPay) refuse a saved card without
        // one, and a typo is cheaper to catch before the 3DS round trip.
        const cvv = await h.submit(null);
        if ('error' in cvv) {
          probe.mark('tokenize:error', { error: cvv.error });
          setNotice(`CVV tokenisation failed: ${cvv.error}`);
          return;
        }
        const result = await threeDSSavedCard(savedCard, getEnv('VITE_PURSE_API_KEY'));
        if ('error' in result) {
          probe.mark('tokenize:error', { error: result.error });
          setNotice(
            result.notEligible
              ? 'This saved card is not eligible for 3DS (422 card-not-versionable): the shopper has to type the card instead.'
              : `3DS on the saved card failed: ${result.error}`,
          );
          return;
        }
        probe.mark('tokenize:done', { three_ds_server_trans_id: result.three_ds_server_trans_id });
        // The saved card plus a CVV-only form: OnePay charges the wallet card
        // and forwards the CVV to the PSP; the 3DS proof stays bound to the
        // saved card (ORC-2749).
        card = { wallet_token: savedCard.walletTokenId, vault_form_token: cvv.vault_form_token };
        transId = result.three_ds_server_trans_id;
      } else {
        probe.mark('tokenize:start', { threeDS, brand });
        const result = await h.submit(brand);

        if ('error' in result) {
          probe.mark('tokenize:error', { error: result.error });
          setNotice(`Tokenisation failed: ${result.error}`);
          return;
        }

        probe.mark('tokenize:done', {
          three_ds_server_trans_id: result.three_ds_server_trans_id,
          hasToken: !!result.vault_form_token,
        });
        card = { vault_form_token: result.vault_form_token };
        transId = result.three_ds_server_trans_id;
      }

      const browser = browserData();
      setBrowserNode({ ...browser, ip_address: order.customer.ip_address });

      const body = {
        amount: order.amount,
        currency: order.currency,
        order: order.v2Order,
        // Already the configured customer (see fetchOrder), as on eligible_solutions.
        customer: order.customer,
        split: [
          {
            amount: order.amount,
            partner: solution.partner,
            method: solution.method,
            ...card,
            ...(transId ? { three_ds_server_trans_id: transId } : {}),
            // What the merchant asks for — the issuer decides anyway.
            three_ds_authentication_options: { challenge_indicator: 'NO_CHALLENGE_REQUESTED' },
          },
        ],
        browser,
      };

      probe.mark('payment:start', body);
      const { ok, data } = await createPayment(body);
      if (!ok) {
        probe.mark('payment:error', data);
        setNotice('create_payment was rejected — see the response in Payloads.');
        return;
      }
      probe.mark('payment:done', data);

      const blob = challengeData(data);
      if (blob) await challenge(blob);
      // A payment waiting on a partner redirect will not settle by itself.
      const payment = data as { id?: string; redirection?: { href?: string } };
      if (blob || !payment?.redirection?.href) await confirm(payment?.id);
    } catch (e) {
      probe.mark('flow:error', { error: (e as Error).message });
      setNotice((e as Error).message);
    } finally {
      setPaying(false);
      setChallenging(false);
    }
  }, [brand, cards, challenge, confirm, order, picked, savedCard, savedCardMode, threeDS, wallet]);

  // Arm it *before* paying: the SDK tears the 3DS Method frame down seconds
  // after the fingerprint, so there is nothing left to reveal afterwards.
  const toggleReveal = useCallback((on: boolean) => {
    probe.setReveal(on);
    setRevealed(on);
  }, []);

  const restart = useCallback(() => {
    probe.reset();
    probe.setReveal(false);
    location.reload();
  }, []);

  return {
    events,
    derived,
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
    closeChallenge: () => setChallengeOpen(false),
    notice,
    browserNode,
    pay,
    restart,
  };
}
