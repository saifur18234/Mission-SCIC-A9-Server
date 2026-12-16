import express from "express";
import "dotenv/config";
import cors from "cors";
import multer from "multer";
import Stripe from "stripe";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { toNodeHandler } from "better-auth/node";
import { ObjectId } from "mongodb";
import { getDb, ensureIndexes, findUserById } from "./db.js";
import { auth } from "./auth.js";
import { requireAuth, requireRole, getFreshUser } from "./middleware.js";

const app = express();
const port = process.env.PORT || 8000;
const CLIENT_URL = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID || "price_1UnCRhPT9ygnJ99iSaJZJPmS";
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

// ---------- CORS ----------
app.use(
  cors({
    origin: CLIENT_URL,
    credentials: true,
  })
);

// ---------- Better Auth (mounted on Express — no Next.js API routes) ----------
// Mounted before express.json(): the node handler reads the raw body itself.
app.use("/api/auth", toNodeHandler(auth));

// ---------- Shared DB middleware (singleton connection, never closed) ----------
app.use(express.json({ limit: "1mb" }));
app.use(async (req, res, next) => {
  try {
    await getDb();
    next();
  } catch (error) {
    res.status(500).json({ success: false, message: "Database connection failed" });
  }
});

const ok = (res, data, status = 200) => res.status(status).json({ success: true, ...data });
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const money = (n) => Math.round(Number(n) * 100) / 100;

app.get("/", (req, res) => res.send("Pizza Marketplace API is running."));
app.get("/health", (req, res) => ok(res, { status: "up" }));

// ---------- Current user ----------
app.get("/api/me", requireAuth, (req, res) => ok(res, { user: req.user }));

app.patch("/api/me/profile", requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const updates = {};
    if (typeof req.body.name === "string" && req.body.name.trim().length >= 2) {
      updates.name = req.body.name.trim().slice(0, 80);
    }
    if (typeof req.body.image === "string") {
      if (req.body.image && !/^https?:\/\//.test(req.body.image)) {
        return fail(res, 400, "Profile image must be a valid URL returned by the upload endpoint.");
      }
      updates.image = req.body.image || null;
    }
    if (!Object.keys(updates).length) return fail(res, 400, "Nothing to update.");
    // role / premium are deliberately never updatable here.
    updates.updatedAt = new Date();
    const { ObjectId: OID } = await import("mongodb");
    const filter = OID.isValid(req.user.id) ? { _id: new OID(req.user.id) } : { _id: req.user.id };
    await db.collection("user").updateOne(filter, { $set: updates });
    const fresh = await getFreshUser(req);
    ok(res, { user: fresh });
  } catch (err) {
    fail(res, 500, "Could not update profile.");
  }
});

// ---------- ImgBB upload (API key stays server-side) ----------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, WebP or GIF images are allowed."));
    }
    cb(null, true);
  },
});

app.post("/api/upload/image", (req, res) => {
  upload.single("image")(req, res, async (err) => {
    if (err) {
      const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return fail(res, status, err.message);
    }
    try {
      if (!req.file) return fail(res, 400, "No image file was uploaded.");
      if (!process.env.IMGBB_API_KEY) return fail(res, 500, "Image upload is not configured on the server.");
      const form = new FormData();
      form.append("image", req.file.buffer.toString("base64"));
      form.append("name", `pizza-user-${Date.now()}`);
      const resp = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`, {
        method: "POST",
        body: form,
      });
      const payload = await resp.json().catch(() => null);
      if (!resp.ok || !payload?.success) {
        return fail(res, 502, "ImgBB rejected the upload. Please try a different image.");
      }
      ok(res, { url: payload.data.url, displayUrl: payload.data.display_url });
    } catch {
      fail(res, 502, "Image upload failed. Please try again.");
    }
  });
});

// ---------- Stripe: Premium (one-time, backend-verified) ----------
app.post("/api/stripe/create-checkout-session", requireAuth, requireRole("vendor"), async (req, res) => {
  try {
    if (!stripe) return fail(res, 500, "Stripe is not configured on the server.");
    if (req.user.premium) return fail(res, 400, "Premium is already active on this account.");
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: req.user.email,
      client_reference_id: req.user.id,
      line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
      metadata: { userId: req.user.id, email: req.user.email, product: "vendor-premium-lifetime" },
      success_url: `${CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${CLIENT_URL}/payment/cancelled`,
    });
    ok(res, { url: session.url, sessionId: session.id });
  } catch (err) {
    fail(res, 500, "Could not start checkout. Please try again.");
  }
});

app.post("/api/stripe/verify-payment", requireAuth, async (req, res) => {
  try {
    if (!stripe) return fail(res, 500, "Stripe is not configured on the server.");
    const sessionId = String(req.body?.sessionId || req.body?.session_id || "");
    if (!sessionId.startsWith("cs_")) return fail(res, 400, "A valid Checkout Session ID is required.");

    const db = await getDb();
    // Idempotent fast path: this exact session was already verified.
    const existing = await db.collection("payments").findOne({ stripeSessionId: sessionId });
    if (existing && existing.userId === req.user.id) {
      return ok(res, { verified: true, premium: true, alreadyVerified: true, payment: existing });
    }

    // Never trust the frontend: fetch the real session from Stripe.
    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] });
    if (session.mode !== "payment") return fail(res, 400, "This checkout session is not a payment.");
    if (session.payment_status !== "paid") return fail(res, 400, "Payment has not completed yet.");
    if (session.metadata?.userId !== req.user.id || session.client_reference_id !== req.user.id) {
      return fail(res, 403, "This payment does not belong to your account.");
    }
    const lineItems = session.line_items?.data || [];
    const item = lineItems.find((li) => li.price?.id === STRIPE_PRICE_ID);
    if (!item || Number(item.quantity) !== 1) return fail(res, 400, "Unexpected items in this checkout session.");
    const price = await stripe.prices.retrieve(STRIPE_PRICE_ID);
    if (price.recurring) return fail(res, 400, "Configured price is not a one-time payment.");
    if (session.amount_total !== price.unit_amount) return fail(res, 400, "Payment amount does not match the Premium price.");

    const user = await findUserById(db, req.user.id);
    if (!user) return fail(res, 404, "User record not found.");

    const now = new Date();
    const payment = {
      userId: req.user.id,
      userEmail: req.user.email,
      stripeSessionId: session.id,
      stripePaymentIntentId: session.payment_intent || null,
      priceId: STRIPE_PRICE_ID,
      amount: money(session.amount_total / 100),
      currency: session.currency,
      status: "paid",
      createdAt: new Date(session.created * 1000),
      verifiedAt: now,
    };
    try {
      await db.collection("payments").insertOne(payment);
    } catch (err) {
      // Duplicate key = a concurrent verification already recorded it.
      if (err.code !== 11000) throw err;
      const dup = await db.collection("payments").findOne({ stripeSessionId: session.id });
      return ok(res, { verified: true, premium: true, alreadyVerified: true, payment: dup });
    }

    const filter = user._id instanceof ObjectId ? { _id: user._id } : { _id: user._id };
    await db.collection("user").updateOne(filter, {
      $set: {
        premium: true,
        premiumActivatedAt: now,
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId: session.payment_intent || null,
        updatedAt: now,
      },
    });
    ok(res, { verified: true, premium: true, payment });
  } catch (err) {
    if (err.type === "StripeInvalidRequestError") return fail(res, 400, "Checkout session not found in Stripe.");
    fail(res, 500, "Payment verification failed. Please retry.");
  }
});

app.get("/api/stripe/payment-status", requireAuth, async (req, res) => {
  const db = await getDb();
  const payments = await db.collection("payments").find({ userId: req.user.id }).sort({ createdAt: -1 }).toArray();
  ok(res, { premium: req.user.premium, payments });
});

// ---------- Products ----------
function validateProduct(body, partial = false) {
  const errors = [];
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== "string" || body.name.trim().length < 2 || body.name.length > 120) errors.push("Product name is required (2–120 characters).");
  }
  if (!partial || body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.trim().length < 10 || body.description.length > 1000) errors.push("Description must be 10–1000 characters.");
  }
  if (!partial || body.price !== undefined) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0 || price > 10000) errors.push("Price must be a number greater than 0.");
  }
  if (body.image !== undefined && body.image !== "" && !/^https?:\/\//.test(String(body.image))) errors.push("Product image must be a valid image URL.");
  return errors;
}

app.get("/api/products", async (req, res) => {
  try {
    const db = await getDb();
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(24, Math.max(1, parseInt(req.query.limit || "12", 10)));
    const filter = { status: "approved" };
    if (req.query.search) filter.name = { $regex: escapeRegex(req.query.search), $options: "i" };
    if (req.query.category) filter.category = req.query.category;
    const min = Number(req.query.minPrice);
    const max = Number(req.query.maxPrice);
    if (Number.isFinite(min) || Number.isFinite(max)) {
      filter.price = {};
      if (min > 0) filter.price.$gte = min;
      if (max > 0) filter.price.$lte = max;
    }
    const sortMap = {
      newest: { createdAt: -1 },
      "price-asc": { price: 1 },
      "price-desc": { price: -1 },
    };
    const sort = sortMap[req.query.sort] || sortMap.newest;
    const [products, total] = await Promise.all([
      db.collection("products").find(filter).sort(sort).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("products").countDocuments(filter),
    ]);
    ok(res, { products, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch {
    fail(res, 500, "Could not load products.");
  }
});

app.get("/api/products/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return fail(res, 404, "Product not found.");
    const db = await getDb();
    const product = await db.collection("products").findOne({ _id: new ObjectId(req.params.id) });
    if (!product) return fail(res, 404, "Product not found.");
    if (product.status !== "approved") {
      const user = await getFreshUser(req).catch(() => null);
      const allowed = user && (user.role === "admin" || user.id === product.vendorId);
      if (!allowed) return fail(res, 404, "Product not found.");
    }
    ok(res, { product });
  } catch {
    fail(res, 500, "Could not load this product.");
  }
});

app.post("/api/products", requireAuth, requireRole("vendor"), async (req, res) => {
  try {
    // Premium is re-read from MongoDB in requireAuth (req.user.premium).
    if (!req.user.premium) {
      return fail(res, 403, "Premium is required to create products. Activate Premium first.");
    }
    const errors = validateProduct(req.body);
    if (errors.length) return fail(res, 400, errors.join(" "));
    const db = await getDb();
    const now = new Date();
    const product = {
      name: req.body.name.trim(),
      description: req.body.description.trim(),
      price: money(req.body.price),
      category: "Pizza",
      image: req.body.image || "",
      vendorId: req.user.id,
      vendorName: req.user.name,
      vendorEmail: req.user.email,
      status: "pending", // never trust a client-sent status
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("products").insertOne(product);
    ok(res, { product: { ...product, _id: result.insertedId } }, 201);
  } catch {
    fail(res, 500, "Could not create the product.");
  }
});

app.get("/api/vendor/products", requireAuth, requireRole("vendor", "admin"), async (req, res) => {
  const db = await getDb();
  const products = await db.collection("products").find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray();
  ok(res, { products });
});

app.put("/api/products/:id", requireAuth, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return fail(res, 404, "Product not found.");
    const db = await getDb();
    const product = await db.collection("products").findOne({ _id: new ObjectId(req.params.id) });
    if (!product) return fail(res, 404, "Product not found.");
    const isOwner = product.vendorId === req.user.id;
    const isAdmin = req.user.role === "admin";
    if (!isOwner && !isAdmin) return fail(res, 403, "You can only edit your own products.");
    const errors = validateProduct(req.body, true);
    if (errors.length) return fail(res, 400, errors.join(" "));
    const updates = { updatedAt: new Date() };
    if (req.body.name !== undefined) updates.name = String(req.body.name).trim();
    if (req.body.description !== undefined) updates.description = String(req.body.description).trim();
    if (req.body.price !== undefined) updates.price = money(req.body.price);
    if (req.body.image !== undefined) updates.image = req.body.image;
    updates.category = "Pizza";
    // Vendor edits to an approved product go back to pending for re-approval.
    if (isOwner && !isAdmin && product.status === "approved") updates.status = "pending";
    await db.collection("products").updateOne({ _id: product._id }, { $set: updates });
    ok(res, { product: { ...product, ...updates } });
  } catch {
    fail(res, 500, "Could not update the product.");
  }
});

app.delete("/api/products/:id", requireAuth, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return fail(res, 404, "Product not found.");
    const db = await getDb();
    const product = await db.collection("products").findOne({ _id: new ObjectId(req.params.id) });
    if (!product) return fail(res, 404, "Product not found.");
    if (product.vendorId !== req.user.id && req.user.role !== "admin") {
      return fail(res, 403, "You can only delete your own products.");
    }
    await db.collection("products").deleteOne({ _id: product._id });
    ok(res, { deleted: true });
  } catch {
    fail(res, 500, "Could not delete the product.");
  }
});

// ---------- Orders ----------
app.post("/api/orders", requireAuth, async (req, res) => {
  try {
    const quantity = parseInt(req.body?.quantity, 10);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) return fail(res, 400, "Quantity must be between 1 and 50.");
    if (!ObjectId.isValid(req.body?.productId)) return fail(res, 404, "Product not found.");
    const db = await getDb();
    const product = await db.collection("products").findOne({ _id: new ObjectId(req.body.productId) });
    if (!product || product.status !== "approved") return fail(res, 404, "This product is not available to order.");
    const now = new Date();
    const order = {
      customerId: req.user.id,
      customerName: req.user.name,
      customerEmail: req.user.email,
      productId: String(product._id),
      vendorId: product.vendorId,
      vendorName: product.vendorName,
      productName: product.name,
      productImage: product.image || "",
      price: money(product.price),
      quantity,
      totalAmount: money(product.price * quantity),
      status: "pending",
      paymentStatus: "demo_not_charged",
      paymentLabel: "Demo Payment — no real payment processed",
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("orders").insertOne(order);
    ok(res, { order: { ...order, _id: result.insertedId } }, 201);
  } catch {
    fail(res, 500, "Could not place the order.");
  }
});

app.get("/api/orders/my", requireAuth, async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ customerId: req.user.id }).sort({ createdAt: -1 }).toArray();
  ok(res, { orders });
});

app.patch("/api/orders/:id/cancel", requireAuth, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return fail(res, 404, "Order not found.");
    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id: new ObjectId(req.params.id) });
    if (!order) return fail(res, 404, "Order not found.");
    if (order.customerId !== req.user.id && req.user.role !== "admin") return fail(res, 403, "This is not your order.");
    if (order.status !== "pending") return fail(res, 400, "Only pending orders can be cancelled by the customer.");
    await db.collection("orders").updateOne({ _id: order._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
    ok(res, { order: { ...order, status: "cancelled" } });
  } catch {
    fail(res, 500, "Could not cancel the order.");
  }
});

app.get("/api/vendor/orders", requireAuth, requireRole("vendor", "admin"), async (req, res) => {
  const db = await getDb();
  const filter = req.user.role === "admin" ? {} : { vendorId: req.user.id };
  if (req.query.status) filter.status = req.query.status;
  const orders = await db.collection("orders").find(filter).sort({ createdAt: -1 }).toArray();
  ok(res, { orders });
});

const ORDER_TRANSITIONS = {
  pending: ["accepted", "cancelled"],
  accepted: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

app.patch("/api/vendor/orders/:id/status", requireAuth, requireRole("vendor", "admin"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return fail(res, 404, "Order not found.");
    const nextStatus = String(req.body?.status || "");
    if (!["accepted", "cancelled", "completed"].includes(nextStatus)) return fail(res, 400, "Invalid order status.");
    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id: new ObjectId(req.params.id) });
    if (!order) return fail(res, 404, "Order not found.");
    if (order.vendorId !== req.user.id && req.user.role !== "admin") return fail(res, 403, "This order does not belong to your products.");
    if (!(ORDER_TRANSITIONS[order.status] || []).includes(nextStatus)) {
      return fail(res, 400, `An order in "${order.status}" cannot move to "${nextStatus}".`);
    }
    await db.collection("orders").updateOne({ _id: order._id }, { $set: { status: nextStatus, updatedAt: new Date() } });
    ok(res, { order: { ...order, status: nextStatus } });
  } catch {
    fail(res, 500, "Could not update the order.");
  }
});

app.get("/api/vendor/stats", requireAuth, requireRole("vendor"), async (req, res) => {
  const db = await getDb();
  const [products, orders] = await Promise.all([
    db.collection("products").find({ vendorId: req.user.id }).toArray(),
    db.collection("orders").find({ vendorId: req.user.id }).toArray(),
  ]);
  const byStatus = (arr) => arr.reduce((acc, x) => ((acc[x.status] = (acc[x.status] || 0) + 1), acc), {});
  ok(res, {
    stats: {
      totalProducts: products.length,
      approvedProducts: products.filter((p) => p.status === "approved").length,
      pendingProducts: products.filter((p) => p.status === "pending").length,
      ordersByStatus: byStatus(orders),
      totalOrders: orders.length,
    },
  });
});

// ---------- Admin ----------
app.get("/api/admin/stats", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb();
  const [users, products, orders] = await Promise.all([
    db.collection("user").find({}).toArray(),
    db.collection("products").find({}).toArray(),
    db.collection("orders").find({}).toArray(),
  ]);
  ok(res, {
    stats: {
      totalUsers: users.length,
      totalVendors: users.filter((u) => u.role === "vendor").length,
      totalCustomers: users.filter((u) => !u.role || u.role === "user").length,
      totalAdmins: users.filter((u) => u.role === "admin").length,
      premiumVendors: users.filter((u) => u.role === "vendor" && u.premium === true).length,
      totalProducts: products.length,
      pendingProducts: products.filter((p) => p.status === "pending").length,
      approvedProducts: products.filter((p) => p.status === "approved").length,
      rejectedProducts: products.filter((p) => p.status === "rejected").length,
      totalOrders: orders.length,
      pendingOrders: orders.filter((o) => o.status === "pending").length,
      completedOrders: orders.filter((o) => o.status === "completed").length,
    },
  });
});

app.get("/api/admin/users", requireAuth, requireRole("admin"), async (req, res) => {
  try {
    const db = await getDb();
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || "20", 10)));
    const filter = {};
    if (req.query.role) filter.role = req.query.role;
    else if (req.query.role === "user") filter.role = { $in: ["user", null] };
    if (req.query.premium === "true") filter.premium = true;
    if (req.query.premium === "false") filter.premium = { $ne: true };
    if (req.query.search) {
      const rx = { $regex: escapeRegex(req.query.search), $options: "i" };
      filter.$or = [{ name: rx }, { email: rx }];
    }
    const [docs, total] = await Promise.all([
      db.collection("user").find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("user").countDocuments(filter),
    ]);
    // Never expose passwords/tokens/session data — project safe fields only.
    const users = docs.map((u) => ({
      id: String(u._id),
      name: u.name || "",
      email: u.email || "",
      image: u.image || null,
      role: u.role || "user",
      premium: u.premium === true,
      emailVerified: u.emailVerified ?? null,
      createdAt: u.createdAt || null,
    }));
    ok(res, { users, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch {
    fail(res, 500, "Could not load users.");
  }
});

app.get("/api/admin/products", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb();
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) filter.name = { $regex: escapeRegex(req.query.search), $options: "i" };
  const products = await db.collection("products").find(filter).sort({ createdAt: -1 }).toArray();
  ok(res, { products });
});

app.patch("/api/admin/products/:id/status", requireAuth, requireRole("admin"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return fail(res, 404, "Product not found.");
    const status = String(req.body?.status || "");
    if (!["approved", "rejected", "pending"].includes(status)) return fail(res, 400, "Invalid status.");
    const db = await getDb();
    const result = await db.collection("products").updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: { status, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) return fail(res, 404, "Product not found.");
    ok(res, { status });
  } catch {
    fail(res, 500, "Could not update product status.");
  }
});

app.get("/api/admin/orders", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb();
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) {
    const rx = { $regex: escapeRegex(req.query.search), $options: "i" };
    filter.$or = [{ productName: rx }, { customerName: rx }, { customerEmail: rx }, { vendorName: rx }];
  }
  const orders = await db.collection("orders").find(filter).sort({ createdAt: -1 }).toArray();
  ok(res, { orders });
});

app.get("/api/admin/payments", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb();
  const payments = await db.collection("payments").find({}).sort({ createdAt: -1 }).toArray();
  // Attach vendor names from the user collection for display.
  const enriched = await Promise.all(
    payments.map(async (p) => {
      const u = p.userId ? await findUserById(db, p.userId) : null;
      return { ...p, userName: u?.name || "", premium: u?.premium === true };
    })
  );
  ok(res, { payments: enriched });
});

// ---------- Legacy study-group endpoints (preserved, now session-secured) ----------
const JWKS = createRemoteJWKSet(
  new URL(`${(process.env.BETTER_AUTH_URL || "http://localhost:8000").replace(/\/$/, "")}/api/auth/jwks`)
);
const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.split(" ")[1];
  if (!token) return res.status(401).send({ msg: "Unauthorized!" });
  try {
    const { payload } = await jwtVerify(token, JWKS);
    req.jwtEmail = payload.email;
    next();
  } catch {
    return res.status(401).send({ msg: "Unauthorized!" });
  }
};

app.post("/groups", verifyToken, async (req, res) => {
  const db = await getDb();
  const { _id, userEmail, ...data } = req.body; // creator identity comes from the token
  const result = await db.collection("groups").insertOne({ ...data, userEmail: req.jwtEmail });
  res.send(result);
});
app.get("/groups", verifyToken, async (req, res) => {
  const db = await getDb();
  res.send(await db.collection("groups").find().sort({ createdAt: -1 }).toArray());
});
app.get("/groups/:id", verifyToken, async (req, res) => {
  try {
    const db = await getDb();
    const group = await db.collection("groups").findOne({ _id: new ObjectId(req.params.id) });
    if (!group) return res.status(404).send({ message: "Group not found" });
    res.send(group);
  } catch (err) {
    res.status(500).send({ message: "Failed to fetch group", error: err.message });
  }
});
app.get("/my-groups/:email", verifyToken, async (req, res) => {
  if (req.jwtEmail !== req.params.email) return res.status(403).send({ message: "Forbidden" });
  const db = await getDb();
  res.send(await db.collection("groups").find({ userEmail: req.params.email }).sort({ createdAt: -1 }).toArray());
});
app.put("/groups/:id", verifyToken, async (req, res) => {
  const db = await getDb();
  const group = await db.collection("groups").findOne({ _id: new ObjectId(req.params.id) });
  if (!group) return res.status(404).send({ message: "Group not found" });
  if (group.userEmail !== req.jwtEmail) return res.status(403).send({ message: "Forbidden" });
  const { _id, userEmail, ...data } = req.body;
  res.send(await db.collection("groups").updateOne({ _id: group._id }, { $set: data }));
});
app.delete("/groups/:id", verifyToken, async (req, res) => {
  const db = await getDb();
  const group = await db.collection("groups").findOne({ _id: new ObjectId(req.params.id) });
  if (!group) return res.status(404).send({ message: "Group not found" });
  if (group.userEmail !== req.jwtEmail) return res.status(403).send({ message: "Forbidden" });
  res.send(await db.collection("groups").deleteOne({ _id: group._id }));
});
app.post("/groups/:id/join", verifyToken, async (req, res) => {
  try {
    const db = await getDb();
    const group = await db.collection("groups").findOne({ _id: new ObjectId(req.params.id) });
    if (!group) return res.status(404).send({ message: "Group not found" });
    const email = req.jwtEmail;
    if (group.userEmail === email) return res.status(400).send({ message: "You are the creator of this group" });
    if (group.members?.includes(email)) return res.status(400).send({ message: "You have already joined this group" });
    res.send({ success: true, message: "Joined successfully", result: await db.collection("groups").updateOne({ _id: group._id }, { $addToSet: { members: email } }) });
  } catch (err) {
    res.status(500).send({ message: "Failed to join", error: err.message });
  }
});
app.get("/joined-groups/:email", verifyToken, async (req, res) => {
  if (req.jwtEmail !== req.params.email) return res.status(403).send({ message: "Forbidden" });
  const db = await getDb();
  res.send(await db.collection("groups").find({ members: req.params.email }).sort({ createdAt: -1 }).toArray());
});

// ---------- 404 / boot ----------
app.use((req, res) => fail(res, 404, "API route not found."));

await ensureIndexes().catch((e) => console.error("Index creation failed:", e.message));
if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => console.log(`Pizza Marketplace Express server on ${port}`));
}
export default app;
