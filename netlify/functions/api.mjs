// API de Insights de Activación de Mandato
// Guarda la base del mes y las validaciones de supervisores en Netlify Blobs.
import { getStore } from "@netlify/blobs";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

// comparación de claves en tiempo constante
function safeEq(a, b) { a = String(a || ""); b = String(b || ""); let r = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return r === 0 && a.length > 0; }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const okKey = (s) => /^[A-Z0-9-]{1,80}$/.test(s || "");

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "");
  const store = getStore({ name: "mandato", consistency: "strong" });
  const adminKey = Netlify.env.get("ADMIN_KEY");
  const viewKey = Netlify.env.get("VIEW_KEY");
  const clientKey = Netlify.env.get("CLIENT_KEY");
  const hdrKey = req.headers.get("x-access-key") || "";
  const isAdmin = !!adminKey && safeEq(hdrKey, adminKey);
  const isClient = !!clientKey && safeEq(hdrKey, clientKey);
  const canView = (!viewKey && !clientKey) || isAdmin || isClient || (!!viewKey && safeEq(hdrKey, viewKey));

  try {
    // Comprobación de que la API existe
    if (route === "ping") return json({ ok: true, admin: !!adminKey, viewLock: !!(viewKey || clientKey) });

    // Inicio de sesión: devuelve el rol de la clave
    if (route === "auth" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const k = String(body.key || "");
      if (adminKey && safeEq(k, adminKey)) return json({ role: "admin" });
      if (viewKey && safeEq(k, viewKey)) return json({ role: "viewer" });
      if (clientKey && safeEq(k, clientKey)) return json({ role: "client" });
      await wait(800);                                   // frena intentos repetidos
      return json({ role: null }, 401);
    }

    // Todo lo demás exige acceso
    if (!canView) { await wait(300); return json({ error: "acceso" }, 401); }

    // Lista de meses guardados
    if (route === "meses") {
      const index = (await store.get("index", { type: "json" })) || {};
      const legacy = !Object.keys(index).length && !!(await store.getMetadata("mes"));
      return json({ meses: index, legacy });
    }

    // Base de cada mes (procesada y comprimida en gzip por la página). ?mes=OCTUBRE-2026
    if (route === "data") {
      const mes = url.searchParams.get("mes");
      if (mes && !okKey(mes)) return json({ error: "mes_invalido" }, 400);
      if (req.method === "GET") {
        const buf = await store.get(mes ? `data/${mes}` : "mes", { type: "arrayBuffer" });
        if (!buf) return json({ error: "sin_datos" }, 404);
        return new Response(buf, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
      }
      if (req.method === "PUT" || req.method === "DELETE") {
        if (!adminKey) return json({ error: "falta_admin_key" }, 500);
        if (!isAdmin) { await wait(800); return json({ error: "clave_incorrecta" }, 401); }
        if (!mes) return json({ error: "mes_requerido" }, 400);
        const index = (await store.get("index", { type: "json" })) || {};
        if (req.method === "DELETE") {
          await store.delete(`data/${mes}`);
          delete index[mes];
          await store.setJSON("index", index);
          return json({ ok: true, meses: index });
        }
        const body = await req.arrayBuffer();
        if (!body.byteLength) return json({ error: "vacio" }, 400);
        await store.set(`data/${mes}`, body);
        const label = String(req.headers.get("x-mes-label") || mes).slice(0, 60);
        index[mes] = { label, at: new Date().toISOString(), bytes: body.byteLength };
        await store.setJSON("index", index);
        if (await store.getMetadata("mes")) await store.delete("mes");
        return json({ ok: true, meses: index });
      }
      return json({ error: "metodo" }, 405);
    }

    // Validaciones: un documento por supervisor y por mes
    if (route === "vals") {
      const mes = url.searchParams.get("mes");
      if (!okKey(mes)) return json({ error: "mes_invalido" }, 400);
      const prefix = `vals/${mes}/`;
      if (req.method === "GET") {
        const { blobs } = await store.list({ prefix });
        const docs = {};
        await Promise.all(blobs.map(async (b) => { const d = await store.get(b.key, { type: "json" }); if (d) docs[b.key.slice(prefix.length)] = d; }));
        return json({ docs });
      }
      if (req.method === "POST") {
        if (isClient) return json({ error: "solo_lectura" }, 403);
        const sup = url.searchParams.get("sup");
        if (!okKey(sup)) return json({ error: "supervisor_invalido" }, 400);
        const patch = await req.json();
        if (!patch || typeof patch !== "object") return json({ error: "cuerpo" }, 400);
        const key = prefix + sup;
        const cur = (await store.get(key, { type: "json" })) || { sup: patch.sup || sup, items: {} };
        const items = { ...(cur.items || {}) };
        for (const [h, v] of Object.entries(patch.items || {})) {
          if (!/^[a-z0-9]{1,24}$/.test(h) || !v || typeof v !== "object") continue;
          items[h] = { ...(items[h] || {}), ...v, nov: String(v.nov ?? items[h]?.nov ?? "").slice(0, 500) };
        }
        const doc = { sup: String(patch.sup || cur.sup).slice(0, 80), items, ...(cur.envio ? { envio: cur.envio } : {}) };
        if (patch.envio && typeof patch.envio === "object") doc.envio = patch.envio;
        doc.updatedAt = new Date().toISOString();
        await store.setJSON(key, doc);
        return json({ ok: true, doc });
      }
      return json({ error: "metodo" }, 405);
    }
    return json({ error: "ruta" }, 404);
  } catch (e) {
    return json({ error: "servidor", detalle: String(e && e.message || e) }, 500);
  }
};

export const config = { path: "/api/*" };
