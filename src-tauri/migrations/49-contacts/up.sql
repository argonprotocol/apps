CREATE TABLE Contacts (
  address TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  upstreamName TEXT,
  miningAddress TEXT
);

CREATE UNIQUE INDEX Contacts_miningAddress ON Contacts (miningAddress);
