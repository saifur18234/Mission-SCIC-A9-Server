// One-off, safe migration: copy DB `studycircling` -> `pizzahub` on the same cluster.
// 1. Exports a timestamped JSON backup (Extended JSON) under <workspace>/backups/
// 2. Copies every document preserving _id and BSON types, recreates indexes
// 3. Verifies per-collection counts match before finishing
// The source database is NEVER modified or deleted by this script.
// Usage: node scripts/migrate-db.mjs   (run from the Server folder)
import "dotenv/config";
import fs from "fs";
import path from "path";
import { MongoClient } from "mongodb";
import { EJSON } from "bson";

const SOURCE_DB = process.env.MIGRATE_FROM_DB || "studycircling";
const TARGET_DB = process.env.MIGRATE_TO_DB || "pizzahub";
const BACKUP_ROOT = path.resolve(process.cwd(), "..", "backups");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(BACKUP_ROOT, `${SOURCE_DB}-${stamp}`);
fs.mkdirSync(backupDir, { recursive: true });

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
try {
  const source = client.db(SOURCE_DB);
  const target = client.db(TARGET_DB);

  // Safety: refuse to run into a non-empty target.
  const targetCols = await target.listCollections().toArray();
  for (const c of targetCols) {
    const n = await target.collection(c.name).countDocuments();
    if (n > 0) throw new Error(`Target DB "${TARGET_DB}" is not empty (${c.name}: ${n}). Aborting.`);
  }

  const collections = await source.listCollections().toArray();
  const manifest = { sourceDb: SOURCE_DB, targetDb: TARGET_DB, createdAt: new Date().toISOString(), collections: {} };

  for (const { name } of collections) {
    const docs = await source.collection(name).find({}).toArray();
    // Backup (Extended JSON preserves ObjectId/Date shapes)
    fs.writeFileSync(path.join(backupDir, `${name}.json`), EJSON.stringify(docs, null, 2));
    // Copy preserving _id + BSON types
    if (docs.length) await target.collection(name).insertMany(docs, { ordered: false });
    // Recreate indexes (skip the default _id index)
    const indexes = await source.collection(name).indexes();
    for (const idx of indexes) {
      if (idx.name === "_id_") continue;
      const { key, background, ...opts } = idx;
      await target.collection(name).createIndex(key, opts);
    }
    const targetCount = await target.collection(name).countDocuments();
    manifest.collections[name] = { source: docs.length, target: targetCount };
    console.log(`${name}: source=${docs.length} target=${targetCount} ${docs.length === targetCount ? "OK" : "MISMATCH"}`);
    if (docs.length !== targetCount) throw new Error(`Count mismatch in ${name} — aborting before any env change.`);
  }

  fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`Backup written to ${backupDir}`);
  console.log("Migration copy verified. Source DB untouched.");
} finally {
  await client.close();
}
