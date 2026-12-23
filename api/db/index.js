const { CosmosClient } = require("@azure/cosmos");
const crypto = require("crypto");

const ALLOWED_ORIGIN = "https://luckyat7.github.io";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,x-owner-pin"
};

let client;
function getDb() {
  if (!client) {
    client = new CosmosClient({
      endpoint: process.env.COSMOS_ENDPOINT,
      key: process.env.COSMOS_KEY
    });
  }
  return client.database("dwarka");
}

function sendJson(context, status, body) {
  context.res = {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS
    },
    body
  };
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isOwnerAuthed(req) {
  const expected = process.env.OWNER_PIN || "";
  if (!expected) return false;
  const provided = req.headers["x-owner-pin"] || req.headers["X-Owner-Pin"] || "";
  return timingSafeEqualStr(provided, expected);
}

function requireOwner(context, req) {
  if (!isOwnerAuthed(req)) {
    sendJson(context, 401, { error: "Invalid or missing Owner PIN" });
    return false;
  }
  return true;
}

const DEFAULT_RATES = [
  { id: "rc-1", section: 1, environment: "AC", game_type: "Big Snooker", hourly_rate: 300, min_minutes: 15 },
  { id: "rc-2", section: 2, environment: "Non-AC", game_type: "Small Snooker", hourly_rate: 160, min_minutes: 15 },
  { id: "rc-3", section: 2, environment: "Non-AC", game_type: "8-Ball Pool", hourly_rate: 120, min_minutes: 15 },
  { id: "rc-4", section: 3, environment: "Non-AC", game_type: "Big Snooker", hourly_rate: 220, min_minutes: 15 }
];

const DEFAULT_MENU = [
  { id: "mi-1", name: "Water Bottle", category: "Drinks", price: 20 },
  { id: "mi-2", name: "Cold Drink", category: "Drinks", price: 40 },
  { id: "mi-3", name: "Red Bull", category: "Drinks", price: 125 },
  { id: "mi-4", name: "Sting", category: "Drinks", price: 30 }
];

async function ensureSeeded(db) {
  const rc = db.container("rate_cards");
  const { resources: rates } = await rc.items.query("SELECT * FROM c").fetchAll();
  if (rates.length === 0) {
    for (const r of DEFAULT_RATES) await rc.items.upsert(r);
  }
  const mi = db.container("menu_items");
  const { resources: items } = await mi.items.query("SELECT * FROM c").fetchAll();
  if (items.length === 0) {
    for (const m of DEFAULT_MENU) await mi.items.upsert(m);
  }
}

async function readItemOrNull(container, id) {
  try {
    const { resource } = await container.item(id, id).read();
    return resource || null;
  } catch (e) {
    if (e.code === 404) return null;
    throw e;
  }
}

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: CORS_HEADERS };
    return;
  }

  const db = getDb();
  const body = req.body || {};
  const action = String(req.query.action || body.action || "").toLowerCase();

  try {
    // Public load: players only see active sessions; owner with valid PIN sees full history
    if (req.method === "GET" && action === "load") {
      await ensureSeeded(db);
      const owner = isOwnerAuthed(req);
      const sessionQuery = owner
        ? "SELECT * FROM c"
        : "SELECT * FROM c WHERE c.status != 'CLOSED_PAID'";

      const [rc, mi, tb, se, si] = await Promise.all([
        db.container("rate_cards").items.query("SELECT * FROM c").fetchAll(),
        db.container("menu_items").items.query("SELECT * FROM c").fetchAll(),
        db.container("tables").items.query("SELECT * FROM c").fetchAll(),
        db.container("sessions").items.query(sessionQuery).fetchAll(),
        db.container("session_items").items.query("SELECT * FROM c").fetchAll()
      ]);

      const sessions = (se.resources || []).sort(
        (a, b) => new Date(b.requested_at) - new Date(a.requested_at)
      );
      sendJson(context, 200, {
        rateCards: rc.resources || [],
        menuItems: mi.resources || [],
        tables: tb.resources || [],
        sessions,
        sessionItems: si.resources || [],
        isOwner: owner
      });
      return;
    }

    // Verify Owner PIN explicitly
    if (req.method === "POST" && action === "verify_pin") {
      if (!requireOwner(context, req)) return;
      sendJson(context, 200, { ok: true });
      return;
    }

    // Player: Start a session (rate looked up server-side)
    if (req.method === "POST" && action === "start_session") {
      const section = Number(body.section);
      const environment = String(body.environment || "").trim();
      const game_type = String(body.game_type || "").trim();
      const table_label = String(body.table_label || "Table").trim().slice(0, 40);

      if (![1, 2, 3].includes(section) || !["AC", "Non-AC"].includes(environment) || !game_type) {
        sendJson(context, 400, { error: "Invalid section, environment, or game type" });
        return;
      }

      const { resources: rates } = await db.container("rate_cards").items.query({
        query: "SELECT * FROM c WHERE c.section = @s AND c.environment = @e AND c.game_type = @g",
        parameters: [
          { name: "@s", value: section },
          { name: "@e", value: environment },
          { name: "@g", value: game_type }
        ]
      }).fetchAll();

      if (rates.length === 0) {
        sendJson(context, 400, { error: "Matching rate card not found" });
        return;
      }

      const doc = {
        id: crypto.randomUUID(),
        table_label,
        section,
        environment,
        game_type,
        applied_hourly_rate: Number(rates[0].hourly_rate),
        status: "PENDING_OWNER_START",
        requested_at: new Date().toISOString(),
        started_at: null,
        end_requested_at: null,
        ended_at: null,
        table_fee: 0,
        addon_fee: 0,
        total_fee: 0
      };
      await db.container("sessions").items.create(doc);
      sendJson(context, 200, doc);
      return;
    }

    // Player: Request to end an active session (freezes clock server-side)
    if (req.method === "POST" && action === "request_end") {
      const id = String(body.id || "").trim();
      if (!id) { sendJson(context, 400, { error: "Missing session id" }); return; }

      const c = db.container("sessions");
      const existing = await readItemOrNull(c, id);
      if (!existing) { sendJson(context, 404, { error: "Session not found" }); return; }
      if (existing.status !== "ACTIVE") {
        sendJson(context, 400, { error: "Session is not active" });
        return;
      }
      const updated = {
        ...existing,
        status: "END_REQUESTED",
        end_requested_at: new Date().toISOString()
      };
      await c.items.upsert(updated);
      sendJson(context, 200, updated);
      return;
    }

    // --- OWNER-ONLY ACTIONS BELOW ---

    if (req.method === "POST" && action === "approve_start") {
      if (!requireOwner(context, req)) return;
      const c = db.container("sessions");
      const existing = await readItemOrNull(c, String(body.id || ""));
      if (!existing) { sendJson(context, 404, { error: "Session not found" }); return; }
      if (existing.status !== "PENDING_OWNER_START") {
        sendJson(context, 400, { error: "Session is not pending start" });
        return;
      }
      const updated = { ...existing, status: "ACTIVE", started_at: new Date().toISOString() };
      await c.items.upsert(updated);
      sendJson(context, 200, updated);
      return;
    }

    if (req.method === "POST" && action === "switch_tier") {
      if (!requireOwner(context, req)) return;
      const section = Number(body.section);
      const environment = String(body.environment || "").trim();
      const game_type = String(body.game_type || "").trim();
      const c = db.container("sessions");
      const existing = await readItemOrNull(c, String(body.id || ""));
      if (!existing) { sendJson(context, 404, { error: "Session not found" }); return; }

      const { resources: rates } = await db.container("rate_cards").items.query({
        query: "SELECT * FROM c WHERE c.section = @s AND c.environment = @e AND c.game_type = @g",
        parameters: [
          { name: "@s", value: section },
          { name: "@e", value: environment },
          { name: "@g", value: game_type }
        ]
      }).fetchAll();
      if (rates.length === 0) { sendJson(context, 400, { error: "Rate card not found" }); return; }

      const updated = {
        ...existing,
        section,
        environment,
        game_type,
        applied_hourly_rate: Number(rates[0].hourly_rate)
      };
      await c.items.upsert(updated);
      sendJson(context, 200, updated);
      return;
    }

    if (req.method === "POST" && action === "add_item") {
      if (!requireOwner(context, req)) return;
      const sessionId = String(body.session_id || "").trim();
      const menuItemId = String(body.menu_item_id || "").trim();
      const menuItem = await readItemOrNull(db.container("menu_items"), menuItemId);
      if (!menuItem) { sendJson(context, 404, { error: "Menu item not found" }); return; }

      const c = db.container("session_items");
      const { resources } = await c.items.query({
        query: "SELECT * FROM c WHERE c.session_id = @sid AND c.menu_item_id = @mid",
        parameters: [
          { name: "@sid", value: sessionId },
          { name: "@mid", value: menuItemId }
        ]
      }).fetchAll();

      if (resources.length > 0) {
        const item = resources[0];
        item.quantity = Number(item.quantity || 0) + 1;
        await c.items.upsert(item);
        sendJson(context, 200, item);
      } else {
        const doc = {
          id: crypto.randomUUID(),
          session_id: sessionId,
          menu_item_id: menuItem.id,
          item_name: menuItem.name,
          unit_price: Number(menuItem.price),
          quantity: 1,
          added_at: new Date().toISOString()
        };
        await c.items.create(doc);
        sendJson(context, 200, doc);
      }
      return;
    }

    if (req.method === "POST" && action === "end_session") {
      if (!requireOwner(context, req)) return;
      const c = db.container("sessions");
      const existing = await readItemOrNull(c, String(body.id || ""));
      if (!existing) { sendJson(context, 404, { error: "Session not found" }); return; }
      if (!["ACTIVE", "END_REQUESTED"].includes(existing.status)) {
        sendJson(context, 400, { error: "Session cannot be ended from status " + existing.status });
        return;
      }

      const ended_at = existing.end_requested_at || new Date().toISOString();
      const { resources: rates } = await db.container("rate_cards").items.query({
        query: "SELECT * FROM c WHERE c.section = @s AND c.environment = @e AND c.game_type = @g",
        parameters: [
          { name: "@s", value: existing.section },
          { name: "@e", value: existing.environment },
          { name: "@g", value: existing.game_type }
        ]
      }).fetchAll();
      const minMinutes = rates.length > 0 ? Number(rates[0].min_minutes ?? 15) : 15;
      const mins = existing.started_at
        ? Math.max(0, (new Date(ended_at).getTime() - new Date(existing.started_at).getTime()) / 60000)
        : 0;
      const billMins = mins > 0 ? Math.max(mins, minMinutes) : 0;
      const table_fee = Math.round((billMins / 60) * Number(existing.applied_hourly_rate || 0));

      const { resources: addons } = await db.container("session_items").items.query({
        query: "SELECT * FROM c WHERE c.session_id = @sid",
        parameters: [{ name: "@sid", value: existing.id }]
      }).fetchAll();
      const addon_fee = Math.round(
        (addons || []).reduce((acc, item) => acc + Number(item.unit_price) * Number(item.quantity), 0)
      );

      const updated = {
        ...existing,
        status: "ENDED_UNPAID",
        ended_at,
        table_fee,
        addon_fee,
        total_fee: table_fee + addon_fee
      };
      await c.items.upsert(updated);
      sendJson(context, 200, updated);
      return;
    }

    if (req.method === "POST" && action === "mark_paid") {
      if (!requireOwner(context, req)) return;
      const c = db.container("sessions");
      const existing = await readItemOrNull(c, String(body.id || ""));
      if (!existing) { sendJson(context, 404, { error: "Session not found" }); return; }
      const updated = { ...existing, status: "CLOSED_PAID" };
      await c.items.upsert(updated);
      sendJson(context, 200, updated);
      return;
    }

    if (req.method === "POST" && action === "update_rate") {
      if (!requireOwner(context, req)) return;

      const { resources: openSessions } = await db.container("sessions").items
        .query("SELECT VALUE COUNT(1) FROM c WHERE c.status != 'CLOSED_PAID'")
        .fetchAll();
      if ((openSessions[0] || 0) > 0) {
        sendJson(context, 409, { error: "Cannot update rates while sessions are active" });
        return;
      }

      const hourly_rate = Number(body.hourly_rate);
      if (!Number.isFinite(hourly_rate) || hourly_rate <= 0 || hourly_rate > 10000) {
        sendJson(context, 400, { error: "Invalid hourly rate" });
        return;
      }
      const c = db.container("rate_cards");
      const existing = await readItemOrNull(c, String(body.id || ""));
      if (!existing) { sendJson(context, 404, { error: "Rate card not found" }); return; }
      existing.hourly_rate = hourly_rate;
      await c.items.upsert(existing);
      sendJson(context, 200, existing);
      return;
    }

    if (req.method === "POST" && action === "update_menu_price") {
      if (!requireOwner(context, req)) return;
      const price = Number(body.price);
      if (!Number.isFinite(price) || price < 0 || price > 5000) {
        sendJson(context, 400, { error: "Invalid menu price" });
        return;
      }
      const c = db.container("menu_items");
      const existing = await readItemOrNull(c, String(body.id || ""));
      if (!existing) { sendJson(context, 404, { error: "Menu item not found" }); return; }
      existing.price = price;
      await c.items.upsert(existing);
      sendJson(context, 200, existing);
      return;
    }

    sendJson(context, 400, { error: "Unknown action: " + action });
  } catch (err) {
    sendJson(context, 500, { error: err.message || String(err) });
  }
};
