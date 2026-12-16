import { fromNodeHeaders } from "better-auth/node";
import { auth } from "./auth.js";
import { getDb, findUserById } from "./db.js";

// Session comes from Better Auth; role/premium are always re-read from the
// MongoDB user document (source of truth), never trusted from the client
// or from a possibly-stale session cookie cache.
export async function getFreshUser(req) {
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });
  if (!session?.user) return null;
  const db = await getDb();
  const doc = await findUserById(db, session.user.id);
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: doc.name || session.user.name || "User",
    email: doc.email || session.user.email,
    image: doc.image || null,
    role: doc.role === "admin" || doc.role === "vendor" ? doc.role : "user",
    premium: doc.premium === true,
    // Optional admin-set flag; absent/false = not blocked (existing users unaffected).
    blocked: doc.blocked === true || doc.isBlocked === true,
    createdAt: doc.createdAt || null,
  };
}

export async function requireAuth(req, res, next) {
  try {
    const user = await getFreshUser(req);
    if (!user) return res.status(401).json({ success: false, message: "Please log in first." });
    if (user.blocked) return res.status(403).json({ success: false, message: "Your account has been blocked. Please contact support." });
    req.user = user;
    next();
  } catch (err) {
    res.status(500).json({ success: false, message: "Authentication failed.", error: err.message });
  }
}

export const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!req.user) return res.status(401).json({ success: false, message: "Please log in first." });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ success: false, message: "You do not have permission to do this." });
    }
    next();
  };
