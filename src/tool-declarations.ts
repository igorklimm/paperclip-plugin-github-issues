/**
 * Tool declarations — `displayName`, `description`, `parametersSchema`.
 *
 * Re-exported here so the manifest AND the worker's `ctx.tools.register(name,
 * declaration, fn)` calls share a single source of truth. SDK 2026.517+ requires
 * the declaration to be passed at registration time (previously only the
 * manifest carried it).
 */

import { TOOL_NAMES } from "./constants.js";

interface ToolDecl {
  displayName: string;
  description: string;
  parametersSchema: Record<string, unknown>;
}

export const TOOL_DECLARATIONS: Record<keyof typeof TOOL_NAMES, ToolDecl> = {
  search: {
    displayName: "Search GitHub Issues",
    description:
      "Search GitHub issues in a configured repository. Returns matching issues with status, labels, and assignees.",
    parametersSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query (GitHub issue search syntax)",
        },
        repo: {
          type: "string",
          description:
            "Repository in owner/repo format. Omit to use the configured default.",
        },
      },
      required: ["query"],
    },
  },
  link: {
    displayName: "Link GitHub Issue",
    description:
      "Link a GitHub issue to a Paperclip issue for bidirectional sync. Pass the Paperclip issue ID explicitly — SDK 2026.517+ no longer auto-injects the current issue context into tool runs.",
    parametersSchema: {
      type: "object",
      properties: {
        ghIssueUrl: {
          type: "string",
          description: "GitHub issue URL or owner/repo#number",
        },
        paperclipIssueId: {
          type: "string",
          description:
            "UUID of the Paperclip issue to link. Agent should pass the issue UUID from its current run context.",
        },
      },
      required: ["ghIssueUrl", "paperclipIssueId"],
    },
  },
  unlink: {
    displayName: "Unlink GitHub Issue",
    description:
      "Remove the sync link from a Paperclip issue. Pass the Paperclip issue ID explicitly.",
    parametersSchema: {
      type: "object",
      properties: {
        paperclipIssueId: {
          type: "string",
          description: "UUID of the Paperclip issue to unlink.",
        },
      },
      required: ["paperclipIssueId"],
    },
  },
};
