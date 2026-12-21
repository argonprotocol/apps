ALTER TABLE Transactions ADD COLUMN isFailureAcknowledged INTEGER NOT NULL DEFAULT 0;

CREATE TABLE WalletReceipts (
  blockHash TEXT NOT NULL,
  eventIndex INTEGER NOT NULL,
  entryIndex INTEGER NOT NULL DEFAULT 0,
  recipient TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount TEXT NOT NULL,
  source TEXT NOT NULL,
  blockNumber INTEGER NOT NULL,
  blockTime DATETIME NOT NULL,
  extrinsicIndex INTEGER,
  sourceJson JSON,
  PRIMARY KEY (blockHash, eventIndex, entryIndex, recipient, currency)
);

CREATE TABLE ObservedTransactions (
  id INTEGER PRIMARY KEY,
  extrinsicHash TEXT NOT NULL,
  extrinsicHex TEXT NOT NULL,
  extrinsicMethodJson JSON NOT NULL,
  accountAddress TEXT,
  txNonce INTEGER,
  feePayerAddress TEXT,
  txFeePlusTip TEXT,
  txTip TEXT,
  runtimeVersionJson JSON NOT NULL,
  blockHeight INTEGER NOT NULL,
  blockHash TEXT NOT NULL,
  blockTime DATETIME NOT NULL,
  blockExtrinsicIndex INTEGER NOT NULL,
  blockExtrinsicEventsJson JSON NOT NULL,
  blockExtrinsicErrorJson JSON,
  UNIQUE (blockHash, blockExtrinsicIndex),
  UNIQUE (extrinsicHash)
);

CREATE INDEX idxTransactionsExtrinsicHash ON Transactions (extrinsicHash);
CREATE INDEX idxTransactionsBlockPosition ON Transactions (blockHash, blockExtrinsicIndex);

CREATE TRIGGER TransactionsClaimObservedInsert
AFTER INSERT ON Transactions
BEGIN
  DELETE FROM ObservedTransactions
  WHERE extrinsicHash = NEW.extrinsicHash
     OR (blockHash = NEW.blockHash AND blockExtrinsicIndex = NEW.blockExtrinsicIndex);
END;

CREATE TRIGGER TransactionsClaimObservedUpdate
AFTER UPDATE OF extrinsicHash, blockHash, blockExtrinsicIndex ON Transactions
BEGIN
  DELETE FROM ObservedTransactions
  WHERE extrinsicHash = NEW.extrinsicHash
     OR (blockHash = NEW.blockHash AND blockExtrinsicIndex = NEW.blockExtrinsicIndex);
END;

ALTER TABLE Transactions ADD COLUMN actionId TEXT;
ALTER TABLE Transactions ADD COLUMN replacesTxId INTEGER;
CREATE INDEX idxTransactionsActionId ON Transactions(actionId);

ALTER TABLE WalletTransfers ADD COLUMN eventIndex INTEGER;
ALTER TABLE WalletTransfers ADD COLUMN gatewayActivityNonce TEXT;

DROP INDEX idxWalletTransfersIdentity;
CREATE UNIQUE INDEX idxWalletTransfersUnidentified ON WalletTransfers (
  walletAddress, COALESCE(otherParty, ''), extrinsicIndex, amount, currency, blockHash
) WHERE eventIndex IS NULL;
CREATE UNIQUE INDEX idxWalletTransfersEvent ON WalletTransfers (
  walletAddress, blockHash, eventIndex, currency
) WHERE eventIndex IS NOT NULL;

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
