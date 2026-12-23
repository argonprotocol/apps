import type { ISqliteMigration } from '@argonprotocol/apps-core';
import initialSql from './001-initial.sql?raw';

export const migrations: ISqliteMigration[] = [db => db.exec(initialSql)];
