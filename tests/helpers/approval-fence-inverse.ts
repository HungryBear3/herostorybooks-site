// Exact outer layer on main 857d5f45. Apply from the bottom up before prior inverse guards.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const layers: Record<string,{before:string;after:string;ops:[number,string,string][]}> = {
  "src/lib/orders.ts": {
    "before": "b6dbb56fd93491d5526eca071d5f1354955c297a755aef670bb41124493ff74e",
    "after": "34933af1b11ec4f540115e28848db8b0449a4dc754e50232de3c7a8c82334af8",
    "ops": [
      [
        2883,
        "      // Intrinsic and callback-independent: an order carrying approval evidence\n      // is never reset for automatic regeneration by this exported writer.\n      if (hasApprovalEvidence(current)) return { abort: null };\n",
        ""
      ],
      [
        41,
        "import { hasApprovalEvidence } from './approved-proof-policy.ts';\n",
        ""
      ]
    ]
  },
  "src/lib/fulfillment.ts": {
    "before": "aa8e7fcf4349beb57562d439f88f5efd57173c72d8cbccabb26a8a7b2796bfe8",
    "after": "f4def77fa197321780d29551c772b469feea49c13e774eb79804f54ea45d2a87",
    "ops": [
      [
        1750,
        "  if (runOutcome === APPROVED_PROOF_IMMUTABLE) {\n    // Refused mid-run: nothing was published and the approved proof stands.\n    return { status: 'skipped_already_complete', fulfillmentStatus: APPROVED_PROOF_IMMUTABLE };\n  }\n  if (runOutcome === APPROVED_AFTER_PUBLICATION) {\n    // A new proof WAS published before approval landed; delivery was not\n    // attempted. Never reported as started.\n    return { status: 'skipped_already_complete', fulfillmentStatus: APPROVED_AFTER_PUBLICATION };\n  }\n",
        ""
      ],
      [
        1748,
        "  const runOutcome = await runWithRetry(orderId, claim.claimId, run, deps);\n",
        "  await runWithRetry(orderId, claim.claimId, run, deps);\n"
      ],
      [
        1732,
        "  if (startedOrder === APPROVED_PROOF_IMMUTABLE) {\n    console.warn(`[fulfillment] order ${orderId} gained approval evidence before the start boundary \u2014 refusing`);\n    await releaseApprovedFulfillmentClaim(orderId, claim.claimId);\n    return { status: 'skipped_already_complete', fulfillmentStatus: APPROVED_PROOF_IMMUTABLE };\n  }\n",
        ""
      ],
      [
        1718,
        "  if (claim.kind === 'approved_proof_immutable') {\n    console.warn(`[fulfillment] order ${orderId} carries approval evidence \u2014 automatic regeneration refused`);\n    return { status: 'skipped_already_complete', fulfillmentStatus: APPROVED_PROOF_IMMUTABLE };\n  }\n",
        ""
      ],
      [
        1560,
        "  }).catch(approvedRefusalOrThrow);\n  if (rebuiltOutcome === APPROVED_PROOF_IMMUTABLE) return { ok: false, error: APPROVED_PROOF_IMMUTABLE };\n",
        "  });\n"
      ],
      [
        1520,
        "  if (hasApprovalEvidence(order)) return { ok: false, error: APPROVED_PROOF_IMMUTABLE };\n",
        ""
      ],
      [
        1474,
        "      if (proofPublishPrintFenceRefusal(afterInteriorRender)) return { ok: false, error: 'print_submission_in_progress' };\n      if (hasApprovalEvidence(afterInteriorRender)) return { ok: false, error: APPROVED_PROOF_IMMUTABLE };\n",
        ""
      ],
      [
        1462,
        "    if (proofPublishPrintFenceRefusal(afterProofRender)) return { ok: false, error: 'print_submission_in_progress' };\n    if (hasApprovalEvidence(afterProofRender)) return { ok: false, error: APPROVED_PROOF_IMMUTABLE };\n",
        ""
      ],
      [
        1434,
        "  if (hasApprovalEvidence(order)) return { ok: false, error: APPROVED_PROOF_IMMUTABLE };\n",
        ""
      ],
      [
        1079,
        "    if (message === APPROVED_PROOF_IMMUTABLE && !emailAttempted) {\n      // Approval landed after this run published and before delivery. The\n      // published proof and approval stand; report it explicitly, never as a\n      // started/ok run.\n      throw new Error(APPROVED_AFTER_PUBLICATION);\n    }\n",
        ""
      ],
      [
        1075,
        "",
        "        fulfillmentKickoffId: null,\n        fulfillmentKickoffAt: null,\n"
      ],
      [
        1072,
        "      await settleDefinitiveDelivery(order.id, claimId, {\n",
        "      await requireClaimedFulfillmentState(order.id, claimId, {\n"
      ],
      [
        1070,
        "      await settleDefinitiveDelivery(order.id, claimId, proofReleasePatch(order));\n",
        "      await requireClaimedFulfillmentState(order.id, claimId, {\n        ...proofReleasePatch(order),\n        fulfillmentKickoffId: null,\n        fulfillmentKickoffAt: null,\n      });\n"
      ],
      [
        1063,
        "    emailAttempted = true;\n",
        ""
      ],
      [
        1058,
        "  // Set immediately before the delivery call: an approval refusal seen while it\n  // is still false happened after publication and before any email attempt.\n  let emailAttempted = false;\n",
        ""
      ],
      [
        881,
        "    if (message === APPROVED_PROOF_IMMUTABLE && !emailAttempted) {\n      // Approval landed after this run published and before delivery. The\n      // published proof and approval stand; report it explicitly, never as a\n      // started/ok run.\n      throw new Error(APPROVED_AFTER_PUBLICATION);\n    }\n",
        ""
      ],
      [
        877,
        "",
        "        fulfillmentKickoffId: null,\n        fulfillmentKickoffAt: null,\n"
      ],
      [
        874,
        "      await settleDefinitiveDelivery(order.id, claimId, {\n",
        "      await requireClaimedFulfillmentState(order.id, claimId, {\n"
      ],
      [
        872,
        "      await settleDefinitiveDelivery(order.id, claimId, proofReleasePatch(order));\n",
        "      await requireClaimedFulfillmentState(order.id, claimId, {\n        ...proofReleasePatch(order),\n        fulfillmentKickoffId: null,\n        fulfillmentKickoffAt: null,\n      });\n"
      ],
      [
        865,
        "    emailAttempted = true;\n",
        ""
      ],
      [
        860,
        "  // Set immediately before the delivery call: an approval refusal seen while it\n  // is still false happened after publication and before any email attempt.\n  let emailAttempted = false;\n",
        ""
      ],
      [
        687,
        "      // Approval landed between attempts: stop without another expensive attempt.\n      if (between === APPROVED_PROOF_IMMUTABLE) {\n        await releaseApprovedFulfillmentClaim(orderId, claimId);\n        return APPROVED_PROOF_IMMUTABLE;\n      }\n      if (!between) throw new Error('fulfillment_claim_lost_or_policy_blocked');\n",
        ""
      ],
      [
        683,
        "      const between = await claimedFulfillmentTransition(orderId, claimId, {\n",
        "      await requireClaimedFulfillmentState(orderId, claimId, {\n"
      ],
      [
        668,
        "        // Approval landed during the final attempt: same fixed refusal, no alert.\n        if (exhausted === APPROVED_PROOF_IMMUTABLE) {\n          await releaseApprovedFulfillmentClaim(orderId, claimId);\n          return APPROVED_PROOF_IMMUTABLE;\n        }\n",
        ""
      ],
      [
        661,
        "        const exhausted = await claimedFulfillmentTransition(orderId, claimId, {\n",
        "        await updateClaimedFulfillmentState(orderId, claimId, {\n"
      ],
      [
        620,
        "\n      // Approval landed while this run held its lease. Stop without another\n      // attempt, release only the lease, and report the stable refusal.\n      if (errMsg === APPROVED_PROOF_IMMUTABLE) {\n        await releaseApprovedFulfillmentClaim(orderId, claimId);\n        return APPROVED_PROOF_IMMUTABLE;\n      }\n\n      // Approval landed after publication and before any delivery attempt. No\n      // email was sent, so the lease is not ambiguous: release only the lease,\n      // keep the published proof and approval, and report the fixed code.\n      if (errMsg === APPROVED_AFTER_PUBLICATION) {\n        await releaseApprovedFulfillmentClaim(orderId, claimId);\n        return APPROVED_AFTER_PUBLICATION;\n      }\n",
        ""
      ],
      [
        603,
        "): Promise<typeof APPROVED_PROOF_IMMUTABLE | typeof APPROVED_AFTER_PUBLICATION | void> {\n",
        "): Promise<void> {\n"
      ],
      [
        444,
        "      // Approval is immutable: never publish over an approved book, whether this\n      // writer is the owning run or an independent rebuild. Thrown (not aborted)\n      // so callers report the stable refusal instead of a source race.\n      if (hasApprovalEvidence(current)) throw new Error(APPROVED_PROOF_IMMUTABLE);\n",
        ""
      ],
      [
        379,
        "/**\n * Approval landed while this run held its lease. Release ONLY the lease and\n * record the fixed reason code, bound to the exact claim. Proof identity,\n * pages, approval and audit evidence are never written here. A mid-run\n * lifecycle state becomes failed_manual_review so the order is not stranded as\n * in progress; any other status is left as it is. Failure keeps the lease held.\n */\nasync function releaseApprovedFulfillmentClaim(orderId: string, claimId: string): Promise<void> {\n  try {\n    await withOrderTransaction<null>(\n      orderId,\n      (current) => {\n        if (current.fulfillmentKickoffId !== claimId) return { abort: null };\n        // Recheck the same authoritative holds inside this CAS: a refund,\n        // dispute, refund claim, manual hold or disposition that landed after\n        // the refusal decision is never overwritten by this release.\n        if (fulfillmentHeldByPaymentOrPolicy(current) || proofPublishPrintFenceRefusal(current)) return { abort: null };\n        const status = current.fulfillmentStatus;\n        const next: OrderRecord = {\n          ...current,\n          ...(status && RECOVERABLE_FULFILLMENT_STATUSES.has(status)\n            ? { fulfillmentStatus: 'failed_manual_review' as const }\n            : {}),\n          fulfillmentKickoffId: null,\n          fulfillmentKickoffAt: null,\n          fulfillmentLastError: APPROVED_PROOF_IMMUTABLE,\n          updatedAt: new Date().toISOString(),\n        };\n        return { commit: next, result: null };\n      },\n      { notFound: () => null },\n    );\n  } catch (err) {\n    console.error(`[fulfillment] approved-proof lease release failed for ${orderId}:`, err);\n  }\n}\n\nfunction approvedRefusalOrThrow(err: unknown): typeof APPROVED_PROOF_IMMUTABLE {\n  if (err instanceof Error && err.message === APPROVED_PROOF_IMMUTABLE) return APPROVED_PROOF_IMMUTABLE;\n  throw err;\n}\n\n/**\n * Approval landed after this run committed its new proof but before any\n * delivery email was attempted. The published proof and the approval stand\n * unchanged; the run releases only its own lease and reports this fixed code\n * so no caller can mistake it for a successful or an unpublished run.\n */\nexport const APPROVED_AFTER_PUBLICATION = 'approved_proof_immutable_after_publication' as const;\n\n",
        ""
      ],
      [
        340,
        "  const updated = await claimedFulfillmentTransition(orderId, claimId, patch);\n  if (updated === APPROVED_PROOF_IMMUTABLE) throw new Error(APPROVED_PROOF_IMMUTABLE);\n",
        "  const updated = await updateClaimedFulfillmentState(orderId, claimId, patch);\n"
      ],
      [
        296,
        "/**\n * Close a run whose delivery call returned a definitive outcome (sent, or\n * skipped without sending). One CAS decides both cases: an unapproved record\n * takes the delivery patch and closes the lease; a record approved while the\n * delivery call was open has ONLY this run's lease released. A replaced claim,\n * a financial/policy hold or a print fence is never written over. A delivery\n * call that threw is ambiguous and must not be settled here.\n */\nasync function settleDefinitiveDelivery(\n  orderId: string,\n  claimId: string,\n  patch: Partial<OrderRecord>,\n): Promise<void> {\n  const settled = await withOrderTransaction<boolean>(\n    orderId,\n    (current) => {\n      if (current.fulfillmentKickoffId !== claimId) return { abort: false };\n      if (fulfillmentHeldByPaymentOrPolicy(current) || proofPublishPrintFenceRefusal(current)) {\n        return { abort: false };\n      }\n      const next: OrderRecord = hasApprovalEvidence(current)\n        ? {\n            ...current,\n            fulfillmentKickoffId: null,\n            fulfillmentKickoffAt: null,\n            updatedAt: new Date().toISOString(),\n          }\n        : applyFulfillmentPatchTo(current, {\n            ...patch,\n            fulfillmentKickoffId: null,\n            fulfillmentKickoffAt: null,\n          });\n      return { commit: next, result: true };\n    },\n    { notFound: () => false },\n  );\n  if (!settled) throw new Error('fulfillment_claim_lost_or_policy_blocked');\n}\n\n",
        ""
      ],
      [
        275,
        "      // Financial/policy holds are authoritative and outrank approval: a stale\n      // worker exits without writing onto a refunded, disputed or held record.\n      if (fulfillmentHeldByPaymentOrPolicy(current)) return { abort: null };\n      // A leased writer may not advance, heartbeat or annotate an order whose\n      // proof was approved while it ran; the approved record stays untouched.\n      if (hasApprovalEvidence(current)) return { abort: APPROVED_PROOF_IMMUTABLE };\n      if (proofPublishPrintFenceRefusal(current)) return { abort: null };\n",
        "      if (\n        current.paymentStatus !== 'paid'\n        || current.refundedAt\n        || current.stripeRefundId\n        || current.refundClaimId\n        || current.fulfillmentMode !== 'auto'\n        || current.internalDisposition != null\n      ) return { abort: null };\n"
      ],
      [
        262,
        "  const outcome = await claimedFulfillmentTransition(orderId, claimId, patch);\n  return outcome === APPROVED_PROOF_IMMUTABLE ? null : outcome;\n}\n\nasync function claimedFulfillmentTransition(\n  orderId: string,\n  claimId: string,\n  patch: Partial<OrderRecord>,\n): Promise<OrderRecord | typeof APPROVED_PROOF_IMMUTABLE | null> {\n  return withOrderTransaction<OrderRecord | typeof APPROVED_PROOF_IMMUTABLE | null>(\n",
        "  return withOrderTransaction<OrderRecord | null>(\n"
      ],
      [
        238,
        "      if (hasApprovalEvidence(current)) return { abort: APPROVED_PROOF_IMMUTABLE };\n",
        "      if (current.fulfillmentMode !== 'auto' || current.internalDisposition != null) {\n        return { abort: null };\n      }\n"
      ],
      [
        233,
        "      // Financial/policy holds are authoritative and outrank approval: a stale\n      // start makes no write onto a refunded, disputed or held record.\n      if (fulfillmentHeldByPaymentOrPolicy(current) || proofPublishPrintFenceRefusal(current)) {\n",
        "      if (current.paymentStatus !== 'paid' || current.refundedAt || current.stripeRefundId) {\n"
      ],
      [
        226,
        "): Promise<OrderRecord | typeof APPROVED_PROOF_IMMUTABLE | null> {\n  return withOrderTransaction<OrderRecord | typeof APPROVED_PROOF_IMMUTABLE | null>(\n",
        "): Promise<OrderRecord | null> {\n  return withOrderTransaction<OrderRecord | null>(\n"
      ],
      [
        210,
        "/**\n * Authoritative financial/policy holds. They always outrank approval: a leased\n * or releasing worker must make no write onto a record that matches.\n */\nfunction fulfillmentHeldByPaymentOrPolicy(current: OrderRecord): boolean {\n  return current.paymentStatus !== 'paid'\n    || Boolean(current.refundedAt)\n    || Boolean(current.stripeRefundId)\n    || Boolean(current.refundClaimId)\n    || current.fulfillmentMode !== 'auto'\n    || current.internalDisposition != null;\n}\n\n",
        ""
      ],
      [
        171,
        "      if (proofPublishPrintFenceRefusal(current)) {\n        return { abort: { kind: 'skipped_already_running', fulfillmentStatus: cur ?? 'not_started' } };\n      }\n",
        ""
      ],
      [
        165,
        "      // Approval is immutable for every format: refuse before a lease exists and\n      // before any story, image, render or upload work can be spent.\n      if (hasApprovalEvidence(current)) {\n        return { abort: { kind: 'approved_proof_immutable' } };\n      }\n",
        ""
      ],
      [
        134,
        "  | { kind: 'approved_proof_immutable' }\n",
        ""
      ],
      [
        24,
        "import { APPROVED_PROOF_IMMUTABLE, hasApprovalEvidence } from './approved-proof-policy.ts';\n",
        ""
      ]
    ]
  }
};
export function withoutApprovalLayer(path:string, text:string):string {
  if (!Object.hasOwn(layers,path)) return text;
  const row=layers[path]!;
  const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
  if (path === 'src/lib/fulfillment.ts') {
    assert.equal(sha(text), 'ec160ce13d85d98137151c4c44422d3c2e8e8fdde741cc43cb58dc076f05d7c4', 'approval layer full identity: stale cleanup');
    const added = "        const cleanup = await claimedFulfillmentTransition(orderId, claimId, {\n          ...(stillPaid ? { fulfillmentStatus: 'failed_manual_review' as const } : {}),\n          fulfillmentAttempts: attempt,\n          fulfillmentLastError: errMsg,\n          fulfillmentKickoffId: null,\n          fulfillmentKickoffAt: null,\n        });\n        if (cleanup === APPROVED_PROOF_IMMUTABLE) {\n          await releaseApprovedFulfillmentClaim(orderId, claimId);\n          return APPROVED_PROOF_IMMUTABLE;\n        }\n        if (stillPaid && current) {";
    assert.equal(text.split(added).length, 2, 'unique stale cleanup correction');
    text = text.replace(added, () => "        await updateClaimedFulfillmentState(orderId, claimId, {\n          ...(stillPaid ? { fulfillmentStatus: 'failed_manual_review' as const } : {}),\n          fulfillmentAttempts: attempt,\n          fulfillmentLastError: errMsg,\n          fulfillmentKickoffId: null,\n          fulfillmentKickoffAt: null,\n        });\n        if (stillPaid && current) {");
  }
  assert.equal(sha(text),row.after,'approval layer full identity');
  const lines=text.match(/[^\n]*\n|[^\n]+$/g) ?? [] as string[];
  for(const [index,added,prior] of row.ops){
    const count=added.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0;
    assert.equal(lines.slice(index,index+count).join(''),added,'exact approval hunk');
    lines.splice(index,count,prior);
  }
  const restored=lines.join('');
  assert.equal(sha(restored),row.before,'approval layer exact prior identity');
  return restored;
}
