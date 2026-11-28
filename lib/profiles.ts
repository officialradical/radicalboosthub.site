// Customer usernames. Each Netlify Identity account gets exactly one unique username.
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { customerProfiles } from "../db/schema.js";

export const USERNAME_RE = /^[A-Za-z0-9_.]{3,20}$/;
export const usernameError = "Usernames must be 3–20 characters: letters, numbers, dots or underscores.";

export const normalizeUsername = (u: unknown) => String(u ?? "").trim();

export async function getProfile(userId: string) {
  const [p] = await db.select().from(customerProfiles).where(eq(customerProfiles.userId, userId));
  return p ?? null;
}

export async function isUsernameTaken(username: string) {
  const [p] = await db
    .select({ userId: customerProfiles.userId })
    .from(customerProfiles)
    .where(eq(customerProfiles.usernameLower, username.toLowerCase()));
  return Boolean(p);
}

// Claims a username for an account. Returns the profile, or null if the name is taken by someone else.
// The unique index on username_lower makes this safe even if two people sign up at the same moment.
export async function claimUsername(userId: string, email: string, username: string) {
  const existing = await getProfile(userId);
  if (existing) return existing;
  const [p] = await db
    .insert(customerProfiles)
    .values({ userId, email, username, usernameLower: username.toLowerCase() })
    .onConflictDoNothing()
    .returning();
  if (p) return p;
  return getProfile(userId); // null when the username belongs to another account
}

export async function usernamesFor(userIds: string[]) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return new Map<string, string>();
  const rows = await db.select().from(customerProfiles).where(inArray(customerProfiles.userId, ids));
  return new Map(rows.map((r) => [r.userId, r.username]));
}
