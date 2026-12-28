import { openStorage } from '../storage.js';

const db = await openStorage(process.env.DATABASE_URL);
await db.end();
console.log('Pulse migrations applied');
