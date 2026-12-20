-- Establish a one-time alert baseline for failures recorded before this upgrade.
-- This does not infer age or resolution; pending transactions and workflow-owned alerts are unchanged.
UPDATE Transactions
SET isFailureAcknowledged = 1
WHERE (
  isFinalized = 1
  AND COALESCE(json_extract(blockExtrinsicErrorJson, '$.message'), '') <> ''
) OR (
  isFinalized = 0
  AND (
    (submissionErrorJson IS NOT NULL AND submissionErrorJson <> 'null')
    OR COALESCE(json_extract(blockExtrinsicErrorJson, '$.message'), '') <> ''
    OR status IN ('Error', 'TimedOutWaitingForBlock')
  )
);
