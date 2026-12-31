import { Store } from '../src/store.mjs';
export async function storeWith(config, secrets) {
  const store = Store.fromStdin('', async () => {});
  await store.setConfig({config, secrets});
  return store;
}
