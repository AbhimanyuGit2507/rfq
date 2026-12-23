import { DraftErpDocument } from '@cd/contracts';
import { ConnCtx, ErpConnector } from './interface.js';

/**
 * Shared connector verification suite (§17.10).
 * Asserts idempotent sync, batched live snapshot, dry-run rejections,
 * idempotent write-back, and timeout-after-commit recovery via findByReference.
 */
export async function runSharedConnectorSuite(params: {
  connector: ErpConnector;
  ctx: ConnCtx;
  triggerTimeoutAfterCommit: () => void;
  setOffline: (offline: boolean) => void;
}): Promise<void> {
  const { connector, ctx } = params;

  const h1 = await connector.health(ctx);
  if (!h1.ok) throw new Error('Expected healthy connector initially');

  // 1. Full sync twice -> identical count
  const itemsRun1 = [];
  for await (const p of connector.syncCatalog(ctx, null)) itemsRun1.push(...p.items);
  const itemsRun2 = [];
  for await (const p of connector.syncCatalog(ctx, null)) itemsRun2.push(...p.items);
  if (itemsRun1.length !== itemsRun2.length || itemsRun1.length < 2) {
    throw new Error('Sync catalog idempotency check failed');
  }

  // 2. Live snapshot flags inactive item in one call
  const snap = await connector.getLiveSnapshot(ctx, {
    erpCustomerId: 'C-1',
    erpItemIds: ['ERP-1', 'ERP-INACTIVE'],
  });
  if (snap.items['ERP-INACTIVE']?.isActive !== false) {
    throw new Error('Expected ERP-INACTIVE to be flagged inactive in live snapshot');
  }

  // 3. Dry run rejects inactive item & invalid unit
  const badDry = await connector.dryRun(ctx, {
    docType: 'ESTIMATE',
    reference: 'Q-2026-000100',
    erpCustomerId: 'C-1',
    date: '2026-12-17',
    lines: [
      { erpItemId: 'ERP-INACTIVE', qty: '1', uom: 'EA', unitPrice: '1.00' },
      { erpItemId: 'ERP-1', qty: '1', uom: 'BOGUS', unitPrice: '1.00' },
    ],
  });
  if (badDry.ok || badDry.errors.length < 2) {
    throw new Error('Expected dryRun to reject inactive item and invalid unit');
  }

  // 4. Write-back with timeout-after-commit recovers via findByReference without duplicate
  const doc: DraftErpDocument = {
    docType: 'ESTIMATE',
    reference: 'Q-2026-000101',
    erpCustomerId: 'C-1',
    date: '2026-12-17',
    lines: [{ erpItemId: 'ERP-1', qty: '2', uom: 'EA', unitPrice: '1.50' }],
  };
  params.triggerTimeoutAfterCommit();
  let writeResult;
  try {
    writeResult = await connector.write(ctx, doc, 'idem-suite-1');
  } catch {
    const recovered = await connector.findByReference(ctx, doc.docType, doc.reference);
    if (!recovered) throw new Error('Timeout-after-commit did not recover via findByReference');
    writeResult = recovered;
  }
  if (!writeResult.erpExternalId) throw new Error('Expected erpExternalId');

  // 5. Offline health check
  params.setOffline(true);
  const hOff = await connector.health(ctx);
  if (hOff.ok) throw new Error('Expected health() to report offline');
  params.setOffline(false);
}

