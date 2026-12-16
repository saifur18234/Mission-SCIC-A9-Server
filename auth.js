import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { createAuthMiddleware, APIError } from "better-auth/api";
import { getClient, getDb, DB_NAME } from "./db.js";

const clientOrigins = [
  process.env.CLIENT_URL,
  process.env.NEXT_PUBLIC_CLIENT_URL,
].filter(Boolean);

// When the frontend and this API live on different sites (e.g. Vercel client
// + Vercel server), Lax cookies are not sent on fetch(); use None+Secure.
function crossOriginCookies() {
  try {
    const clientHost = new URL(process.env.CLIENT_URL).host;
    const serverHost = new URL(process.env.BETTER_AUTH_URL).host;
    if (process.env.NODE_ENV === "production" && clientHost !== serverHost) {
      return { sameSite: "none", secure: true };
    }
  } catch {
    /* env not set yet (local dev) — defaults are fine */
  }
  return undefined;
}

export const auth = betterAuth({
  database: mongodbAdapter(await getDb(), {
    client: getClient(),
  }),
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: clientOrigins,
  emailAndPassword: { enabled: true, minPasswordLength: 8, maxPasswordLength: 128 },
  // Server-side password complexity for email registration only.
  // Google OAuth accounts never pass through /sign-up/email, so they are unaffected.
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-up/email") return;
      const password = ctx.body?.password;
      if (typeof password !== "string") return; // length/type errors handled by Better Auth
      const hasUpper = /[A-Z]/.test(password);
      const hasLower = /[a-z]/.test(password);
      if (!hasUpper || !hasLower) {
        throw new APIError("BAD_REQUEST", {
          message: "Password must be at least 8 characters and include at least one uppercase and one lowercase letter.",
          code: "PASSWORD_COMPLEXITY",
        });
      }
    }),
  },
  // Google was previously only present as env vars. Wire it up for real.
  ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        socialProviders: {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          },
        },
      }
    : {}),
  plugins: [jwt()],
  user: {
    additionalFields: {
      // Client may *choose* user|vendor at signup; anything else is coerced
      // to "user" in the create hook below. "admin" can never be self-assigned.
      role: { type: "string", required: false, defaultValue: "user", input: true },
      // Never client-settable. Only the Stripe verify endpoint flips this.
      premium: { type: "boolean", required: false, defaultValue: false, input: false },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => ({
          data: {
            ...user,
            role: user.role === "vendor" ? "vendor" : "user",
            premium: false,
          },
        }),
      },
    },
  },
  advanced: {
    database: { generateId: false },
    ...(crossOriginCookies()
      ? { defaultCookieAttributes: crossOriginCookies() }
      : {}),
  },
  session: {
    cookieCache: {
      enabled: true,
      strategy: "jwt",
      // Short cache: role/premium changes must be visible quickly. All
      // protected APIs re-read the user from MongoDB anyway.
      maxAge: 60,
    },
  },
});

export { DB_NAME };
