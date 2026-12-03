import type { ApprovalService } from "../../approval/service.js";
import type { WorkspaceManager } from "../../core/workspace/index.js";
import { permissionFor } from "../../core/workspace/permissions.js";
import { BridgeError } from "../../shared/errors.js";
import type {
  ChangeSetApprovalDecision,
  ChangeSetPolicy,
  ChangeSetPolicyOperation,
} from "./change-set-types.js";

export interface FileChangeSetPolicyOptions {
  readonly workspaceManager: WorkspaceManager;
  readonly approvals: ApprovalService;
  readonly approvalsEnabled: boolean;
}

/**
 * Connects ChangeSet's injected policy contract to the v5 workspace
 * permissions and the local file-backed approval service. The service never
 * sees absolute paths or approval storage details.
 */
export class FileChangeSetPolicy implements ChangeSetPolicy {
  private readonly workspaceManager: WorkspaceManager;
  private readonly approvals: ApprovalService;
  private readonly approvalsEnabled: boolean;

  constructor(options: FileChangeSetPolicyOptions) {
    this.workspaceManager = options.workspaceManager;
    this.approvals = options.approvals;
    this.approvalsEnabled = options.approvalsEnabled;
  }

  async decide(
    workspaceId: string,
    operation: ChangeSetPolicyOperation,
    _relativePath: string,
  ): Promise<ChangeSetApprovalDecision> {
    const workspace = await this.workspaceManager.require(workspaceId);
    return permissionFor(workspace, "filesystem", operation);
  }

  async createApproval(input: {
    workspaceId: string;
    operation: string;
    target: string;
    paramsHash: string;
    riskSummary: string;
  }): Promise<string> {
    if (!this.approvalsEnabled) {
      throw new BridgeError("Local approvals are disabled in the configuration.", {
        code: "APPROVAL_DISABLED",
      });
    }

    const request = await this.approvals.createRequest({
      workspaceId: input.workspaceId,
      operation: input.operation,
      target: input.target,
      paramsHash: input.paramsHash,
      riskSummary: input.riskSummary,
    });
    return request.approvalId;
  }

  async consumeApproval(approvalId: string, paramsHash: string): Promise<void> {
    if (!this.approvalsEnabled) {
      throw new BridgeError("Local approvals are disabled in the configuration.", {
        code: "APPROVAL_DISABLED",
      });
    }
    await this.approvals.consume(approvalId, paramsHash);
  }
}
