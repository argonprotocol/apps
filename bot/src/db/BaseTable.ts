import type { Storage } from '../Storage.ts';

export class BaseTable {
  constructor(protected readonly db: Storage) {}
}
