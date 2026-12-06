import { describe, expect, it } from 'vitest';

import { CustomerStore } from '../../src/customer/store.js';
import { withStore, withTwoStores } from '../pg.js';

const HASH = `0x${'ab'.repeat(32)}`;

describe('CustomerStore', () => {
  it('keeps the first external id for a key', async () => {
    await withStore(async (store) => {
      const customers = new CustomerStore(store.db);
      const first = await customers.ensure(HASH, 'ext-1', 100);
      expect(first).toEqual({ keyHash: HASH, externalId: 'ext-1', meldCustomerId: undefined, hasEmail: false, createdAt: 100 });
      expect(await customers.ensure(HASH, 'ext-2', 200)).toEqual(first);
    });
  });

  it('gives two replicas racing on a new key the same row', async () => {
    await withTwoStores(async (a, b) => {
      const rows = await Promise.all([
        new CustomerStore(a.db).ensure(HASH, 'ext-a', 100),
        new CustomerStore(b.db).ensure(HASH, 'ext-b', 100),
      ]);
      expect(rows[0]).toEqual(rows[1]);
    });
  });

  it('records the Meld customer once', async () => {
    await withStore(async (store) => {
      const customers = new CustomerStore(store.db);
      await customers.ensure(HASH, 'ext-1', 100);
      expect((await customers.attach(HASH, 'meld-1'))?.meldCustomerId).toBe('meld-1');
      expect((await customers.attach(HASH, 'meld-2'))?.meldCustomerId).toBe('meld-1');
      expect((await customers.ensure(HASH, 'ext-2', 200)).meldCustomerId).toBe('meld-1');
    });
  });

  it('attaches nothing to a key it has no row for', async () => {
    await withStore(async (store) => {
      expect(await new CustomerStore(store.db).attach(HASH, 'meld-1')).toBeUndefined();
    });
  });

  it.each(['alias-abc', `0x${'AB'.repeat(32)}`, `0x${'ab'.repeat(31)}`])('refuses %s as a key hash', async (hash) => {
    await withStore(async (store) => {
      await expect(new CustomerStore(store.db).ensure(hash, 'ext-1', 100)).rejects.toThrow(
        /meld_customers_hash_shape/,
      );
    });
  });
});
