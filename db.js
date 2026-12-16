import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";

// One shared MongoClient for the whole process (and, on serverless, across
// warm invocations via globalThis). Never create a client per request and
// never close it per request — that lifecycle caused MongoTopologyClosedError.
export const DB_NAME = process.env.MONGODB_DB || "pizzahub";

const cache = (globalThis.__pizzaMongo ??= {
  client: null,
  connectPromise: null,
  db: null,
  indexesPromise: null,
});

export function getClient() {
  if (!cache.client) {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not configured");
    cache.client = new MongoClient(process.env.MONGODB_URI, {
      maxPoolSize: 10,
    });
  }
  return cache.client;
}

export async function getDb() {
  if (cache.db) return cache.db;
  if (!cache.connectPromise) {
    const client = getClient();
    cache.connectPromise = client
      .connect()
      .then(() => {
        cache.db = client.db(DB_NAME);
        return cache.db;
      })
      .catch((err) => {
        // Allow the next request to retry instead of caching a dead promise.
        cache.connectPromise = null;
        throw err;
      });
  }
  return cache.connectPromise;
}

export async function ensureIndexes() {
  if (!cache.indexesPromise) {
    cache.indexesPromise = (async () => {
      const db = await getDb();
      await Promise.all([
        db.collection("products").createIndex({ status: 1, createdAt: -1 }),
        db.collection("products").createIndex({ vendorId: 1, createdAt: -1 }),
        db.collection("products").createIndex({ name: 1 }),
        db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ vendorId: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ status: 1, createdAt: -1 }),
        // Duplicate guard: one ACTIVE (pending/accepted) order per customer+item+deliveryDate.
        // Partial: historical orders without deliveryDate are excluded, and cancelled/completed
        // orders free the slot for a new order.
        db.collection("orders").createIndex(
          { customerId: 1, productId: 1, deliveryDate: 1 },
          {
            unique: true,
            name: "uniq_active_order_customer_product_date",
            partialFilterExpression: {
              status: { $in: ["pending", "accepted"] },
              deliveryDate: { $type: "string" },
            },
          }
        ),
        db
          .collection("payments")
          .createIndex({ stripeSessionId: 1 }, { unique: true }),
        db.collection("payments").createIndex({ userId: 1, createdAt: -1 }),
        db.collection("user").createIndex({ email: 1 }, { unique: true, sparse: true }),
        db.collection("user").createIndex({ role: 1, premium: 1 }),
      ]);
      return true;
    })().catch((err) => {
      cache.indexesPromise = null;
      throw err;
    });
  }
  return cache.indexesPromise;
}

// Better Auth (mongo adapter) stores _id as ObjectId but exposes string ids.
export function idFilter(id) {
  if (typeof id === "string" && ObjectId.isValid(id) && /^[a-fA-F0-9]{24}$/.test(id)) {
    return [{ _id: new ObjectId(id) }, { _id: id }];
  }
  return [{ _id: id }];
}

export async function findUserById(db, id) {
  for (const filter of idFilter(id)) {
    const user = await db.collection("user").findOne(filter);
    if (user) return user;
  }
  return null;
}

export { ObjectId };
