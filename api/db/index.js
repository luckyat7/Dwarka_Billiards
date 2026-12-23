const { CosmosClient } = require("@azure/cosmos");
const crypto = require("crypto");

const ALLOWED_ORIGIN = "https://luckyat7.github.io";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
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

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: CORS_HEADERS
    };
    return;
  }

  const db = getDb();
  const action = (req.query.action || (req.body && req.body.action) || "").toLowerCase();

  try {
    if (req.method === "GET" && action === "load") {
      await ensureSeeded(db);
      const [rc, mi, tb, se, si] = await Promise.all([
        db.container("rate_cards").items.query("SELECT * FROM c").fetchAll(),
        db.container("menu_items").items.query("SELECT * FROM c").fetchAll(),
        db.container("tables").items.query("SELECT * FROM c").fetchAll(),
        db.container("sessions").items.query("SELECT * FROM c WHERE c.status != 'CLOSED_PAID'").fetchAll(),
        db.container("session_items").items.query("SELECT * FROM c").fetchAll()
      ]);
      const sessions = (se.resources || []).sort((a, b) => new Date(b.requested_at) - new Date(a.requested_at));
      sendJson(context, 200, {
        rateCards: rc.resources || [],
        menuItems: mi.resources || [],
        tables: tb.resources || [],
        sessions,
        sessionItems: si.resources || []
      });
      return;
    }

    const body = req.body || {};

    if (req.method === "POST" && action === "start_session") {
      const id = crypto.randomUUID();
      const doc = {
        id,
        table_label: body.table_label || "Table",
        section: Number(body.section),
        environment: body.environment,
        game_type: body.game_type,
        applied_hourly_rate: Number(body.applied_hourly_rate || 0),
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

    if (req.method === "POST" && action === "update_session") {
      const c = db.container("sessions");
      const { resource: existing } = await c.item(body.id, body.id).read();
      if (!existing) {
        sendJson(context, 404, { error: "Session not found" });
        return;
      }
      const updated = { ...existing, ...body.patch, id: existing.id };
      await c.items.upsert(updated);
      sendJson(context, 200, updated);
      return;
    }

    if (req.method === "POST" && action === "add_item") {
      const c = db.container("session_items");
      const { resources } = await c.items.query({
        query: "SELECT * FROM c WHERE c.session_id = @sid AND c.menu_item_id = @mid",
        parameters: [
          { name: "@sid", value: body.session_id },
          { name: "@mid", value: body.menu_item_id }
        ]
      }).fetchAll();

      if (resources.length > 0) {
        const item = resources[0];
        item.quantity += 1;
        await c.items.upsert(item);
        sendJson(context, 200, item);
      } else {
        const doc = {
          id: crypto.randomUUID(),
          session_id: body.session_id,
          menu_item_id: body.menu_item_id,
          item_name: body.item_name,
          unit_price: Number(body.unit_price),
          quantity: 1,
          added_at: new Date().toISOString()
        };
        await c.items.create(doc);
        sendJson(context, 200, doc);
      }
      return;
    }

    if (req.method === "POST" && action === "update_rate") {
      const c = db.container("rate_cards");
      const { resource: existing } = await c.item(body.id, body.id).read();
      if (!existing) {
        sendJson(context, 404, { error: "Rate card not found" });
        return;
      }
      existing.hourly_rate = Number(body.hourly_rate);
      await c.items.upsert(existing);
      sendJson(context, 200, existing);
      return;
    }

    if (req.method === "POST" && action === "update_menu_price") {
      const c = db.container("menu_items");
      const { resource: existing } = await c.item(body.id, body.id).read();
      if (!existing) {
        sendJson(context, 404, { error: "Menu item not found" });
        return;
      }
      existing.price = Number(body.price);
      await c.items.upsert(existing);
      sendJson(context, 200, existing);
      return;
    }

    sendJson(context, 400, { error: "Unknown action: " + action });
  } catch (err) {
    sendJson(context, 500, { error: err.message || String(err) });
  }
};
