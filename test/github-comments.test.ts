/** GitHub.list_comments: an issue's comments, oldest first, in one capped request. */

import { describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";

function setup() {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: new URL(String(input)), init });
    return Response.json([{ id: 1, user: { login: "ana" }, body: "first" }, { id: 2, user: { login: "bo" }, body: "second" }]);
  }) as typeof globalThis.fetch;
  const rt = (src: string) => new HaloRuntime({ env: { GH: "ghp_1" }, fetch, vectorPath: ":memory:", threadPath: ":memory:", logger: { log() {}, warn() {} } }).load(parse(src));
  return { calls, rt };
}

describe("GitHub.list_comments", () => {
  test("asks for the issue's comments with the token, and returns them as GitHub does", async () => {
    const { calls, rt } = setup();
    const r = rt(`tool Repo : GitHub(Env.GH, repo: "acme/shop")
pipeline P(n: String) -> Result:
  n |> Repo.list_comments(number: n)`);
    const out = (await r.execute("P", { n: "42" })) as Array<{ body: string }>;
    expect(out.map((c) => c.body)).toEqual(["first", "second"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/repos/acme/shop/issues/42/comments");
    expect(calls[0]!.url.search).toBe("?per_page=30");
    expect(calls[0]!.init.method).toBe("GET");
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer ghp_1");
    await r.close();
  });

  test("limit: is clamped to 1..100, and the number can't change the path", async () => {
    const { calls, rt } = setup();
    const r = rt(`tool Repo : GitHub(Env.GH, repo: "acme/shop")
pipeline P(n: String) -> Result:
  n |> Repo.list_comments(number: n, limit: 20) as a
    |> Repo.list_comments(number: n, limit: 500) as b
    |> Repo.list_comments(number: n, limit: 0) as c
    |> Repo.list_comments(number: "1/../../pulls", limit: 5) as d`);
    await r.execute("P", { n: "7" });
    expect(calls.map((c) => c.url.search)).toEqual(["?per_page=20", "?per_page=100", "?per_page=30", "?per_page=5"]);
    expect(calls[3]!.url.pathname).toBe("/repos/acme/shop/issues/1%2F..%2F..%2Fpulls/comments");
    await r.close();
  });

  test("needs a number", async () => {
    const { rt } = setup();
    const r = rt(`tool Repo : GitHub(Env.GH, repo: "acme/shop")
pipeline P(n: String) -> Result:
  n |> Repo.list_comments()`);
    await expect(r.execute("P", { n: "x" })).rejects.toThrow("Repo.list_comments needs number:");
    await r.close();
  });
});
