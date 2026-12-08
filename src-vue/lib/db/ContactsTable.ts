import { BaseTable, type IFieldTypes } from './BaseTable.ts';
import { convertFromSqliteFields, toSqlParams } from '../Utils.ts';
import type PluginSql from '@tauri-apps/plugin-sql';

export interface IContactRecord {
  address: string;
  miningAddress?: string;
  name: string;
  upstreamName?: string;
  createdAt: Date;
  updatedAt: Date;
}

export class ContactsTable extends BaseTable {
  private readonly fieldTypes: IFieldTypes = { date: ['createdAt', 'updatedAt'] };

  public async fetchAll(): Promise<IContactRecord[]> {
    const rows = await this.db.select<IContactRecord[]>('SELECT * FROM Contacts ORDER BY createdAt, address');
    return rows.map(row => convertFromSqliteFields(row, this.fieldTypes));
  }

  public async save(
    record: IContactRecord,
    { previousAddress, sql = this.db }: { previousAddress?: string; sql?: Pick<PluginSql, 'select'> } = {},
  ): Promise<IContactRecord | undefined> {
    const { address, miningAddress, name, upstreamName, createdAt, updatedAt } = record;
    const conflicts = `SELECT 1 FROM Contacts
      WHERE (? IS NULL OR address != ?)
        AND (address IN (?, ?) OR miningAddress IN (?, ?))`;
    const conflictParams = [previousAddress, previousAddress, address, miningAddress, address, miningAddress];
    let rows: IContactRecord[];
    if (previousAddress) {
      rows = await sql.select<IContactRecord[]>(
        `UPDATE Contacts SET address = ?, miningAddress = ?, name = ?, upstreamName = ?, updatedAt = ?
         WHERE address = ? AND NOT EXISTS (${conflicts}) RETURNING *`,
        toSqlParams([address, miningAddress, name, upstreamName, updatedAt, previousAddress, ...conflictParams]),
      );
    } else {
      rows = await sql.select<IContactRecord[]>(
        `INSERT INTO Contacts (address, miningAddress, name, upstreamName, createdAt, updatedAt)
         SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (${conflicts}) ON CONFLICT DO NOTHING RETURNING *`,
        toSqlParams([address, miningAddress, name, upstreamName, createdAt, updatedAt, ...conflictParams]),
      );
    }
    const [row] = rows;
    return row ? convertFromSqliteFields(row, this.fieldTypes) : undefined;
  }
}
