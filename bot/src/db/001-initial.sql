-- Json columns use the shared JsonExt encoding for exact bigint values and dates.
-- Small typed values, including bot state, mining activities and import checkpoints.
CREATE TABLE States (
  key       TEXT PRIMARY KEY,
  valueJson TEXT NOT NULL
);

CREATE TABLE FrameEarnings (
  frameId                   INTEGER PRIMARY KEY,
  frameFirstTick            INTEGER NOT NULL,
  frameRewardTicksRemaining INTEGER NOT NULL,
  firstBlockNumber          INTEGER NOT NULL,
  lastBlockNumber           INTEGER NOT NULL,
  lastModifiedAt            TEXT
);

-- Monetary values use decimal text to preserve amounts beyond SQLite's signed 64-bit range.
CREATE TABLE BlockEarnings (
  blockNumber                   INTEGER NOT NULL,
  frameId                       INTEGER NOT NULL REFERENCES FrameEarnings(frameId),
  blockHash                     TEXT NOT NULL,
  blockMinedAt                  TEXT NOT NULL,
  authorCohortActivationFrameId INTEGER NOT NULL,
  authorAddress                 TEXT NOT NULL,
  microgonsMined                TEXT NOT NULL,
  microgonsMinted               TEXT NOT NULL,
  -- Cohort frame ID to minted amount, bounded by active cohorts.
  microgonsMintedByCohortJson   TEXT,
  micronotsMined                TEXT NOT NULL,
  microgonFeesCollected         TEXT NOT NULL,
  PRIMARY KEY (frameId, blockNumber)
);

CREATE TABLE FrameExchangeRates (
  frameId           INTEGER NOT NULL REFERENCES FrameEarnings(frameId),
  sampleIndex       INTEGER NOT NULL,
  microgonToUsd     TEXT NOT NULL,
  microgonToBtc     TEXT NOT NULL,
  microgonToArgonot TEXT NOT NULL,
  PRIMARY KEY (frameId, sampleIndex)
);

CREATE TABLE MiningAuctions (
  cohortBiddingFrameId             INTEGER NOT NULL,
  cohortActivationFrameId          INTEGER NOT NULL,
  biddingFrameRewardTicksRemaining INTEGER NOT NULL,
  lastBlockNumber                  INTEGER NOT NULL,
  microgonsBidTotal                TEXT NOT NULL,
  argonotPriceAtBid                TEXT,
  micronotsStakedPerSeat           TEXT NOT NULL,
  microgonsToBeMinedPerBlock       TEXT NOT NULL,
  seatCountWon                     INTEGER NOT NULL,
  allMinersCount                   INTEGER NOT NULL,
  lastModifiedAt                   TEXT,
  PRIMARY KEY (cohortBiddingFrameId, cohortActivationFrameId)
);

CREATE TABLE AuctionFees (
  cohortBiddingFrameId    INTEGER NOT NULL,
  cohortActivationFrameId INTEGER NOT NULL,
  blockNumber             INTEGER NOT NULL,
  microgons               TEXT NOT NULL,
  PRIMARY KEY (cohortBiddingFrameId, cohortActivationFrameId, blockNumber),
  FOREIGN KEY (cohortBiddingFrameId, cohortActivationFrameId)
    REFERENCES MiningAuctions(cohortBiddingFrameId, cohortActivationFrameId)
);

CREATE TABLE HistoryFrames (
  frameId        INTEGER PRIMARY KEY,
  lastModifiedAt TEXT
);

-- Each activity is a row. Only its type-specific payload is JSON.
-- historyFrameId selects its saved history; frameId preserves the original activity field.
-- Sequence preserves order, including older activity IDs that are not unique.
CREATE TABLE BotActivities (
  sequence       INTEGER PRIMARY KEY,
  historyFrameId INTEGER NOT NULL REFERENCES HistoryFrames(frameId),
  id             INTEGER NOT NULL,
  tick           INTEGER NOT NULL,
  blockNumber    INTEGER,
  frameId        INTEGER,
  type           TEXT NOT NULL,
  dataJson       TEXT NOT NULL
);

CREATE INDEX BotActivities_frame ON BotActivities(historyFrameId, sequence);

CREATE TABLE PreparedBidMaxima (
  activationFrameId   INTEGER NOT NULL REFERENCES HistoryFrames(frameId),
  commitmentHash      TEXT NOT NULL,
  maxMicrogonsPerSeat TEXT NOT NULL,
  PRIMARY KEY (activationFrameId, commitmentHash)
);

CREATE TABLE MiningFrames (
  frameId               INTEGER PRIMARY KEY,
  frameStartTick        INTEGER NOT NULL,
  dateStart             TEXT NOT NULL,
  firstBlockNumber      INTEGER,
  firstBlockHash        TEXT,
  firstBlockTick        INTEGER,
  firstBlockSpecVersion INTEGER
);

-- Winner and slot arrays are bounded snapshots of a completed auction.
CREATE TABLE MiningFrameDetails (
  frameId                  INTEGER PRIMARY KEY,
  auctionCloseTick         INTEGER,
  expectedAuctionCloseTick INTEGER,
  totalBidCount            INTEGER NOT NULL,
  auctionSeatCount         INTEGER,
  myLastBidMicrogons       TEXT,
  winningBidsJson          TEXT NOT NULL,
  slotsJson                TEXT NOT NULL
);
