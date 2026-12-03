import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { schema, eq } from "@kompast/db";
import { createProject, withAuthorizedTenant } from "@kompast/core";
import { id } from "@kompast/core/ids";
import { getAuth } from "../../../../lib/auth";
import { adminDb as admin } from "@kompast/db";
import { Route as IssuesRoute } from "../issues";
import { Route as IssueItemRoute } from "../issues.$issueKey";
import { Route as TransitionRoute } from "../issues.$issueKey.transition";
import { Route as CommentsRoute } from "../issues.$issueKey.comments";
import { Route as CommentReactionsRoute } from "../issues.$issueKey.comments.$commentId.reactions";
import { Route as CommentItemRoute } from "../issues.$issueKey.comments.$commentId";

// The `handlers` type is a union with a function-factory form TS can't
// rule out statically; the runtime value here is always the plain object
// form (confirmed by inspection), so a direct cast is the correct fix, not
// a workaround.
type Handler = (opts: { request: Request; params: Record<string, string> }) => Promise<Response>;
interface Handlers {
  GET: Handler;
  POST: Handler;
  PATCH: Handler;
}
const issuesHandlers = IssuesRoute.options.server!.handlers as Handlers;
const issueItemHandlers = IssueItemRoute.options.server!.handlers as Handlers;
const transitionHandlers = TransitionRoute.options.server!.handlers as Handlers;
const commentsHandlers = CommentsRoute.options.server!.handlers as Handlers;
const reactionsHandlers = CommentReactionsRoute.options.server!.handlers as Handlers & { DELETE: Handler };
const commentItemHandlers = CommentItemRoute.options.server!.handlers as Handlers;

function req(url: string, options: { method?: string; token?: string; body?: unknown; idempotencyKey?: string } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if (options.idempotencyKey) headers.set("idempotency-key", options.idempotencyKey);
  return new Request(url, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe("/api/v1/issues", () => {
  const orgId = "test-rest-issues-org";
  const userId = "test-rest-issues-user";
  const teamId = "test-rest-issues-team";
  let token: string;
  let projectKey: string;

  async function cleanup() {
    await admin.delete(schema.project).where(eq(schema.project.organizationId, orgId));
    await admin.delete(schema.team).where(eq(schema.team.organizationId, orgId));
    await admin.delete(schema.apikey).where(eq(schema.apikey.referenceId, userId));
    await admin.delete(schema.member).where(eq(schema.member.organizationId, orgId));
    await admin.delete(schema.user).where(eq(schema.user.id, userId));
    await admin.delete(schema.organization).where(eq(schema.organization.id, orgId));
  }

  beforeEach(async () => {
    await cleanup();
    await admin.insert(schema.organization).values({ id: orgId, name: "REST Issues Org", slug: orgId });
    await admin.insert(schema.user).values({ id: userId, name: "User", email: `${userId}@example.com` });
    await admin.insert(schema.member).values({ id: id("mem"), organizationId: orgId, userId, role: "member" });
    await admin.insert(schema.team).values({ id: teamId, organizationId: orgId, name: "Test Team" });
    // The fixture user must belong to the team that owns the project, or
    // team-scoped RLS (packages/db/rls.sql) hides it from them.
    await admin.insert(schema.teamMember).values({ id: `tmem-${teamId}-${userId}`, teamId, userId, membershipKey: `${teamId}:${userId}` });

    const ctx = { userId, organizationId: orgId };
    // Letters only: the issue-key parser (here and in search.ts /
    // docs $pageId.tsx) matches /^([a-zA-Z]+)-(\d+)$/ — an established
    // convention across the codebase, not something to special-case here.
    projectKey = Array.from({ length: 5 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
    await withAuthorizedTenant(ctx, (tx) => createProject(tx, { organizationId: orgId, teamId, key: projectKey, name: "REST Test", actorUserId: userId }));

    const auth = await getAuth();
    const created = await auth.api.createApiKey({
      body: { userId, permissions: { issues: ["read", "write"] }, metadata: { organizationId: orgId } },
    });
    token = created.key;
  });

  afterAll(async () => {
    await cleanup();
  });

  it("hides another team's issues from a same-workspace token: 404 on read and on create, never the data", async () => {
    const createRes = await issuesHandlers.POST({
      request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title: "Team-private issue" } }),
      params: {},
    });
    const created = await createRes.json();

    // A member of the same workspace who isn't in the project's team.
    const outsiderId = `${userId}-outsider`;
    await admin.delete(schema.apikey).where(eq(schema.apikey.referenceId, outsiderId));
    await admin.delete(schema.user).where(eq(schema.user.id, outsiderId));
    await admin.insert(schema.user).values({ id: outsiderId, name: "Outsider", email: `${outsiderId}@example.com` });
    await admin.insert(schema.member).values({ id: id("mem"), organizationId: orgId, userId: outsiderId, role: "member" });
    const auth = await getAuth();
    const outsiderToken = (await auth.api.createApiKey({
      body: { userId: outsiderId, permissions: { issues: ["read", "write"] }, metadata: { organizationId: orgId } },
    })).key;

    try {
      const readRes = await issueItemHandlers.GET({ request: req(`http://x/api/v1/issues/${created.key}`, { token: outsiderToken }), params: { issueKey: created.key } });
      expect(readRes.status).toBe(404);

      const listRes = await issuesHandlers.GET({ request: req(`http://x/api/v1/issues?projectKey=${projectKey}`, { token: outsiderToken }), params: {} });
      expect(listRes.status).toBe(404);

      const writeRes = await issuesHandlers.POST({
        request: req("http://x/api/v1/issues", { method: "POST", token: outsiderToken, body: { projectKey, title: "sneaky" } }),
        params: {},
      });
      expect(writeRes.status).toBe(404);
    } finally {
      await admin.delete(schema.apikey).where(eq(schema.apikey.referenceId, outsiderId));
      await admin.delete(schema.member).where(eq(schema.member.userId, outsiderId));
      await admin.delete(schema.user).where(eq(schema.user.id, outsiderId));
    }
  });

  it("rejects an unauthenticated request", async () => {
    const res = await issuesHandlers.GET({ request: req(`http://x/api/v1/issues?projectKey=${projectKey}`), params: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("creates an issue, defaulting type/status, and lists it back", async () => {
    const createRes = await issuesHandlers.POST({
      request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title: "First issue via REST" } }),
      params: {},
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.key).toBe(`${projectKey.toUpperCase()}-1`);

    const listRes = await issuesHandlers.GET({
      request: req(`http://x/api/v1/issues?projectKey=${projectKey}`, { token }),
      params: {},
    });
    expect(listRes.status).toBe(200);
    const list = await listRes.json();
    expect(list.data).toHaveLength(1);
    expect(list.data[0].title).toBe("First issue via REST");

    const [dbIssue] = await admin.select().from(schema.issue).where(eq(schema.issue.id, created.id));
    expect(dbIssue?.origin).toBe("api");
  });

  it("de-dupes a create with the same Idempotency-Key instead of making two issues", async () => {
    const body = { projectKey, title: "Idempotent issue" };
    const first = await issuesHandlers.POST({
      request: req("http://x/api/v1/issues", { method: "POST", token, body, idempotencyKey: "retry-1" }),
      params: {},
    });
    const second = await issuesHandlers.POST({
      request: req("http://x/api/v1/issues", { method: "POST", token, body, idempotencyKey: "retry-1" }),
      params: {},
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect((await first.json()).key).toBe((await second.json()).key);

    const listRes = await issuesHandlers.GET({
      request: req(`http://x/api/v1/issues?projectKey=${projectKey}`, { token }),
      params: {},
    });
    expect((await listRes.json()).data).toHaveLength(1);
  });

  it("rejects a create from a read-only-scoped token", async () => {
    const auth = await getAuth();
    const readOnly = await auth.api.createApiKey({
      body: { userId, permissions: { issues: ["read"] }, metadata: { organizationId: orgId } },
    });

    const res = await issuesHandlers.POST({
      request: req("http://x/api/v1/issues", { method: "POST", token: readOnly.key, body: { projectKey, title: "nope" } }),
      params: {},
    });
    expect(res.status).toBe(401);
  });

  it("gets, updates, transitions, and comments on an issue by its key", async () => {
    const created = await (
      await issuesHandlers.POST({
        request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title: "Lifecycle issue" } }),
        params: {},
      })
    ).json();
    const issueKey: string = created.key;

    const getRes = await issueItemHandlers.GET({ request: req(`http://x/api/v1/issues/${issueKey}`, { token }), params: { issueKey } });
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).title).toBe("Lifecycle issue");

    const patchRes = await issueItemHandlers.PATCH({
      request: req(`http://x/api/v1/issues/${issueKey}`, { method: "PATCH", token, body: { priority: "highest" } }),
      params: { issueKey },
    });
    expect(patchRes.status).toBe(200);

    const [afterPatch] = await admin.select().from(schema.issue).where(eq(schema.issue.id, created.id));
    expect(afterPatch?.priority).toBe("highest");

    const transitionRes = await transitionHandlers.POST({
      request: req(`http://x/api/v1/issues/${issueKey}/transition`, { method: "POST", token, body: { status: "Done" } }),
      params: { issueKey },
    });
    expect(transitionRes.status).toBe(200);

    const commentRes = await commentsHandlers.POST({
      request: req(`http://x/api/v1/issues/${issueKey}/comments`, { method: "POST", token, body: { text: "via REST" } }),
      params: { issueKey },
    });
    expect(commentRes.status).toBe(201);

    const listCommentsRes = await commentsHandlers.GET({
      request: req(`http://x/api/v1/issues/${issueKey}/comments`, { token }),
      params: { issueKey },
    });
    const comments = await listCommentsRes.json();
    expect(comments.data).toHaveLength(1);
    expect(comments.data[0].text).toBe("via REST");
  });

  it("adds, lists and removes emoji reactions on a comment, and rejects a comment from another issue", async () => {
    const make = async (title: string) =>
      (
        await (
          await issuesHandlers.POST({ request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title } }), params: {} })
        ).json()
      ).key as string;
    const issueKey = await make("Reactions issue");
    const otherKey = await make("Other issue");

    const commentRes = await commentsHandlers.POST({
      request: req(`http://x/api/v1/issues/${issueKey}/comments`, { method: "POST", token, body: { text: "react to me" } }),
      params: { issueKey },
    });
    const commentId = (await (await commentsHandlers.GET({ request: req(`http://x/api/v1/issues/${issueKey}/comments`, { token }), params: { issueKey } })).json()).data[0].id as string;
    expect(commentRes.status).toBe(201);

    const reactUrl = `http://x/api/v1/issues/${issueKey}/comments/${commentId}/reactions`;
    const post = (emoji: string) =>
      reactionsHandlers.POST({ request: req(reactUrl, { method: "POST", token, body: { emoji } }), params: { issueKey, commentId } });

    const first = await post("👍");
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ commentId, emoji: "👍", added: true });
    const again = await post("👍");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ commentId, emoji: "👍", added: false });

    const listed = await (await commentsHandlers.GET({ request: req(`http://x/api/v1/issues/${issueKey}/comments`, { token }), params: { issueKey } })).json();
    expect(listed.data[0].reactions).toEqual([expect.objectContaining({ emoji: "👍", count: 1, reactedByMe: true })]);

    const removed = await reactionsHandlers.DELETE({
      request: req(`${reactUrl}?emoji=${encodeURIComponent("👍")}`, { method: "DELETE", token }),
      params: { issueKey, commentId },
    });
    expect(removed.status).toBe(204);
    const afterRemove = await (await commentsHandlers.GET({ request: req(`http://x/api/v1/issues/${issueKey}/comments`, { token }), params: { issueKey } })).json();
    expect(afterRemove.data[0].reactions).toEqual([]);

    const bad = await post("abc");
    expect(bad.status).toBe(400);
    const noEmoji = await reactionsHandlers.DELETE({ request: req(`${reactUrl}`, { method: "DELETE", token }), params: { issueKey, commentId } });
    expect(noEmoji.status).toBe(400);

    // The comment exists, but it belongs to issueKey, not otherKey.
    const wrongIssue = await reactionsHandlers.POST({
      request: req(`http://x/api/v1/issues/${otherKey}/comments/${commentId}/reactions`, { method: "POST", token, body: { emoji: "👍" } }),
      params: { issueKey: otherKey, commentId },
    });
    expect(wrongIssue.status).toBe(404);
  });

  it("accepts an arbitrary priority string beyond the old fixed enum, on create and patch", async () => {
    const created = await (
      await issuesHandlers.POST({
        request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title: "Custom priority issue", priority: "blocker" } }),
        params: {},
      })
    ).json();

    const [dbIssue] = await admin.select().from(schema.issue).where(eq(schema.issue.id, created.id));
    expect(dbIssue?.priority).toBe("blocker");

    const patchRes = await issueItemHandlers.PATCH({
      request: req(`http://x/api/v1/issues/${created.key}`, { method: "PATCH", token, body: { priority: "urgent-custom" } }),
      params: { issueKey: created.key },
    });
    expect(patchRes.status).toBe(200);

    const [afterPatch] = await admin.select().from(schema.issue).where(eq(schema.issue.id, created.id));
    expect(afterPatch?.priority).toBe("urgent-custom");
  });

  it("creates a threaded reply comment via parentCommentId", async () => {
    const created = await (
      await issuesHandlers.POST({
        request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title: "Threaded comments issue" } }),
        params: {},
      })
    ).json();
    const issueKey: string = created.key;

    const parentRes = await commentsHandlers.POST({
      request: req(`http://x/api/v1/issues/${issueKey}/comments`, { method: "POST", token, body: { text: "parent comment" } }),
      params: { issueKey },
    });
    const parent = await parentRes.json();

    const replyRes = await commentsHandlers.POST({
      request: req(`http://x/api/v1/issues/${issueKey}/comments`, { method: "POST", token, body: { text: "a reply", parentCommentId: parent.id } }),
      params: { issueKey },
    });
    expect(replyRes.status).toBe(201);
    const reply = await replyRes.json();

    const [dbReply] = await admin.select().from(schema.issueComment).where(eq(schema.issueComment.id, reply.id));
    expect(dbReply?.parentCommentId).toBe(parent.id);
    expect(dbReply?.depth).toBe(1);
  });

  it("returns a 404 problem+json for an issue key that doesn't exist", async () => {
    const res = await issueItemHandlers.GET({
      request: req(`http://x/api/v1/issues/${projectKey.toUpperCase()}-999`, { token }),
      params: { issueKey: `${projectKey}-999` },
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.title).toBe("Not Found");
  });

  it("PATCH edits the author's own comment and keeps the old text as a revision; another member gets 403, a comment from another issue 404", async () => {
    const make = async (title: string) =>
      (
        await (
          await issuesHandlers.POST({ request: req("http://x/api/v1/issues", { method: "POST", token, body: { projectKey, title } }), params: {} })
        ).json()
      ).key as string;
    const issueKey = await make("Editable issue");
    const otherKey = await make("Other issue");

    await commentsHandlers.POST({
      request: req(`http://x/api/v1/issues/${issueKey}/comments`, { method: "POST", token, body: { text: "first draft" } }),
      params: { issueKey },
    });
    const listUrl = `http://x/api/v1/issues/${issueKey}/comments`;
    const commentId = (await (await commentsHandlers.GET({ request: req(listUrl, { token }), params: { issueKey } })).json()).data[0].id as string;
    const editUrl = `http://x/api/v1/issues/${issueKey}/comments/${commentId}`;

    const patched = await commentItemHandlers.PATCH({
      request: req(editUrl, { method: "PATCH", token, body: { text: "final text" } }),
      params: { issueKey, commentId },
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toEqual({ id: commentId, edited: true });

    const listed = await (await commentsHandlers.GET({ request: req(listUrl, { token }), params: { issueKey } })).json();
    expect(listed.data[0].text).toBe("final text");
    expect(listed.data[0].editedAt).toEqual(expect.any(String));
    const revisions = await admin.select().from(schema.issueCommentRevision).where(eq(schema.issueCommentRevision.commentId, commentId));
    expect(revisions).toHaveLength(1);

    const wrongIssue = await commentItemHandlers.PATCH({
      request: req(`http://x/api/v1/issues/${otherKey}/comments/${commentId}`, { method: "PATCH", token, body: { text: "nope" } }),
      params: { issueKey: otherKey, commentId },
    });
    expect(wrongIssue.status).toBe(404);

    // A second org member on the same team is not the author, so they are refused.
    const otherId = "test-rest-issues-other";
    try {
      await admin.insert(schema.user).values({ id: otherId, name: "Other", email: `${otherId}@example.com` });
      await admin.insert(schema.member).values({ id: id("mem"), organizationId: orgId, userId: otherId, role: "member" });
      await admin.insert(schema.teamMember).values({ id: `tmem-${teamId}-${otherId}`, teamId, userId: otherId, membershipKey: `${teamId}:${otherId}` });
      const auth = await getAuth();
      const otherToken = (await auth.api.createApiKey({ body: { userId: otherId, permissions: { issues: ["read", "write"] }, metadata: { organizationId: orgId } } })).key;

      const forbidden = await commentItemHandlers.PATCH({
        request: req(editUrl, { method: "PATCH", token: otherToken, body: { text: "hijacked" } }),
        params: { issueKey, commentId },
      });
      expect(forbidden.status).toBe(403);
      const stillFinal = await (await commentsHandlers.GET({ request: req(listUrl, { token }), params: { issueKey } })).json();
      expect(stillFinal.data[0].text).toBe("final text");
    } finally {
      await admin.delete(schema.teamMember).where(eq(schema.teamMember.userId, otherId));
      await admin.delete(schema.apikey).where(eq(schema.apikey.referenceId, otherId));
      await admin.delete(schema.member).where(eq(schema.member.userId, otherId));
      await admin.delete(schema.user).where(eq(schema.user.id, otherId));
    }
  });
});
