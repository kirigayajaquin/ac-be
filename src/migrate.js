import { cloudDatabase, initialize } from './db.js';

const db = cloudDatabase();
try {
  await initialize(db);
  console.log('Skema Airchive siap.');
} finally {
  await db.end();
}
