import { between } from './evidence';
import type { HttpEvent } from '../probe';
import type { Facts, Step, StepState } from './types';

/** The steps every run walks, up to the fork: order → create_payment. */
export function trunkSteps(f: Facts): Step[] {
  const { marks: m, evidence: ev, armed, savedCard, threeDSServerTransID } = f;
  const skipIfOff = (s: StepState): StepState => (armed ? s : 'skipped');
  const offLabel = armed ? undefined : '3DS off';
  const eligibleCount = (m['eligible:done']?.detail as { count?: number } | undefined)?.count;
  // A failed submit ends the chain: the steps it never reached stay pending
  // instead of spinning.
  const stopped = !!m['tokenize:error'];
  // The SDK retries 5xx, so the last versioning call is the one that counts.
  const lastVersioning = ev.versioningCalls[ev.versioningCalls.length - 1] as HttpEvent | undefined;
  const versioningStatus = lastVersioning?.status;
  const versioningFailed =
    versioningStatus === 'error' || (typeof versioningStatus === 'number' && versioningStatus >= 400);
  // A 422 names its reason (card-not-versionable for a saved card the 3DS Server cannot take).
  const versioningProblem = (lastVersioning?.resBody as { type?: string } | undefined)?.type
    ?.split(':')
    .pop();

  return [
    {
      id: 'order',
      title: 'Order & browser IP',
      blurb: 'GET /order/ for the basket, GET /env to read back the cardholder IP the AReq needs.',
      state: m['order:done'] ? 'done' : m['flow:start'] ? 'active' : 'pending',
      ms: between(m['flow:start'], m['order:done']),
      evidence: ev.orderCalls,
    },
    {
      id: 'eligible',
      title: 'Eligible solutions',
      blurb: 'POST /eligible_solutions — which partner/method pairs can take this order.',
      state: m['eligible:done'] ? 'done' : m['order:done'] ? 'active' : 'pending',
      ms: between(m['order:done'], m['eligible:done']),
      detail: eligibleCount === undefined ? undefined : `${eligibleCount} eligible`,
      evidence: ev.eligibleCalls,
    },
    savedCard
      ? {
          id: 'form',
          title: 'Saved card + CVV field',
          blurb:
            'The card stays in oneWallet: the page holds only its token id, plus the merchant and customer that own it. Only the CVV is re-entered, in a Secure Fields iframe.',
          state: m['form:ready'] ? 'done' : m['eligible:done'] ? 'active' : 'pending',
          evidence: ev.formFrames,
        }
      : {
          id: 'form',
          title: 'Secure Fields mounted',
          blurb:
            'PAN, expiry, CVV and holder name render in cross-origin iframes — the page never sees them.',
          state: m['form:ready'] ? 'done' : m['eligible:done'] ? 'active' : 'pending',
          evidence: ev.formFrames,
        },
    {
      id: 'submit',
      title: savedCard ? 'submit() + threeDSSavedCard() called' : 'submit() called',
      blurb: savedCard
        ? 'submit() tokenises the CVV alone (no 3DS on it), then threeDSSavedCard() sends the wallet token id, entity_id and customer_reference to versioning, which reads the card from oneWallet. The 3DS chain below runs before it resolves.'
        : 'One call does the lot: the card is tokenised first, then the 3DS chain below runs on top of that token. All of it before submit() resolves.',
      state: m['tokenize:error'] ? 'error' : m['tokenize:start'] ? 'done' : 'pending',
      detail: m['tokenize:error']
        ? String((m['tokenize:error'].detail as { error?: string })?.error ?? 'failed')
        : undefined,
      evidence: [],
    },
    {
      id: 'versioning',
      skipLabel: offLabel,
      title: '3DS versioning',
      blurb:
        'The vault asks the 3DS Server which protocol version the card range speaks, and whether it advertises a Method URL. This is what mints the three_ds_server_trans_id.',
      state: skipIfOff(
        ev.versioningCalls.length > 0
          ? versioningFailed
            ? 'error'
            : 'done'
          : m['tokenize:done']
            ? threeDSServerTransID
              ? 'unobserved'
              : 'error'
            : m['tokenize:start'] && !stopped
              ? 'active'
              : 'pending',
      ),
      detail: versioningFailed
        ? [`HTTP ${versioningStatus}`, versioningProblem].filter(Boolean).join(' · ')
        : undefined,
      unobservedNote:
        'A transaction id came back, so versioning ran, but no matching request was captured — the SDK reached the 3DS Server by a route the page cannot see.',
      evidence: ev.versioningCalls,
    },
    {
      id: 'method',
      skipLabel: offLabel,
      title: 'Device fingerprint (3DS Method)',
      blurb:
        'A hidden iframe loads the ACS page and POSTs it a threeDSMethodData blob. The ACS profiles the browser, then calls its notification URL back.',
      state: skipIfOff(
        ev.methodEvidence.length > 0
          ? 'done'
          : m['tokenize:done']
            ? 'unobserved'
            : m['tokenize:start'] && !stopped
              ? 'active'
              : 'pending',
      ),
      unobservedNote:
        'No 3DS Method frame appeared. Usually that means this card range advertises no Method URL, so there is no fingerprint to collect. Try a card whose range has one.',
      evidence: ev.methodEvidence,
    },
    {
      id: 'transid',
      skipLabel: offLabel,
      title: 'three_ds_server_trans_id',
      blurb:
        'The id the authentication hangs off. Putting it on the split is what triggers the Purse 3DS advanced flow.',
      state: skipIfOff(
        threeDSServerTransID
          ? 'done'
          : m['tokenize:done']
            ? 'error'
            : m['tokenize:start'] && !stopped
              ? 'active'
              : 'pending',
      ),
      detail: threeDSServerTransID,
      evidence: [],
    },
    {
      id: 'payment',
      title: 'Create payment',
      blurb:
        savedCard
          ? 'POST /create_payment with the wallet_token, the CVV-only vault_form_token, the three_ds_server_trans_id and the browser node the AReq is built from.'
          : 'POST /create_payment with the vault token, the three_ds_server_trans_id and the browser node the AReq is built from.',
      state: m['payment:error']
        ? 'error'
        : m['payment:done']
          ? 'done'
          : m['payment:start']
            ? 'active'
            : 'pending',
      ms: between(m['payment:start'], m['payment:done'] ?? m['payment:error']),
      evidence: ev.paymentCalls,
    },
  ];
}
