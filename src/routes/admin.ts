import { Hono } from "hono";
import type { Bindings } from "../index";
import { requireVerified } from "../middleware/auth";
import { answerPostDirectly } from "../lib/ai";
import { LEAD_STATUSES, leadsToCsv, listLeads, updateLeadStatus } from "../lib/insurance";

export const admin = new Hono<{ Bindings: Bindings; Variables: { userId: string; isAdmin: boolean } }>();

admin.use("*", requireVerified);
admin.use("*", async (c, next) => {
  if (!c.get("isAdmin")) {
    return c.json({ error: "Admin only" }, 403);
  }
  await next();
});

admin.get("/dashboard", async (c) => {
  const dayMs = 24 * 60 * 60 * 1000;
  const since7 = Date.now() - 7 * dayMs;
  const since30 = Date.now() - 30 * dayMs;
  const sincePrev7 = Date.now() - 14 * dayMs;

  const db = c.env.DB;
  const [
    totals,
    newUsers7,
    threads7,
    threadsPrev7,
    replies7,
    pending,
    openReports,
    recentUsers,
    recentThreads,
    topSchools,
    signupsPerDay,
    threadsPerDay,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM users) AS users,
           (SELECT COUNT(*) FROM posts) AS posts,
           (SELECT COUNT(*) FROM comments) AS comments`,
      )
      .first<{ users: number; posts: number; comments: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM users WHERE created_at >= ?`)
      .bind(since7)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM posts WHERE created_at >= ?`)
      .bind(since7)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM posts WHERE created_at >= ? AND created_at < ?`)
      .bind(sincePrev7, since7)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM comments WHERE created_at >= ?`)
      .bind(since7)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM users WHERE verification_state = 'pending'`)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM reports WHERE status = 'open'`)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT id, username, school, status, verification_state, created_at
         FROM users ORDER BY created_at DESC LIMIT 10`,
      )
      .all<{
        id: string;
        username: string;
        school: string;
        status: string;
        verification_state: string;
        created_at: number;
      }>(),
    db
      .prepare(
        `SELECT p.id, p.title, p.created_at, p.score,
                u.username, c.name AS category
         FROM posts p
         JOIN users u ON u.id = p.author_id
         JOIN categories c ON c.id = p.category_id
         ORDER BY p.created_at DESC LIMIT 10`,
      )
      .all<{
        id: string;
        title: string;
        created_at: number;
        score: number;
        username: string;
        category: string;
      }>(),
    db
      .prepare(
        `SELECT school, COUNT(*) AS n FROM users
         WHERE created_at >= ? AND school <> ''
         GROUP BY school ORDER BY n DESC LIMIT 6`,
      )
      .bind(since30)
      .all<{ school: string; n: number }>(),
    // 14-day activity: two simple per-day counts, merged below (UNION-based
    // bucketing hit a D1 column-naming quirk; per-series queries are stable).
    db
      .prepare(
        `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS bucket,
                COUNT(*) AS n
         FROM users WHERE created_at >= ?
         GROUP BY bucket`,
      )
      .bind(sincePrev7)
      .all<{ bucket: string; n: number }>(),
    db
      .prepare(
        `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS bucket,
                COUNT(*) AS n
         FROM posts WHERE created_at >= ?
         GROUP BY bucket`,
      )
      .bind(sincePrev7)
      .all<{ bucket: string; n: number }>(),
  ]);

  const signupsByDay = new Map((signupsPerDay?.results ?? []).map((r) => [r.bucket, r.n]));
  const threadsByDay = new Map((threadsPerDay?.results ?? []).map((r) => [r.bucket, r.n]));
  const buckets = [...new Set([...signupsByDay.keys(), ...threadsByDay.keys()])].sort();

  return c.json({
    totals: {
      users: totals?.users ?? 0,
      posts: totals?.posts ?? 0,
      comments: totals?.comments ?? 0,
    },
    week: {
      newUsers: newUsers7?.n ?? 0,
      threads: threads7?.n ?? 0,
      threadsPrevWeek: threadsPrev7?.n ?? 0,
      replies: replies7?.n ?? 0,
    },
    pendingVerifications: pending?.n ?? 0,
    openReports: openReports?.n ?? 0,
    recentUsers: recentUsers.results ?? [],
    recentThreads: recentThreads.results ?? [],
    topSchools: topSchools.results ?? [],
    perDay: buckets.map((bucket) => ({
      bucket,
      signups: signupsByDay.get(bucket) ?? 0,
      threads: threadsByDay.get(bucket) ?? 0,
    })),
  });
});

// Drain the backlog of unanswered seeded/bot threads on demand: generate and
// post an AI answer (labeled "AI-assisted") for up to `limit` of them. Each
// answer is a live model call, so the batch is capped to stay within the
// request time budget; call repeatedly until `answered` is 0.
admin.post("/backfill-answers", async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? "8"), 1), 10);
  const { results } = await c.env.DB.prepare(
    `SELECT p.id FROM posts p
     JOIN users u ON u.id = p.author_id
     WHERE u.username IN ('hospograd-daily', 'hospograd-team')
     AND p.id NOT IN (SELECT post_id FROM comments)
     ORDER BY p.created_at ASC
     LIMIT ?`
  )
    .bind(limit)
    .all<{ id: string }>();

  let answered = 0;
  for (const row of results) {
    if (await answerPostDirectly(c.env, row.id)) answered++;
  }
  return c.json({ attempted: results.length, answered });
});

admin.get("/verifications", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, username, school, status, verification_doc_key
     FROM users WHERE verification_state = 'pending' ORDER BY created_at ASC`
  ).all();
  return c.json({ users: results });
});

admin.get("/insurance/leads", async (c) => {
  const leads = await listLeads(c.env);
  return c.json({ leads });
});

admin.get("/insurance/leads/export", async (c) => {
  const leads = await listLeads(c.env);
  const csv = leadsToCsv(leads);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="insurance-leads-${new Date()
        .toISOString()
        .slice(0, 10)}.csv"`,
    },
  });
});

admin.post("/insurance/leads/:id/status", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const status = body?.status;
  if (!LEAD_STATUSES.includes(status)) {
    return c.json({ error: `status must be one of ${LEAD_STATUSES.join(", ")}` }, 400);
  }
  const lead = await updateLeadStatus(c.env, id, status);
  if (!lead) {
    return c.json({ error: "Lead not found" }, 404);
  }
  return c.json({ lead });
});

admin.post("/verifications/:userId/approve", async (c) => {
  const userId = c.req.param("userId");
  const result = await c.env.DB.prepare("UPDATE users SET verification_state = 'verified' WHERE id = ?")
    .bind(userId)
    .run();
  if (result.meta.changes === 0) {
    return c.json({ error: "User not found" }, 404);
  }
  return c.json({ message: "Approved" });
});

admin.post("/verifications/:userId/reject", async (c) => {
  const userId = c.req.param("userId");
  const result = await c.env.DB.prepare("UPDATE users SET verification_state = 'rejected' WHERE id = ?")
    .bind(userId)
    .run();
  if (result.meta.changes === 0) {
    return c.json({ error: "User not found" }, 404);
  }
  return c.json({ message: "Rejected" });
});

admin.get("/reports", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, reporter_id, target_type, target_id, reason, created_at FROM reports WHERE status = 'open' ORDER BY created_at ASC"
  ).all();
  return c.json({ reports: results });
});

admin.post("/reports/:id/resolve", async (c) => {
  const id = c.req.param("id");
  const result = await c.env.DB.prepare("UPDATE reports SET status = 'resolved' WHERE id = ? AND status = 'open'")
    .bind(id)
    .run();
  if (result.meta.changes === 0) {
    return c.json({ error: "Report not found or already resolved" }, 404);
  }
  return c.json({ message: "Report resolved" });
});

admin.delete("/posts/:id", async (c) => {
  const id = c.req.param("id");
  // Delete comments first, then votes, then the post
  await c.env.DB.prepare("DELETE FROM comments WHERE post_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM votes WHERE target_type = 'post' AND target_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM reports WHERE target_type = 'post' AND target_id = ?").bind(id).run();
  const result = await c.env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
  if (result.meta.changes === 0) {
    return c.json({ error: "Post not found" }, 404);
  }
  return c.json({ message: "Post deleted" });
});

admin.delete("/comments/:id", async (c) => {
  const id = c.req.param("id");
  // Delete child comments, votes, and reports for this comment
  await c.env.DB.prepare("DELETE FROM comments WHERE parent_comment_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM votes WHERE target_type = 'comment' AND target_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM reports WHERE target_type = 'comment' AND target_id = ?").bind(id).run();
  const result = await c.env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
  if (result.meta.changes === 0) {
    return c.json({ error: "Comment not found" }, 404);
  }
  return c.json({ message: "Comment deleted" });
});
