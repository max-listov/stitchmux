/** Writes the price table that travels with the build: `bun scripts/model-prices.ts`. */
import { join } from 'node:path';
import { PRICE_TABLE_URL, priceTable } from '../src/usage/pricing/prices.ts';

const response = await fetch(PRICE_TABLE_URL);
if (!response.ok) throw new Error(`HTTP ${response.status}`);
const table = priceTable(await response.json(), new Date().toISOString());
const file = join(import.meta.dir, '../src/usage/pricing/bundledPrices.json');
await Bun.write(file, `${JSON.stringify(table)}\n`);
console.log(`${Object.keys(table.models).length} models, ${Bun.file(file).size} bytes`);
