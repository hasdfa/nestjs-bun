import { fileURLToPath } from 'node:url';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is missing');

await using sql = new Bun.SQL(url);
await sql.file(fileURLToPath(new URL('../schema.sql', import.meta.url)));
console.log('Schema applied');
