/**
 * Who may call what. TOOLS_SECRET and admin users: everything. Mishlav's users: only the routes listed here, so a
 * route added later is closed to them until someone opens it on purpose.
 *
 * Open to Mishlav: what happened (summary, calls + recordings + transcripts, contacts and their Excel export, a lead
 * added by hand, rep tasks, the dialer's state),
 * the study days (they edit them), and a test call to their own phone (routes/phone.ts /api/me/*).
 * Closed: the server's logs, the dialer switch, the bot's voice, the Gold feed, test tooling (scenarios, scores,
 * dialing any number or a contact), the bot's tool endpoints and the users.
 */
import type { PublicUser, Role } from "./users";

export interface Principal {
  role: Role;
  via: "secret" | "session";
  /** the logged-in person (via a session); null with TOOLS_SECRET */
  user: PublicUser | null;
  /** an admin looking at the dashboard as Mishlav's users see it (role is then "mishlav") */
  viewingAs?: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

const SEG = "[^/]+";
const MISHLAV: [method: string, path: RegExp][] = [
  ["GET", /^\/auth\/me$/],
  ["POST", /^\/auth\/password$/],
  ["GET", /^\/api\/admin\/summary$/],
  ["GET", /^\/api\/admin\/review-status$/], // are today's numbers verified (the overview's ✅)
  ["GET", /^\/api\/admin\/dialer$/], // its state; start / stop stay ours
  ["GET", new RegExp(`^/api/admin/contacts(/${SEG})?$`)],
  ["GET", /^\/api\/admin\/contacts-export$/], // the contacts screen as Excel (the removal list, Eden 30.11)
  ["POST", /^\/api\/admin\/contacts$/], // a lead added by hand (called the college, wrote by email)
  ["POST", /^\/api\/admin\/contacts-import$/], // Gold's Excel: new leads only (Guy, 1.12)
  ["GET", /^\/api\/admin\/stream$/], // "the contacts changed": the screens they see re-read
  ["GET", new RegExp(`^/api/admin/calls(/${SEG}(/recording)?)?$`)],
  ["GET", /^\/api\/admin\/rep-tasks$/],
  ["POST", new RegExp(`^/api/admin/rep-tasks/${SEG}/done$`)],
  ["GET", /^\/api\/admin\/study-days$/],
  ["POST", new RegExp(`^/api/admin/study-days(/${SEG}(/(archive|restore))?)?$`)],
  ["GET", /^\/test\/phone$/], // the line's state for the top bar (its log is left out for them: routes/phone.ts)
  ["GET", /^\/api\/me\/test-call$/],
  ["POST", /^\/api\/me\/test-call$/],
  ["POST", /^\/api\/me\/hangup$/],
];

export function mayCall(role: Role, method: string, path: string): boolean {
  if (role === "admin") return true;
  return MISHLAV.some(([m, re]) => m === method && re.test(path));
}

export const isAdmin = (p: Principal | null | undefined) => p?.role === "admin";

/** The header an admin's dashboard sends to see exactly what Mishlav's users see. It only ever lowers the role:
 * from anyone else it is ignored. */
export const VIEW_AS_HEADER = "x-view-as";

export function viewAs(p: Principal, header: unknown): Principal {
  return p.role === "admin" && header === "mishlav" ? { ...p, role: "mishlav", viewingAs: true } : p;
}
