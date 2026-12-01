/** The image-contest example: fan out styles, a vision model picks, a person confirms, the winner passes on. */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { collectMedia, isMediaRef, MemoryBlobStore } from "../src/runtime/media";
import { mockEverything, splitMocks } from "../src/runtime/mocks";
import { HaloRuntime, type InterruptRequest, type MockRequest } from "../src/runtime/runtime";

const quiet = { log() {}, warn() {} };
const root = resolve(`${import.meta.dir}/..`);

describe("examples/patterns/image-contest.halo", () => {
  const file = join(root, "examples/patterns/image-contest.halo");
  const load = async (answer: unknown = { approved: true }) => {
    const program = parse(readFileSync(file, "utf8"));
    expect(program.errors).toEqual([]);
    expect(validate(program)).toEqual([]);
    const { mocks, live } = splitMocks(JSON.parse(readFileSync(join(root, "examples/patterns/image-contest.mocks.json"), "utf8")), "image-contest.mocks.json");
    const asked: MockRequest[] = [];
    const shown: InterruptRequest[] = [];
    const rt = new HaloRuntime({ env: {}, blobs: new MemoryBlobStore(), logger: quiet, onInterrupt: (req) => (shown.push(req), answer as never) }).load(program);
    mockEverything(rt, program, live);
    rt.mockAll({ ...mocks, "Picker.choose": (req: MockRequest) => (asked.push(req), (mocks["Picker.choose"] as unknown)) });
    return { rt, asked, shown };
  };

  test("three styles are drawn, the judge is shown the files, a person is shown the candidates, and the winner passes on", async () => {
    const { rt, asked, shown } = await load();
    const r = await rt.run("ImageContest", { subject: "a lighthouse in a storm" });
    expect(r.status).toBe("completed");
    const shots = (r.context.data as { shots: Array<{ images: any[] }> }).shots;
    expect(shots.map((s) => s.images[0].name)).toEqual(["watercolour.png", "woodcut print.png", "flat vector.png"]);
    // The judge got the three pictures themselves, with their labels in the prompt.
    expect(asked[0]!.media).toHaveLength(3);
    expect(asked[0]!.prompt).toContain("[image: woodcut print.png #");
    // The person got them too, with the judge's reason.
    expect(collectMedia(shown[0]!.attachments)).toHaveLength(3);
    expect(shown[0]!.message).toBe("The judge chose picture 1: The woodcut print has the strongest composition and shows the whole subject.. Use it?");
    // The judge chose picture 1, and that exact file is what comes out.
    expect(r.output).toEqual(shots[1]!.images[0]);
    expect(isMediaRef(r.output)).toBe(true);
    expect(r.context.meta.cost).toBe(0);
  });

  test("a person who says no stops it there: the winner is never passed on", async () => {
    const { rt } = await load({ approved: false });
    const r = await rt.run("ImageContest", { subject: "a lighthouse" });
    expect(r.status).toBe("halted");
  });

  test("halo test runs it from the command line", () => {
    const work = mkdtempSync(join(tmpdir(), "halo-contest-"));
    try {
      const p = Bun.spawnSync(["bun", join(root, "index.ts"), "test", file, "--arg", "subject=a lighthouse", "--mocks", join(root, "examples/patterns/image-contest.mocks.json")], { cwd: work, env: { ...Bun.env, NO_COLOR: "1" } });
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toContain("[image: woodcut print.png #");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
