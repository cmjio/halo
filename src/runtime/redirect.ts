/**
 * A URL someone configured to receive Halo's requests (a webhook, a Slack incoming webhook, a
 * handoff) is sent to exactly as written. Following a redirect would re-send the body, and the
 * `Halo-Signature` that proves it came from Halo (a 307 or 308), or the announcement with its
 * approval link, to whatever address the answer names. Those requests use `redirect: "manual"`,
 * and a 3xx is a failed delivery.
 */

/** Why a response is a failed delivery because it is a redirect, or undefined if it isn't one. */
export function redirectProblem(res: Pick<Response, "status" | "headers">, url?: string): string | undefined {
  if (res.status < 300 || res.status >= 400) return undefined;
  const location = res.headers.get("location");
  let to = "somewhere else";
  if (location) {
    try {
      to = new URL(location, url).host;
    } catch {
      to = "an address that isn't a URL";
    }
  }
  return `answered ${res.status}, a redirect to ${to}; Halo doesn't follow redirects from a configured URL (it would send the body and signature on), so set the URL to where it ends up`;
}
