import type { Express, Response } from "express";
import type { Pool } from "pg";
import { recordAudit } from "./audit.js";

export function organizationRoutes(app: Express, pool: Pool) {
  const adminOnly = (res: Response) => {
    if (res.locals.user.role === "admin") return true;
    res.status(403).json({ error: "Administrator access required" });
    return false;
  };

  app.get("/api/organization", async (_req, res) => {
    if (!adminOnly(res)) return;
    const [users, agents] = await Promise.all([
      pool.query("SELECT id,email,role,active,manager_id FROM admins ORDER BY email"),
      pool.query("SELECT id,name,manager_id FROM agents ORDER BY name")
    ]);
    res.json({ users: users.rows, agents: agents.rows });
  });

  app.put("/api/organization/:kind/:id", async (req, res) => {
    if (!adminOnly(res)) return;
    const { kind, id } = req.params;
    const managerId: unknown = req.body?.managerId;
    if ((kind !== "users" && kind !== "agents") ||
        !(managerId === null || (typeof managerId === "number" && Number.isSafeInteger(managerId) && managerId > 0))) {
      res.status(400).json({ error: "Invalid assignment" }); return;
    }
    const userId = Number(id);
    if (kind === "users" && (!Number.isSafeInteger(userId) || userId < 1)) {
      res.status(400).json({ error: "Invalid user" }); return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1095582786)");
      if (managerId !== null) {
        const manager = await client.query("SELECT id FROM admins WHERE id=$1 AND active AND role IN ('admin','operator')", [managerId]);
        if (!manager.rowCount) { await client.query("ROLLBACK"); res.status(400).json({ error: "Select an active administrator or operator as manager" }); return; }
        if (kind === "users") {
          const cycle = await client.query(`WITH RECURSIVE chain AS (
            SELECT id,manager_id FROM admins WHERE id=$1
            UNION SELECT a.id,a.manager_id FROM admins a JOIN chain c ON a.id=c.manager_id
          ) SELECT id FROM chain WHERE id=$2`, [managerId, userId]);
          if (cycle.rowCount) { await client.query("ROLLBACK"); res.status(400).json({ error: "This assignment would create a reporting cycle" }); return; }
        }
      }
      const updated = kind === "users"
        ? await client.query("UPDATE admins SET manager_id=$1 WHERE id=$2 RETURNING email AS name", [managerId, userId])
        : await client.query("UPDATE agents SET manager_id=$1 WHERE id=$2 RETURNING name", [managerId, id]);
      if (!updated.rowCount) { await client.query("ROLLBACK"); res.status(404).json({ error: "Account or agent not found" }); return; }
      await recordAudit(client, "organization.assignment", `Updated manager for ${updated.rows[0].name}`, res.locals.user, { type: kind === "users" ? "user" : "agent", id });
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  });
}
