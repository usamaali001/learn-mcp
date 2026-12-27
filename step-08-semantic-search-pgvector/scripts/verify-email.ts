/**
 * Marks one account's email as VERIFIED, by hand, in the sign-in database (step 7).
 *
 *   npm run auth:verify-email:prod -- --email sara@example.com     the deployed sign-in database
 *   npm run auth:verify-email -- --email sara@example.com          the local one (npm run dev)
 *
 * WHY THIS EXISTS: invitations are accepted only by a signed-in person whose email is verified
 * (requireEmailVerificationOnInvitation in src/auth/create-auth.ts). Normally a verification email
 * proves the person owns the address, but this server sends no email yet. Until it does, an operator
 * (you) confirms the person's address another way (they told you in person, or from your company
 * directory) and then runs this. Running it for an address you have NOT confirmed would let whoever
 * signed up with it accept invitations meant for its real owner. See step 7's TENANCY.md.
 */
import { EMAIL, argument, d1 } from "./d1.ts";

function main(): void {
  const email = argument("--email");
  const local = process.argv.includes("--local");
  if (!email || !EMAIL.test(email)) throw new Error("Give the email to mark as verified: --email sara@example.com");

  const users = d1<{ id: string; emailVerified: number }>(
    `SELECT "id", "emailVerified" FROM "user" WHERE lower("email") = lower('${email}')`,
    local,
  );
  if (users.length === 0) throw new Error(`No account with the email ${email} in the ${local ? "local" : "deployed"} sign-in database. They sign up first.`);
  if (users[0]!.emailVerified) {
    console.log(`${email} is already verified. Nothing to do.`);
    return;
  }
  d1(`UPDATE "user" SET "emailVerified" = 1, "updatedAt" = '${new Date().toISOString()}' WHERE lower("email") = lower('${email}')`, local);
  console.log(`${email} is now verified. They can accept their invitations at /invitations.`);
}

try {
  main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
