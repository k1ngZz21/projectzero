// Creates LinkUp MongoDB collections, JSON-schema validators and indexes,
// and checks that the server is a replica set (required for transactions).
import { connectMongo, ensureSchema } from '../api-mongo/db.js';
import { required } from '../shared/env.js';

const uri = required('MONGO_URI');
const dbName = required('MONGO_DB');
const { client } = await connectMongo(uri, dbName);
try {
  const hello = await client.db('admin').command({ hello: 1 });
  if (!hello.setName) {
    console.error('MongoDB is NOT running as a replica set. Transactions will fail.');
    console.error('See README.md > "MongoDB replica set" for the one-time configuration.');
    process.exitCode = 1;
  } else {
    console.log(`Replica set "${hello.setName}" detected, primary: ${hello.primary}`);
  }
  for (const name of [dbName, `${dbName}_test`]) {
    const db = client.db(name);
    await ensureSchema(db);
    const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
    console.log(`Database ${name}: ${cols.join(', ')}`);
  }
  console.log('MongoDB setup complete.');
} finally {
  await client.close();
}
