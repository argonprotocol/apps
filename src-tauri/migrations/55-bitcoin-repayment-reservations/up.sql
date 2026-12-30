ALTER TABLE BitcoinFissions RENAME TO BitcoinFissionsBeforeReservations;

CREATE TABLE BitcoinFissions (
  ownerAccount TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('created', 'lock-migration', 'repayment-reservation')),
  fissionId INTEGER NOT NULL,
  liquidId INTEGER NOT NULL,
  lockId INTEGER NOT NULL,
  satoshis TEXT NOT NULL,
  microgonsAtTargetPerBtc TEXT NOT NULL,
  liquidityPromised TEXT NOT NULL,
  createdAtArgonBlock INTEGER NOT NULL,
  ratchetNumber INTEGER NOT NULL,
  lastUpdatedArgonBlock INTEGER NOT NULL,
  feeHistoryCompleteThroughBlock INTEGER,
  createdAtTick INTEGER,
  createdBlockHash TEXT,
  createdBlockTime DATETIME,
  createdExtrinsicIndex INTEGER,
  closedAtArgonBlock INTEGER,
  closedAtTick INTEGER,
  closedBlockHash TEXT,
  closedBlockTime DATETIME,
  closedExtrinsicIndex INTEGER,
  closeReason TEXT CHECK(closeReason IN ('closed', 'lock-spent')),
  redemptionAmount TEXT,
  closeTxFee TEXT,
  btcPriceAtCloseMicrogons TEXT,
  createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
  updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
  repayments JSON NOT NULL DEFAULT '[]',
  initialSatoshis TEXT,
  originalFissionId INTEGER,
  repaymentReservations JSON NOT NULL DEFAULT '[]',
  PRIMARY KEY (ownerAccount, fissionId)
);

INSERT INTO BitcoinFissions SELECT *, NULL, '[]' FROM BitcoinFissionsBeforeReservations;
DROP TABLE BitcoinFissionsBeforeReservations;

CREATE INDEX BitcoinFissionsByLock ON BitcoinFissions(ownerAccount, lockId);
CREATE INDEX BitcoinFissionsByLiquid ON BitcoinFissions(ownerAccount, liquidId);

ALTER TABLE BitcoinFissionRatchets ADD COLUMN eventIndex INTEGER;
