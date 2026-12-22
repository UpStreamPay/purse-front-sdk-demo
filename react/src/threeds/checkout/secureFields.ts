import { loadSecureFields, type Securefields } from '@purse-eu/web-sdk';
import { threeDSTransId, type SubmitResult as RawSubmitResult } from '@shared/three-ds';
import { loadSecureFieldsSdk } from '@shared/load-secure-fields';

// Types inferred from the SDK so callers stay type-safe without the SDK
// re-exporting them. Mirrors vanilla/src/shared/secure-fields.ts, which cannot
// be reused here because it imports a Lit component for the brand pills.
type SecureFieldsModule = Awaited<ReturnType<typeof loadSecureFields>>;
type SecureFieldsInstance = Awaited<ReturnType<SecureFieldsModule['initSecureFields']>>;
type InitParams = Parameters<SecureFieldsModule['initSecureFields']>[0];

const BRANDS: Securefields.Brand[] = [
  'CARTE_BANCAIRE',
  'VISA',
  'MASTERCARD',
  'AMERICAN_EXPRESS',
  'MAESTRO',
];

/**
 * What `submit()` resolves with, after normalisation. `three_ds_server_trans_id`
 * is only present when the instance was booted with 3DS armed and the versioning
 * call succeeded; the published SDK types do not carry it (vault-front#322
 * landed after @purse-eu/web-sdk 0.10.0), hence the local shape.
 */
export type SubmitResult = {
  vault_form_token: string;
  three_ds_server_trans_id?: string;
};

export type BootOptions = {
  tenantId: string;
  apiKey: string;
  /**
   * Arm the 3DS sequence. The flag only arms it: `submit()` then chains 3DS
   * versioning and, when the card range advertises a 3DS Method URL, the
   * device fingerprint in a hidden iframe — both after tokenisation, since
   * versioning needs the form token.
   *
   * It is an init-time option, so flipping it means tearing the instance down
   * and mounting a fresh one rather than patching the live config.
   */
  threeDS: boolean;
  /** Only the CVV, for a saved card: the wallet supplies the rest. */
  cvvOnly?: boolean;
  onReady?: () => void;
  onBrands?: (brands: Securefields.Brand[]) => void;
};

export type Handle = {
  sf: SecureFieldsInstance;
  submit: (selectedNetwork: Securefields.Brand | null) => Promise<SubmitResult | { error: string }>;
};

export async function bootSecureFields(opts: BootOptions): Promise<Handle> {
  const { initSecureFields } = await loadSecureFieldsSdk();

  const sf = await initSecureFields({
    tenantId: opts.tenantId,
    apiKey: opts.apiKey,
    config: {
      brands: BRANDS,
      // false → the page owns brand selection.
      brandSelector: false,
      fields: opts.cvvOnly
        ? { cvv: { target: 'sf-cvv', placeholder: '123' } }
        : {
            cardNumber: { target: 'sf-pan', placeholder: '1234 5678 9012 3456' },
            holderName: { target: 'sf-name', placeholder: 'Card Holder Name' },
            expDate: { target: 'sf-exp', placeholder: 'MM/YY' },
            cvv: { target: 'sf-cvv', placeholder: '123' },
          },
      styles: { input: { placeholderColor: '#94a3b8', fontSize: '15px' } },
      // `threeDS` is absent from the published SDK types (see SubmitResult), so
      // the config is cast; the runtime SDK loaded from the CDN accepts it.
      ...(opts.threeDS ? { threeDS: { enabled: true } } : {}),
    } as InitParams['config'],
  });

  if (opts.onReady) sf.on('ready', opts.onReady);
  if (opts.onBrands) {
    const onBrands = opts.onBrands;
    sf.on('brandDetected', ({ brands }) => onBrands(brands ?? []));
  }

  sf.render();

  return {
    sf,
    submit: async selectedNetwork => {
      const result = await sf.submit({
        ...(selectedNetwork ? { selectedNetwork } : {}),
      });
      if ('error' in result && result.error) return { error: String(result.error) };
      // Normalised here so nothing downstream carries both spellings of the
      // vault-front#334 rename (shared/three-ds.ts holds the alias).
      const submitted = result as RawSubmitResult;
      return {
        vault_form_token: submitted.vault_form_token,
        three_ds_server_trans_id: threeDSTransId(submitted),
      };
    },
  };
}

/** The advanced-flow owner of a saved card: the merchant and the customer it was saved for. */
export type SavedCard = { walletTokenId: string; entityId: string; customerReference: string };

type SavedCardSdk = {
  threeDSSavedCard?: (
    options: SavedCard & { apiKey?: string },
  ) => Promise<{ three_ds_server_trans_id: string }>;
};

/**
 * 3DS for a card saved in oneWallet (SDK-12483): versioning reads the card from
 * the wallet, then the 3DS Method runs as for a typed card. It needs no Secure
 * Fields instance: the CVV form, when the acquirer wants one, is tokenised apart. Absent from the published types, and shipped
 * only by the test CDN build so far.
 *
 * A card the 3DS Server cannot version throws `THREEDS_CARD_NOT_ELIGIBLE`; the
 * shopper then has to type the card instead.
 */
export async function threeDSSavedCard(
  card: SavedCard,
  apiKey: string,
): Promise<{ three_ds_server_trans_id: string } | { error: string; notEligible?: boolean }> {
  const sdk = (await loadSecureFieldsSdk()) as unknown as SavedCardSdk;
  if (typeof sdk.threeDSSavedCard !== 'function') {
    return {
      error:
        'This Secure Fields build has no threeDSSavedCard(): only the test CDN ships it so far. Run with npm run dev:react:test.',
    };
  }
  try {
    return await sdk.threeDSSavedCard({ ...card, apiKey });
  } catch (e) {
    const code = (e as { code?: string }).code;
    return { error: (e as Error).message, notEligible: code === 'THREEDS_CARD_NOT_ELIGIBLE' };
  }
}
