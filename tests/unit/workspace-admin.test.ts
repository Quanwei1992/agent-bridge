import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TaskManager } from "../../src/agents/task-manager.js";
import { saveConfig } from "../../src/config/index.js";
import { parseConfig } from "../../src/config/schema.js";
import { WorkspaceManager } from "../../src/core/workspace/workspace-manager.js";
import { WorkspaceAdminService } from "../../src/services/workspace/workspace-admin.js";
import { workspacePermissions } from "../helpers/permissions.js";
import { cleanupTempDirectories, makeTempDirectory } from "../helpers/temp.js";

describe("WorkspaceAdminService", () => {
  it("blocks delete and path changes while active work exists", async () => {
    const parent = await makeTempDirectory("agent-bridge-phase1-workspace-admin-");
    try {
      const dataDir = join(parent, "data");
      const root = join(parent, "one");
      const other = join(parent, "two");
      await mkdir(root, { recursive: true });
      await mkdir(other, { recursive: true });

      const config = parseConfig({
        version: 6,
        workspaces: [
          {
            id: "demo",
            name: "Demo",
            path: root,
            permissions: workspacePermissions(),
          },
        ],
      });
      saveConfig(config, { env: { AGENT_BRIDGE_HOME: dataDir } });

      const workspaceManager = new WorkspaceManager(config);
      const taskManager = {
        list: () => [{ workspaceId: "demo", status: "running" }],
      } as unknown as TaskManager;
      const admin = new WorkspaceAdminService({
        dataDir,
        workspaceManager,
        taskManager,
      });

      await expect(admin.delete("demo")).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
      await expect(admin.update({ workspaceId: "demo", path: other })).rejects.toMatchObject({
        code: "WORKSPACE_BUSY",
      });

      const updated = await admin.update({
        workspaceId: "demo",
        permissions: workspacePermissions({ filesystem: { write: "allow" } }),
      });
      expect(updated.workspace?.permissions.filesystem.write).toBe("allow");
      const live = await workspaceManager.require("demo");
      expect(live.permissions.filesystem.write).toBe("allow");
    } finally {
      await cleanupTempDirectories([parent]);
    }
  });
});
