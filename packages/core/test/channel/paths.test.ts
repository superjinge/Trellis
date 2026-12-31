import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_PROJECT_KEY, createChannel } from "../../src/channel/index.js";
import {
  projectKey,
  resolveExistingChannelRef,
} from "../../src/channel/internal/store/paths.js";
import { setupChannelTmp, type TmpEnv } from "./setup.js";

describe("resolveExistingChannelRef purity", () => {
  let env: TmpEnv;
  let otherProjectDir: string;

  beforeEach(() => {
    env = setupChannelTmp();
    otherProjectDir = path.join(env.tmpDir, "other-project");
    fs.mkdirSync(otherProjectDir);
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("never mutates TRELLIS_CHANNEL_PROJECT across project, global, explicit scope, and cross-bucket fallback", async () => {
    await createChannel({ channel: "proj-ch", by: "main", scope: "project" });
    await createChannel({ channel: "glob-ch", by: "main", scope: "global" });
    await createChannel({
      channel: "other-ch",
      by: "main",
      scope: "project",
      cwd: otherProjectDir,
    });

    delete process.env.TRELLIS_CHANNEL_PROJECT;

    expect(resolveExistingChannelRef("proj-ch").project).toBe(
      projectKey(env.projectDir),
    );
    expect(process.env.TRELLIS_CHANNEL_PROJECT).toBeUndefined();

    expect(resolveExistingChannelRef("glob-ch").project).toBe(
      GLOBAL_PROJECT_KEY,
    );
    expect(process.env.TRELLIS_CHANNEL_PROJECT).toBeUndefined();

    expect(
      resolveExistingChannelRef("proj-ch", { scope: "project" }).project,
    ).toBe(projectKey(env.projectDir));
    expect(process.env.TRELLIS_CHANNEL_PROJECT).toBeUndefined();

    expect(
      resolveExistingChannelRef("glob-ch", { scope: "global" }).project,
    ).toBe(GLOBAL_PROJECT_KEY);
    expect(process.env.TRELLIS_CHANNEL_PROJECT).toBeUndefined();

    expect(resolveExistingChannelRef("other-ch").project).toBe(
      projectKey(otherProjectDir),
    );
    expect(process.env.TRELLIS_CHANNEL_PROJECT).toBeUndefined();

    // Preserves a pre-existing env value without overwriting it.
    process.env.TRELLIS_CHANNEL_PROJECT = projectKey(env.projectDir);
    expect(resolveExistingChannelRef("glob-ch").project).toBe(
      GLOBAL_PROJECT_KEY,
    );
    expect(process.env.TRELLIS_CHANNEL_PROJECT).toBe(
      projectKey(env.projectDir),
    );
  });
});
