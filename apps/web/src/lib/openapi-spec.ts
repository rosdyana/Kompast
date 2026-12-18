const problemJson = {
  description: "RFC 9457 problem+json error",
  content: {
    "application/problem+json": {
      schema: {
        type: "object",
        properties: {
          type: { type: "string" },
          title: { type: "string" },
          status: { type: "integer" },
          detail: { type: "string" },
        },
        required: ["title", "status"],
      },
    },
  },
};

const issue = {
  type: "object",
  properties: {
    key: { type: "string", example: "KPT-42" },
    id: { type: "string" },
    title: { type: "string" },
    typeId: { type: "string" },
    statusId: { type: "string" },
    priority: { type: "string", nullable: true },
    assigneeId: { type: "string", nullable: true },
    reporterId: { type: "string" },
    storyPoints: { type: "number", nullable: true },
    dueDate: { type: "string", format: "date-time", nullable: true },
    labels: { type: "array", items: { type: "string" } },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
};

const page = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    icon: { type: "string", nullable: true },
    parentPageId: { type: "string", nullable: true },
    projectId: { type: "string", nullable: true },
    teamId: { type: "string", nullable: true },
    private: { type: "boolean", description: "A personal page: in its owner's Private space, or Shared with specific people" },
    shared: { type: "boolean", description: "A personal page its owner has shared with specific people (PUT /pages/{pageId}/permissions with a user subject)" },
    type: { type: "string", enum: ["doc", "template"] },
    content: { type: "string", description: "Markdown, present only on GET /pages/{pageId}" },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
};

const commentReaction = {
  type: "object",
  properties: {
    emoji: { type: "string", example: "👍" },
    count: { type: "integer" },
    userIds: { type: "array", items: { type: "string" } },
    reactedByMe: { type: "boolean" },
  },
};

const comment = {
  type: "object",
  properties: {
    id: { type: "string" },
    authorId: { type: "string" },
    text: { type: "string" },
    createdAt: { type: "string", format: "date-time" },
    editedAt: { type: "string", format: "date-time", nullable: true, description: "Set when the author last edited the comment; null if never edited." },
    reactions: { type: "array", items: commentReaction },
  },
};

const idempotencyKeyParam = {
  name: "Idempotency-Key",
  in: "header",
  required: false,
  description: "Dedupes retried creates. Same key + same endpoint replays the original response instead of creating a duplicate.",
  schema: { type: "string" },
};

export function buildOpenApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Kompast API",
      version: "1",
      description:
        "REST API v1 for Kompast — issues, pages, and search. Every write is attributed (origin: \"api\") " +
        "and enforces the same permissions as the UI. Personal access tokens are managed at /tokens.",
    },
    servers: [{ url: serverUrl }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "kmp_… personal access token",
          description:
            "Generate a token at /tokens. Scopes: issues:read, issues:write, pages:read, pages:write, sprints:write, admin. " +
            "A token can never exceed the granting user's own workspace permissions.",
        },
      },
      schemas: { issue, page, comment },
    },
    paths: {
      "/api/v1/issues": {
        get: {
          summary: "List issues in a project",
          parameters: [
            { name: "projectKey", in: "query", required: true, schema: { type: "string" } },
            { name: "cursor", in: "query", schema: { type: "integer" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 25, maximum: 100 } },
          ],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { data: { type: "array", items: issue }, nextCursor: { type: "integer", nullable: true } } },
                },
              },
            },
            "401": problemJson,
          },
        },
        post: {
          summary: "Create an issue",
          parameters: [idempotencyKeyParam],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["projectKey", "title"],
                  properties: {
                    projectKey: { type: "string" },
                    title: { type: "string" },
                    type: { type: "string", description: "Issue type name, e.g. \"Task\". Defaults to the project's default type." },
                    status: { type: "string", description: "Status name. Defaults to the project's initial status." },
                    priority: { type: "string" },
                    assigneeEmail: { type: "string", format: "email" },
                    description: { type: "string" },
                    labels: { type: "array", items: { type: "string" } },
                    storyPoints: { type: "number" },
                    dueDate: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Created", content: { "application/json": { schema: { type: "object", properties: { key: { type: "string" }, id: { type: "string" } } } } } },
            "400": problemJson,
            "401": problemJson,
            "403": problemJson,
          },
        },
      },
      "/api/v1/issues/{issueKey}": {
        parameters: [{ name: "issueKey", in: "path", required: true, schema: { type: "string" }, example: "KPT-42" }],
        get: {
          summary: "Get an issue",
          responses: { "200": { description: "OK", content: { "application/json": { schema: issue } } }, "401": problemJson, "404": problemJson },
        },
        patch: {
          summary: "Update an issue (partial)",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    priority: { type: "string" },
                    assigneeEmail: { type: "string", format: "email", nullable: true },
                    storyPoints: { type: "number", nullable: true },
                    dueDate: { type: "string", format: "date-time", nullable: true },
                    startDate: { type: "string", format: "date-time", nullable: true },
                    epicKey: { type: "string", nullable: true, description: "Key of an Epic-type issue in the same project, or null to unlink." },
                    labels: { type: "array", items: { type: "string" } },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/issues/{issueKey}/transition": {
        parameters: [{ name: "issueKey", in: "path", required: true, schema: { type: "string" } }],
        post: {
          summary: "Move an issue to a different status",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["status"], properties: { status: { type: "string", example: "In Progress" } } } } } },
          responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/issues/{issueKey}/comments": {
        parameters: [{ name: "issueKey", in: "path", required: true, schema: { type: "string" } }],
        get: {
          summary: "List comments on an issue",
          responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object", properties: { data: { type: "array", items: comment } } } } } } },
        },
        post: {
          summary: "Add a comment to an issue",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } } } } },
          responses: { "201": { description: "Created" }, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/issues/{issueKey}/comments/{commentId}": {
        parameters: [
          { name: "issueKey", in: "path", required: true, schema: { type: "string" } },
          { name: "commentId", in: "path", required: true, schema: { type: "string" } },
        ],
        patch: {
          summary: "Edit your own comment",
          description: "Replaces the comment text. Only the author can edit; the previous version is kept in the comment's edit history. Editing to the same text is a no-op.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } } } } },
          responses: { "200": { description: "OK. edited is false when the text was unchanged." }, "400": problemJson, "401": problemJson, "403": problemJson, "404": problemJson },
        },
      },
      "/api/v1/issues/{issueKey}/comments/{commentId}/reactions": {
        parameters: [
          { name: "issueKey", in: "path", required: true, schema: { type: "string" } },
          { name: "commentId", in: "path", required: true, schema: { type: "string" } },
        ],
        post: {
          summary: "Add your emoji reaction to a comment",
          description: "Idempotent. Returns 201 when the reaction is new, 200 when you already had it. The author is notified in-app (not by email) when someone else reacts.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["emoji"], properties: { emoji: { type: "string", example: "🚀", description: "A single emoji." } } } } } },
          responses: { "200": { description: "Already reacted" }, "201": { description: "Created" }, "400": problemJson, "401": problemJson, "404": problemJson },
        },
        delete: {
          summary: "Remove your emoji reaction from a comment",
          description: "Removes only your own reaction. Returns 204 whether or not it was there.",
          parameters: [{ name: "emoji", in: "query", required: true, schema: { type: "string" } }],
          responses: { "204": { description: "Removed" }, "400": problemJson, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/pages": {
        get: {
          summary: "List pages",
          parameters: [{ name: "projectKey", in: "query", schema: { type: "string" }, description: "Omit to list workspace-level pages" }],
          responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object", properties: { data: { type: "array", items: page } } } } } } },
        },
        post: {
          summary: "Create a page",
          parameters: [idempotencyKeyParam],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["title"],
                  properties: {
                    title: { type: "string" },
                    parentPageId: { type: "string", nullable: true },
                    projectKey: { type: "string" },
                    teamId: { type: "string", description: "Team space; omit this and projectKey for the shared Workspace space" },
                    private: { type: "boolean", description: "Create in the caller's own Private space (visible to them alone). Mutually exclusive with projectKey/teamId." },
                    content: { type: "string", description: "Initial body as Markdown. Only honored on create — see PATCH." },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Created", content: { "application/json": { schema: page } } }, "401": problemJson },
        },
      },
      "/api/v1/pages/{pageId}": {
        parameters: [{ name: "pageId", in: "path", required: true, schema: { type: "string" } }],
        get: {
          summary: "Get a page, rendered as Markdown",
          responses: { "200": { description: "OK", content: { "application/json": { schema: page } } }, "401": problemJson, "404": problemJson },
        },
        patch: {
          summary: "Update a page's title/icon (content is not replaceable via REST — see docs)",
          description:
            "Deliberately metadata-only. Overwriting a page's Yjs document from outside the collab session would " +
            "race with any live editor connected to it, so full content replacement isn't offered here.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { title: { type: "string" }, icon: { type: "string", nullable: true } } } } } },
          responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/databases/{databaseId}": {
        parameters: [{ name: "databaseId", in: "path", required: true, schema: { type: "string" }, description: "The database's page id" }],
        get: {
          summary: "Get a database's schema and views",
          description:
            "Properties with type, option names and valid filter operators, and every view (id, name, layout) with its filter, sorts and visible properties written by property name. Needs pages:read. 404 when the database doesn't exist or the caller can't open it.",
          responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/databases/{databaseId}/query": {
        parameters: [{ name: "databaseId", in: "path", required: true, schema: { type: "string" } }],
        post: {
          summary: "Query a database's rows",
          description:
            "Property names (case-insensitive) or ids are accepted everywhere, as are option names, user names/emails and \"me\". The filter is a group {op: and|or, children: [...]} of conditions {property, operator, value} and one level of nested groups; " +
            "a single condition or a list (AND) also works. Example: {\"op\":\"and\",\"children\":[{\"property\":\"Status\",\"operator\":\"is\",\"value\":\"Done\"},{\"op\":\"or\",\"children\":[{\"property\":\"Owner\",\"operator\":\"has_any\",\"value\":[\"me\"]},{\"property\":\"Priority\",\"operator\":\"is\",\"value\":\"High\"}]}]}. " +
            "Operators per type are listed by GET /databases/{databaseId}. With viewId, the view's filter and sorts are the base and a filter/sorts given here replace that part. Relative dates use today in timeZone (default UTC).",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    viewId: { type: "string" },
                    filter: { type: "object", description: "Filter group or condition; see the description." },
                    sorts: { type: "array", items: { type: "object", required: ["property"], properties: { property: { type: "string" }, direction: { type: "string", enum: ["asc", "desc"] } } } },
                    search: { type: "string", description: "Case-insensitive match on the row title" },
                    limit: { type: "integer", maximum: 100 },
                    offset: { type: "integer" },
                    timeZone: { type: "string", example: "Asia/Jakarta" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "OK: rows (property values rendered with option and user names, ISO dates), total, hasMore, appliedFilter, appliedSorts" }, "400": problemJson, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/databases/{databaseId}/rows": {
        parameters: [{ name: "databaseId", in: "path", required: true, schema: { type: "string" } }],
        post: {
          summary: "Add a row to a database",
          description: "values is keyed by property name (or id): text/url string, number, checkbox boolean, select one option name, multi_select option names, person names/emails/\"me\", date \"YYYY-MM-DD\" or {start,end}. Needs pages:write and edit access.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { title: { type: "string" }, values: { type: "object", additionalProperties: true } } } } } },
          responses: { "201": { description: "Created: the row rendered with names" }, "400": problemJson, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/databases/{databaseId}/rows/{pageId}": {
        parameters: [
          { name: "databaseId", in: "path", required: true, schema: { type: "string" } },
          { name: "pageId", in: "path", required: true, schema: { type: "string" }, description: "The row's page id" },
        ],
        patch: {
          summary: "Set or clear a row's property values",
          description: "Partial: properties not listed are left alone; null clears one; \"Title\" renames the row. Same value formats as creating a row.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["values"], properties: { values: { type: "object", additionalProperties: true } } } } } },
          responses: { "200": { description: "OK: the row rendered with names" }, "400": problemJson, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/pages/{pageId}/comments": {
        parameters: [{ name: "pageId", in: "path", required: true, schema: { type: "string" } }],
        get: { summary: "List comments on a page", responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object", properties: { data: { type: "array", items: comment } } } } } } } },
        post: {
          summary: "Add a comment to a page",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["text"], properties: { text: { type: "string" }, blockId: { type: "string" } } } } } },
          responses: { "201": { description: "Created" }, "401": problemJson, "404": problemJson },
        },
      },
      "/api/v1/pages/{pageId}/comments/{commentId}": {
        parameters: [
          { name: "pageId", in: "path", required: true, schema: { type: "string" } },
          { name: "commentId", in: "path", required: true, schema: { type: "string" } },
        ],
        patch: {
          summary: "Edit your own doc comment",
          description: "Replaces the comment text. Only the author can edit; the previous version is kept in the comment's edit history. Editing to the same text is a no-op.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } } } } },
          responses: { "200": { description: "OK. edited is false when the text was unchanged." }, "400": problemJson, "401": problemJson, "403": problemJson, "404": problemJson },
        },
      },
      "/api/v1/pages/{pageId}/links": {
        parameters: [{ name: "pageId", in: "path", required: true, schema: { type: "string" } }],
        get: {
          summary: "List issues linked to/from a page",
          responses: {
            "200": {
              description: "OK",
              content: { "application/json": { schema: { type: "object", properties: { linkedIssueIds: { type: "array", items: { type: "string" } }, mentionedBy: { type: "array", items: { type: "string" } } } } } },
            },
          },
        },
        post: {
          summary: "Link a page to an issue",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["issueKey"], properties: { issueKey: { type: "string" } } } } } },
          responses: { "201": { description: "Created" }, "401": problemJson, "404": problemJson },
        },
        delete: {
          summary: "Unlink a page from an issue",
          parameters: [{ name: "issueKey", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "OK" }, "400": problemJson, "401": problemJson },
        },
      },
      "/api/v1/pages/{pageId}/permissions": {
        parameters: [{ name: "pageId", in: "path", required: true, schema: { type: "string" } }],
        get: {
          summary: "List who can open a page (empty grants = open to everyone who can see its space)",
          responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson },
        },
        put: {
          summary: "Grant or update a user's/team's access to a page",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["subject", "role"],
                  properties: {
                    subject: { type: "object", required: ["type", "id"], properties: { type: { type: "string", enum: ["user", "team"] }, id: { type: "string" } } },
                    role: { type: "string", enum: ["view", "comment", "edit", "full"] },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "OK" }, "401": problemJson, "403": problemJson, "404": problemJson },
        },
        delete: {
          summary: "Revoke a user's/team's access to a page",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["type", "id"], properties: { type: { type: "string", enum: ["user", "team"] }, id: { type: "string" } } } } },
          },
          responses: { "200": { description: "OK" }, "401": problemJson, "403": problemJson, "404": problemJson },
        },
      },
      "/api/v1/sprints": {
        get: {
          summary: "List sprints for a project's board",
          parameters: [{ name: "projectKey", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "OK" }, "400": problemJson, "401": problemJson },
        },
        post: {
          summary: "Create a sprint",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["projectKey", "name"],
                  properties: {
                    projectKey: { type: "string" },
                    name: { type: "string" },
                    goal: { type: "string" },
                    cycle: { type: "string", enum: ["1w", "2w", "3w", "4w", "custom"] },
                    startAt: { type: "string", format: "date-time" },
                    endAt: { type: "string", format: "date-time" },
                    capacityPoints: { type: "number" },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Created" }, "401": problemJson, "403": problemJson },
        },
      },
      "/api/v1/sprints/{sprintId}": {
        parameters: [{ name: "sprintId", in: "path", required: true, schema: { type: "string" } }],
        get: { summary: "Get a sprint and its live scope/completion report", responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson } },
      },
      "/api/v1/sprints/{sprintId}/start": {
        parameters: [{ name: "sprintId", in: "path", required: true, schema: { type: "string" } }],
        post: {
          summary: "Start a sprint (fails if the board already has one active)",
          responses: { "200": { description: "OK" }, "401": problemJson, "403": problemJson, "404": problemJson },
        },
      },
      "/api/v1/sprints/{sprintId}/complete": {
        parameters: [{ name: "sprintId", in: "path", required: true, schema: { type: "string" } }],
        post: {
          summary: "Complete a sprint",
          description: "Not-done issues carry to carryToSprintId if given, else back to the backlog.",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { carryToSprintId: { type: "string" } } } } } },
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      completedIssueCount: { type: "integer" },
                      completedPoints: { type: "integer" },
                      carriedIssueCount: { type: "integer" },
                      carriedPoints: { type: "integer" },
                      velocity: { type: "integer" },
                    },
                  },
                },
              },
            },
            "401": problemJson,
            "403": problemJson,
            "404": problemJson,
          },
        },
      },
      "/api/v1/sprints/{sprintId}/issues": {
        parameters: [{ name: "sprintId", in: "path", required: true, schema: { type: "string" } }],
        get: { summary: "List issues currently on a sprint", responses: { "200": { description: "OK" }, "401": problemJson, "404": problemJson } },
        post: {
          summary: "Add an issue to a sprint",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["issueKey"], properties: { issueKey: { type: "string" } } } } } },
          responses: { "201": { description: "Created" }, "401": problemJson, "403": problemJson, "404": problemJson },
        },
        delete: {
          summary: "Remove an issue from a sprint (back to the backlog)",
          parameters: [{ name: "issueKey", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "OK" }, "400": problemJson, "401": problemJson },
        },
      },
      "/api/v1/sprints/{sprintId}/report": {
        parameters: [{ name: "sprintId", in: "path", required: true, schema: { type: "string" } }],
        get: {
          summary: "Burndown + cumulative flow for a sprint",
          description:
            "Reconstructed day-by-day from issue_history — there's no nightly snapshot cron, so status-as-of-day falls back to an " +
            "issue's current status when it has no recorded status change before that day.",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      burndown: { type: "array", items: { type: "object", properties: { date: { type: "string" }, scopePoints: { type: "integer" }, remainingPoints: { type: "integer" } } } },
                      cumulativeFlow: {
                        type: "array",
                        items: { type: "object", properties: { date: { type: "string" }, todo: { type: "integer" }, inProgress: { type: "integer" }, done: { type: "integer" } } },
                      },
                    },
                  },
                },
              },
            },
            "401": problemJson,
            "404": problemJson,
          },
        },
      },
      "/api/v1/velocity": {
        get: {
          summary: "Completed points from a project's last several closed sprints",
          parameters: [{ name: "projectKey", in: "query", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { data: { type: "array", items: { type: "object", properties: { sprintId: { type: "string" }, sprintName: { type: "string" }, completedPoints: { type: "integer" } } } } } },
                },
              },
            },
            "400": problemJson,
            "401": problemJson,
          },
        },
      },
      "/api/v1/roadmap": {
        get: {
          summary: "Epics in a project with their date range and child-issue completion",
          parameters: [{ name: "projectKey", in: "query", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      data: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            key: { type: "string" },
                            title: { type: "string" },
                            startDate: { type: "string", format: "date-time", nullable: true },
                            dueDate: { type: "string", format: "date-time", nullable: true },
                            childCount: { type: "integer" },
                            doneCount: { type: "integer" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": problemJson,
            "401": problemJson,
          },
        },
      },
      "/api/v1/search": {
        get: {
          summary: "Unified search across issues and workspace members",
          parameters: [
            { name: "q", in: "query", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 8, maximum: 50 } },
          ],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      issues: { type: "array", items: { type: "object", properties: { id: { type: "string" }, projectKey: { type: "string" }, keySeq: { type: "integer" }, title: { type: "string" }, statusName: { type: "string" } } } },
                      people: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, email: { type: "string" } } } },
                    },
                  },
                },
              },
            },
            "401": problemJson,
          },
        },
      },
    },
  } as const;
}
