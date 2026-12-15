-- Migration 33 used the parent Lock's Released status to complete independent
-- Orphan returns. Restore only its still-reserved, unspent Orphan inputs from
-- their own saved progress before the release workflow is loaded.
UPDATE BitcoinReleases
SET status = CASE
      WHEN bitcoinTxid IS NOT NULL THEN 'ConfirmingOnBitcoin'
      WHEN json_array_length(vaultSignatures) > 0 THEN 'ReadyForBitcoinBroadcast'
      WHEN requestedReleaseAtTick IS NOT NULL THEN 'WaitingForVaultCosign'
      ELSE 'SubmittingRequestOnArgon'
    END,
    argonCompletionBlockNumber = NULL,
    argonCompletionBlockHash = NULL,
    argonCompletionBlockTime = NULL,
    argonCompletionExtrinsicIndex = NULL
WHERE kind = 'Orphan'
  AND status = 'Complete'
  AND bitcoinConfirmedHeight IS NULL
  AND json_array_length(inputUtxoIds) = 1
  AND EXISTS (
    SELECT 1
    FROM BitcoinUtxos input
    JOIN BitcoinLocks lock ON lock.lockId = input.lockId
    WHERE input.id = json_extract(BitcoinReleases.inputUtxoIds, '$[0]')
      AND BitcoinReleases.id = 'migration-33-release-' || input.id
      AND BitcoinReleases.lockId = input.lockId
      AND input.activeReleaseId = BitcoinReleases.id
      AND input.status = 'Orphaned'
      AND input.spendStatus = 'Unspent'
      AND input.spentByReleaseId IS NULL
      AND lock.status = 'Released'
  );
