CREATE TABLE AccountCollections (
    account TEXT NOT NULL,
    recipient TEXT NOT NULL,
    amounts TEXT NOT NULL,
    blockNumber INTEGER NOT NULL,
    blockHash TEXT NOT NULL,
    blockTime DATETIME NOT NULL,
    extrinsicIndex INTEGER NOT NULL,
    collectionIndex INTEGER NOT NULL,
    eventIndex INTEGER,
    frameId INTEGER,
    bitcoinEarningsByLiquid TEXT,
    PRIMARY KEY (blockNumber, extrinsicIndex, collectionIndex)
);

CREATE TABLE VaultCollectCompletions (
    transactionId INTEGER PRIMARY KEY REFERENCES Transactions(id) ON DELETE CASCADE,
    vaultId INTEGER NOT NULL
);
