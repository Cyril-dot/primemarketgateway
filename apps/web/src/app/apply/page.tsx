import { redirect } from "next/navigation";

/**
 * /apply is gone as a page: registration and the merchant
 * application are one flow now, and it lives at /register.
 * The route itself stays valid (a 307 to the one flow), so
 * every old link, bookmark and dashboard button still lands
 * in the right place — including for a signed-in merchant,
 * whose /register detects their application and resumes it
 * or shows its status.
 */
export default function Apply() {
  redirect("/register");
}
