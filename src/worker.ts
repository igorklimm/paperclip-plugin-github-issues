import {
  definePlugin,
  runWorker,
  type PluginContext,
  type PluginWebhookInput,
} from "@paperclipai/plugin-sdk";
import { TOOL_NAMES, WEBHOOK_KEYS, JOB_KEYS } from "./constants.js";
import { TOOL_DECLARATIONS } from "./tool-declarations.js";
import * as github from "./github.js";
import * as sync from "./sync.js";

/**
 * Shared context reference so `onWebhook` (top-level handler in SDK 2026.517+)
 * can call back into the same `ctx` that `setup` received.
 *
 * The SDK no longer exposes `ctx.webhooks.register` — webhook payloads arrive
 * at the plugin definition's `onWebhook` handler instead.
 */
let sharedCtx: PluginContext | null = null;
let setupComplete = false;

async function resolveToken(ctx: PluginContext): Promise<string> {
  const config = await ctx.config.get();
  const ref = config.githubTokenRef as string | undefined;
  if (!ref) throw new Error("githubTokenRef not configured");
  return ctx.secrets.resolve(ref);
}

/**
 * Type-narrowed accessor for the new `event.payload` shape (now `unknown`).
 * Wrap field reads through here to keep call sites readable.
 */
function readPayload<T>(payload: unknown): Partial<T> {
  return (payload ?? {}) as Partial<T>;
}

const plugin = definePlugin({
  async setup(ctx) {
    sharedCtx = ctx;
    ctx.logger.info("GitHub Issues Sync plugin starting");

    // ---------------------------------------------------------------
    // Agent tool: search GitHub issues
    // ---------------------------------------------------------------
    ctx.tools.register(
      TOOL_NAMES.search,
      TOOL_DECLARATIONS.search,
      async (params, _runCtx) => {
        const input = params as {
          query: string;
          repo?: string;
        };
        const token = await resolveToken(ctx);
        const config = await ctx.config.get();
        const repo =
          input.repo || (config.defaultRepo as string) || "";
        if (!repo) {
          return {
            error:
              "No repository specified. Pass repo parameter or configure a default repository.",
          };
        }
        const results = await github.searchIssues(
          ctx.http.fetch.bind(ctx.http),
          token,
          repo,
          input.query,
        );
        return {
          total_count: results.total_count,
          issues: results.items.map((issue) => ({
            number: issue.number,
            title: issue.title,
            state: issue.state,
            url: issue.html_url,
            labels: issue.labels.map((l) => l.name),
            assignees: issue.assignees.map((a) => a.login),
            updated_at: issue.updated_at,
          })),
        };
      },
    );

    // ---------------------------------------------------------------
    // Agent tool: link a GitHub issue to the current Paperclip issue
    // ---------------------------------------------------------------
    ctx.tools.register(
      TOOL_NAMES.link,
      TOOL_DECLARATIONS.link,
      async (params, runCtx) => {
        const input = params as { ghIssueUrl: string; paperclipIssueId: string };
        const token = await resolveToken(ctx);
        const config = await ctx.config.get();
        const defaultRepo = config.defaultRepo as string | undefined;
        const ref = github.parseGitHubIssueRef(input.ghIssueUrl, defaultRepo);
        if (!ref) {
          return { error: "Could not parse GitHub issue reference." };
        }

        const issueId = input.paperclipIssueId;
        const companyId = runCtx.companyId;
        if (!issueId || !companyId) {
          return {
            error:
              "Missing paperclipIssueId parameter or company context.",
          };
        }

        const existing = await sync.getLink(ctx, issueId);
        if (existing) {
          return {
            error: `This issue is already linked to ${existing.ghOwner}/${existing.ghRepo}#${existing.ghNumber}. Unlink first.`,
          };
        }

        const ghIssue = await github.getIssue(
          ctx.http.fetch.bind(ctx.http),
          token,
          ref.owner,
          ref.repo,
          ref.number,
        );

        const syncDirection =
          (config.syncDirection as sync.IssueLink["syncDirection"]) ||
          "bidirectional";

        const link = await sync.createLink(ctx, {
          paperclipIssueId: issueId,
          paperclipCompanyId: companyId,
          ghOwner: ref.owner,
          ghRepo: ref.repo,
          ghNumber: ref.number,
          ghHtmlUrl: ghIssue.html_url,
          ghState: ghIssue.state,
          syncDirection,
        });

        return {
          linked: true,
          github_issue: {
            number: ghIssue.number,
            title: ghIssue.title,
            state: ghIssue.state,
            url: ghIssue.html_url,
          },
          sync_direction: link.syncDirection,
        };
      },
    );

    // ---------------------------------------------------------------
    // Agent tool: unlink
    // ---------------------------------------------------------------
    ctx.tools.register(
      TOOL_NAMES.unlink,
      TOOL_DECLARATIONS.unlink,
      async (params, _runCtx) => {
        const input = params as { paperclipIssueId: string };
        if (!input.paperclipIssueId) {
          return { error: "Missing paperclipIssueId parameter." };
        }
        const removed = await sync.removeLink(ctx, input.paperclipIssueId);
        return { unlinked: removed };
      },
    );

    // ---------------------------------------------------------------
    // Paperclip event: issue status changed -> sync to GitHub
    // ---------------------------------------------------------------
    ctx.events.on("issue.updated", async (event) => {
      // SDK 2026.517+ promoted `event.entityId` to the canonical issue UUID
      // for issue.* events; payload is now `unknown` and carries the
      // changed fields. Fall back to a payload-side `id` for older hosts.
      const issueId =
        event.entityId ??
        readPayload<{ id?: string }>(event.payload).id;
      if (!issueId) return;

      const status =
        readPayload<{ status?: string }>(event.payload).status;
      if (!status) return;

      // Note: `status` is narrowed downstream — `syncToGitHub` only acts on
      // open/closed mapping (sync.ts:`paperclipStatusToGhState`).

      const link = await sync.getLink(ctx, issueId);
      if (!link) return;

      try {
        const token = await resolveToken(ctx);
        await sync.syncToGitHub(ctx, link, status, token);
      } catch (err) {
        ctx.logger.error("Failed to sync status to GitHub", { error: err });
      }
    });

    // ---------------------------------------------------------------
    // Paperclip event: comment created -> bridge to GitHub
    //
    // Event was renamed from `issue.comment_added` (SDK ≤2026.516) to
    // `issue.comment.created` (SDK 2026.517+). Payload now carries
    // `commentId` and a truncated `bodySnippet`, not the full body —
    // fetch the full comment via listComments + filter by commentId.
    // ---------------------------------------------------------------
    ctx.events.on("issue.comment.created", async (event) => {
      const config = await ctx.config.get();
      if (!config.syncComments) return;

      const issueId = event.entityId;
      const payload = readPayload<{
        commentId?: string;
        bodySnippet?: string;
        identifier?: string;
      }>(event.payload);
      const commentId = payload.commentId;
      const companyId = event.companyId;
      if (!issueId || !commentId || !companyId) return;

      const link = await sync.getLink(ctx, issueId);
      if (!link) return;

      // Fetch full comment body (event payload only carries 120-char snippet).
      let fullBody = "";
      let authorName = "Paperclip user";
      try {
        const comments = await ctx.issues.listComments(issueId, companyId);
        const comment = comments.find((c) => c.id === commentId);
        if (!comment) {
          ctx.logger.warn("Comment not found in listComments", {
            issueId,
            commentId,
          });
          return;
        }
        fullBody = comment.body;
        // Best-effort: resolve actorId → agent.name for a readable GitHub
        // display name. Falls back to actorId UUID, then to the literal
        // "Paperclip user" if the lookup throws.
        if (event.actorId) {
          try {
            const agent = await ctx.agents.get(event.actorId, companyId);
            authorName = agent?.name ?? event.actorId;
          } catch {
            authorName = event.actorId;
          }
        }
      } catch (err) {
        ctx.logger.error("Failed to fetch full comment body for bridge", {
          error: err,
          issueId,
          commentId,
        });
        return;
      }

      if (!fullBody) return;

      try {
        const token = await resolveToken(ctx);
        await sync.bridgeCommentToGitHub(ctx, link, token, fullBody, authorName);
      } catch (err) {
        ctx.logger.error("Failed to bridge comment to GitHub", { error: err });
      }
    });

    // ---------------------------------------------------------------
    // Periodic sync job: catch missed webhooks
    // ---------------------------------------------------------------
    ctx.jobs.register(JOB_KEYS.periodicSync, async () => {
      ctx.logger.info("Running periodic GitHub sync");
      // Index-based iteration pending plugin state list/scan API.
      ctx.logger.info("Periodic sync complete (index-based iteration pending)");
    });

    // ---------------------------------------------------------------
    // UI data: provide link info for the issue detail tab
    // ---------------------------------------------------------------
    ctx.data.register("issue-link", async ({ issueId }) => {
      if (!issueId) return { linked: false };
      const link = await sync.getLink(ctx, String(issueId));
      if (!link) return { linked: false };

      try {
        const token = await resolveToken(ctx);
        const ghIssue = await github.getIssue(
          ctx.http.fetch.bind(ctx.http),
          token,
          link.ghOwner,
          link.ghRepo,
          link.ghNumber,
        );
        return {
          linked: true,
          github: {
            number: ghIssue.number,
            title: ghIssue.title,
            state: ghIssue.state,
            url: ghIssue.html_url,
            labels: ghIssue.labels.map((l) => l.name),
            assignees: ghIssue.assignees.map((a) => a.login),
            updated_at: ghIssue.updated_at,
          },
          syncDirection: link.syncDirection,
          lastSyncAt: link.lastSyncAt,
        };
      } catch {
        return {
          linked: true,
          github: {
            number: link.ghNumber,
            url: link.ghHtmlUrl,
            state: link.lastGhState,
          },
          syncDirection: link.syncDirection,
          lastSyncAt: link.lastSyncAt,
          fetchError: true,
        };
      }
    });

    ctx.logger.info("GitHub Issues Sync plugin ready");
    setupComplete = true;
  },

  // ---------------------------------------------------------------
  // Webhook handler — SDK 2026.517+ moves webhook delivery from
  // `ctx.webhooks.register(key, fn)` to a top-level `onWebhook` field
  // on the plugin definition. Endpoint key matches the manifest
  // declaration; we route on `input.endpointKey`.
  // ---------------------------------------------------------------
  async onWebhook(input: PluginWebhookInput) {
    const ctx = sharedCtx;
    if (!ctx || !setupComplete) {
      // Webhook fired before setup() completed (or during reload). Host does
      // not retry deliveries — drop with a console.warn so the failure is at
      // least visible in worker stderr.
      // eslint-disable-next-line no-console
      console.warn(
        "[github-issues-plugin] dropping webhook delivery — plugin setup not complete",
        { endpointKey: input.endpointKey, requestId: input.requestId },
      );
      return;
    }
    if (input.endpointKey !== WEBHOOK_KEYS.github) return;

    const event = input.headers["x-github-event"] as string | undefined;
    const payload = (input.parsedBody ?? {}) as Record<string, unknown>;
    if (!event) return;

    const action = payload.action as string | undefined;
    const issue = payload.issue as Record<string, unknown> | undefined;
    if (!issue) return;

    const number = issue.number as number;
    const repoObj = payload.repository as Record<string, unknown> | undefined;
    const fullName = repoObj?.full_name as string | undefined;
    if (!fullName) return;

    const [owner, repo] = fullName.split("/");
    if (!owner || !repo) return;

    const link = await sync.getLinkByGitHub(ctx, owner, repo, number);
    if (!link) return;

    // Issue state change
    if (event === "issues" && (action === "closed" || action === "reopened")) {
      const ghState = (action === "closed" ? "closed" : "open") as
        | "open"
        | "closed";
      const ghIssue = { state: ghState } as github.GitHubIssue;
      await sync.syncFromGitHub(ctx, link, ghIssue);
    }

    // Comment created
    if (event === "issue_comment" && action === "created") {
      const config = await ctx.config.get();
      if (!config.syncComments) return;

      const comment = payload.comment as Record<string, unknown> | undefined;
      const commentBody = comment?.body as string | undefined;
      const commentUser = (comment?.user as Record<string, unknown> | undefined)
        ?.login as string | undefined;
      if (!commentBody) return;

      // Skip comments bridged from Paperclip (prevent echo loop)
      if (commentBody.includes("[synced from Paperclip]")) return;

      const commentUrl = comment?.html_url as string | undefined;
      await ctx.issues.createComment(
        link.paperclipIssueId,
        `**@${commentUser ?? "github-user"}** ([GitHub](${commentUrl ?? "unknown"})):\n\n${commentBody}`,
        link.paperclipCompanyId,
      );
    }
  },

  async onHealth() {
    return { status: "ok", message: "GitHub Issues Sync operational" };
  },

  async onValidateConfig(config) {
    const errors: string[] = [];
    if (!config.githubTokenRef) {
      errors.push("githubTokenRef is required");
    }
    if (
      config.defaultRepo &&
      typeof config.defaultRepo === "string" &&
      !config.defaultRepo.includes("/")
    ) {
      errors.push("defaultRepo must be in owner/repo format");
    }
    return { ok: errors.length === 0, errors };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
