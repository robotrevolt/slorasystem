import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../core/config.js";
import { buildServer, createContext } from "../mcp/server.js";
import { federatedSearch } from "../federation/search.js";
import { resolvePortalLocation } from "../federation/locate.js";
import { extractPostcode, extractPaon, saleFor } from "../mcp/intelligence.js";
import type { SearchCriteria, FederatedListing } from "../core/types.js";

/**
 * Hosted entrypoint: a private, access-locked deployment for the operator and a
 * small group of friends. Serves three things behind one bearer-token lock:
 *   - `/`            the property-search web UI
 *   - `/api/*`       JSON endpoints the UI calls (same federated search as MCP)
 *   - `/mcp`         the MCP endpoint for Claude/ChatGPT connectors
 *
 * This tier carries every portal including Zoopla; keep it private.
 */

const PORT = Number(process.env.PORT ?? 8787);

/** Upper bound on rows in one search response. A covered city is ~450. */
const MAX_ROWS = 500;

/**
 * How many incidental snapshot matches count as "we already have this place".
 * Below it, the query gets a real portal search and the cached rows are merged
 * in: one listing whose address happens to contain "LS6" is not an LS6 search.
 */
const CACHE_HIT_FLOOR = 12;

function allowedTokens(): Set<string> {
  return new Set(
    (process.env.UK_PROPERTY_TOKENS ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  );
}

function tokenFrom(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1]!.trim();
  const header = req.headers["x-uk-token"];
  return typeof header === "string" ? header.trim() : undefined;
}

/**
 * Access control. Public mode (UK_PROPERTY_PUBLIC=true) opens everything — for
 * the short interest-gauging experiment where anyone can try it. Otherwise it's
 * token-locked and fails closed when no tokens are configured.
 */
function isPublic(): boolean {
  return /^(1|true|yes)$/i.test(process.env.UK_PROPERTY_PUBLIC ?? "");
}

function authorized(req: IncomingMessage): boolean {
  if (isPublic()) return true;
  const tokens = allowedTokens();
  if (tokens.size === 0) return false; // fail closed
  const t = tokenFrom(req);
  return t ? tokens.has(t) : false;
}

function loadUi(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [
    join(process.cwd(), "public", "index.html"),
    join(here, "..", "..", "public", "index.html"),
    join(here, "..", "public", "index.html"),
  ]) {
    try {
      return readFileSync(p, "utf8");
    } catch {
      /* try next */
    }
  }
  return "<!doctype html><title>uk-property-mcp</title><p>UI not found — ensure public/index.html is deployed.</p>";
}

function loadApp(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [
    join(process.cwd(), "public", "app.html"),
    join(here, "..", "..", "public", "app.html"),
    join(here, "..", "public", "app.html"),
  ]) {
    try { return readFileSync(p, "utf8"); } catch { /* try next */ }
  }
  return "<!doctype html><title>LoraLocating</title><p>App page not found.</p>";
}

/**
 * One search of a covered city is 130KB of JSON and the page itself is 48KB.
 * Uncompressed that is most of a second on a phone, so gzip anything worth
 * compressing. The flag is set per request from Accept-Encoding.
 */
function send(res: ServerResponse, status: number, body: string, contentType = "application/json"): void {
  const headers: Record<string, string> = { "Content-Type": contentType, "Cache-Control": "no-store" };
  const raw = Buffer.from(body, "utf8");

  if ((res as ServerResponse & { __gzip?: boolean }).__gzip && raw.byteLength > 1024) {
    const gz = gzipSync(raw);
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    res.writeHead(status, headers);
    res.end(gz);
    return;
  }
  res.writeHead(status, headers);
  res.end(raw);
}

async function main(): Promise<void> {
  const config = loadConfig({ ...process.env, UK_PROPERTY_MODE: "hosted" });
  const ctx = createContext(config); // one shared context for API + MCP
  const ui = loadUi();

  const transports = new Map<string, StreamableHTTPServerTransport>();

  // The page never changes between deploys, so a repeat visitor can revalidate
  // it instead of re-downloading 48KB.
  const uiEtag = `W/"${createHash("sha1").update(ui).digest("hex").slice(0, 16)}"`;

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const path = url.pathname;
    (res as ServerResponse & { __gzip?: boolean }).__gzip =
      /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));

    // LoraLocating app shell; Supabase Auth and RLS protect workspace data.
    if (req.method === "GET" && (path === "/app" || path === "/app/")) {
      return send(res, 200, loadApp(), "text/html; charset=utf-8");
    }

    // Browser-safe Supabase configuration only. Never expose service-role secrets.
    if (req.method === "GET" && path === "/api/config") {
      const supabaseUrl = process.env.SUPABASE_URL ?? "";
      const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY ?? "";
      return send(res, 200, JSON.stringify({
        supabaseConfigured: Boolean(supabaseUrl && supabasePublishableKey),
        supabaseUrl: supabaseUrl || null,
        supabasePublishableKey: supabasePublishableKey || null,
      }));
    }

    // Public: the UI shell and health. API and MCP are token-locked below.
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      if (req.headers["if-none-match"] === uiEtag) {
        res.writeHead(304, { ETag: uiEtag, "Cache-Control": "no-cache" }).end();
        return;
      }
      return sendUi(res, ui, uiEtag);
    }
    // Open to anyone with the link, but not to crawlers: the board carries
    // portal listings for personal use and links back to the source (NOTICE.md).
    if (req.method === "GET" && path === "/robots.txt") {
      return send(res, 200, "User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8");
    }
    if (req.method === "GET" && path === "/health") {
      return send(res, 200, JSON.stringify({ ok: true, mode: "hosted" }));
    }

    if (path.startsWith("/api/")) {
      // This endpoint authenticates the Supabase session and workspace itself;
      // all legacy API routes remain protected by the private UK property token.
      if (path !== "/api/saved-search" && path !== "/api/monitor" && path !== "/api/market-intelligence" && !authorized(req)) return send(res, 401, JSON.stringify({ error: "unauthorized" }));
      try {
        return await handleApi(path, req, res, ctx);
      } catch (err) {
        return send(res, 500, JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    }

    if (path === "/mcp") {
      if (!authorized(req)) {
        res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end("unauthorized");
        return;
      }
      return handleMcp(req, res, config, ctx, transports);
    }

    send(res, 404, JSON.stringify({ error: "not found" }));
  });

  httpServer.listen(PORT, () => {
    const lock = isPublic() ? "PUBLIC (open)" : `${allowedTokens().size} token(s)`;
    process.stderr.write(`uk-property-mcp (hosted) on :${PORT} — UI at /, MCP at /mcp — ${lock}\n`);
    // First thing to check on a fresh deploy: did the snapshot ship with the
    // image? Without it every search falls through to a live portal fetch.
    const store = ctx.store;
    if (store?.loaded) {
      process.stderr.write(
        `snapshot: ${store.size} listings across ${store.coveredAreas.join(", ")} (collected ${store.collectedAt})\n`,
      );
    } else {
      process.stderr.write("snapshot: NOT LOADED — data/listings.json missing, every search will go live\n");
    }
  });
}

/** The UI: revalidated by ETag rather than re-sent on every visit. */
function sendUi(res: ServerResponse, ui: string, etag: string): void {
  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    ETag: etag,
  };
  const raw = Buffer.from(ui, "utf8");
  if ((res as ServerResponse & { __gzip?: boolean }).__gzip) {
    const gz = gzipSync(raw);
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    res.writeHead(200, headers);
    res.end(gz);
    return;
  }
  res.writeHead(200, headers);
  res.end(raw);
}

async function handleApi(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ReturnType<typeof createContext>,
): Promise<void> {
  if (path === "/api/ping") return send(res, 200, JSON.stringify({ ok: true, public: isPublic() }));

  const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;

  if (path === "/api/monitor") {
    if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "method_not_allowed" }));
    const expected = process.env.MONITORING_TOKEN ?? "";
    const supplied = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    const a = Buffer.from(expected);
    const b = Buffer.from(supplied);
    const systemAuthorized = Boolean(expected && a.length === b.length && timingSafeEqual(a, b));
    const supabaseUrl = process.env.SUPABASE_URL ?? "";
    const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY ?? "";
    let scopedWorkspaceId = "";
    if (!systemAuthorized) {
      const workspaceId = String(body.workspaceId ?? "");
      if (!supplied || !workspaceId || !supabaseUrl || !publishableKey) {
        return send(res, 401, JSON.stringify({ error: "unauthorized" }));
      }
      const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
        headers: { apikey: publishableKey, Authorization: `Bearer ${supplied}` },
      });
      if (!userResponse.ok) return send(res, 401, JSON.stringify({ error: "Your sign-in has expired. Please sign in again." }));
      const user = await userResponse.json() as { id?: string };
      if (!user.id) return send(res, 401, JSON.stringify({ error: "Could not verify your sign-in." }));
      const memberUrl = new URL(`${supabaseUrl}/rest/v1/workspace_members`);
      memberUrl.search = new URLSearchParams({ select: "workspace_id", workspace_id: `eq.${workspaceId}`, user_id: `eq.${user.id}`, limit: "1" }).toString();
      const memberResponse = await fetch(memberUrl, { headers: { apikey: publishableKey, Authorization: `Bearer ${supplied}`, Accept: "application/json" } });
      if (!memberResponse.ok) return send(res, 403, JSON.stringify({ error: "Could not verify workspace access." }));
      const memberships = await memberResponse.json() as Array<{ workspace_id: string }>;
      if (!memberships.length) return send(res, 403, JSON.stringify({ error: "You do not have access to this workspace." }));
      scopedWorkspaceId = workspaceId;
    }
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
    if (!supabaseUrl || !serviceKey) return send(res, 503, JSON.stringify({ error: "monitoring_not_configured" }));
    const dbHeaders: Record<string, string> = { apikey: serviceKey, "Content-Type": "application/json", Accept: "application/json" };
    // New sb_secret keys are opaque API keys, not JWTs. Sending one as a
    // bearer token makes PostgREST reject the request; the apikey header is
    // sufficient and maps it to service_role. Keep Authorization for legacy
    // JWT-based service_role keys during migration.
    if (!serviceKey.startsWith("sb_secret_")) dbHeaders.Authorization = `Bearer ${serviceKey}`;
    const getRows = async (table: string, params: Record<string,string>) => {
      const u = new URL(`${supabaseUrl}/rest/v1/${table}`);
      u.search = new URLSearchParams(params).toString();
      const response = await fetch(u, { headers: dbHeaders });
      if (!response.ok) throw new Error(`Supabase ${table} read failed (${response.status}): ${(await response.text()).slice(0,500)}`);
      return await response.json() as Array<Record<string, any>>;
    };
    const postRow = async (table: string, row: Record<string,unknown>) => {
      const response = await fetch(`${supabaseUrl}/rest/v1/${table}`, { method:"POST", headers:{...dbHeaders, Prefer:"return=representation"}, body:JSON.stringify(row) });
      if (!response.ok) throw new Error(`Supabase ${table} write failed (${response.status}): ${(await response.text()).slice(0,300)}`);
      return await response.json() as Array<Record<string,any>>;
    };
    const patchRow = async (table: string, params: Record<string,string>, row: Record<string,unknown>) => {
      const u = new URL(`${supabaseUrl}/rest/v1/${table}`);
      u.search = new URLSearchParams(params).toString();
      const response = await fetch(u, { method:"PATCH", headers:{...dbHeaders, Prefer:"return=representation"}, body:JSON.stringify(row) });
      if (!response.ok) throw new Error(`Supabase ${table} update failed (${response.status})`);
      return await response.json() as Array<Record<string,any>>;
    };
    const searchParams: Record<string,string> = {select:"id,workspace_id,name,locations,min_beds,max_beds,min_rent,max_rent,property_types,enabled",enabled:"eq.true",order:"created_at.asc"};
    if (scopedWorkspaceId) searchParams.workspace_id = `eq.${scopedWorkspaceId}`;
    const searches = await getRows("saved_searches", searchParams);
    let searchesRun=0, listingsSeen=0, newListings=0, priceChanges=0, locationsFailed=0;
    const errors: string[] = [];
    for (const saved of searches) {
      searchesRun++;
      const workspaceId=String(saved.workspace_id);
      const locations=(Array.isArray(saved.locations)?saved.locations:[]).slice(0,5);
      const collected=new Map<string,ReturnType<typeof searchRow>>();
      for (const query of locations) {
        try {
          const location=await resolvePortalLocation(ctx.adapters,ctx.enrichment,String(query));
          if(!location){locationsFailed++;continue;}
          const usable=ctx.adapters.filter(a=>location.portalRefs[a.id]);
          const result=await federatedSearch(usable,ctx.enrichment,{
            transactionType:"rent",rentPeriod:"pcm",
            minPrice:typeof saved.min_rent==="number"?saved.min_rent:undefined,
            maxPrice:typeof saved.max_rent==="number"?saved.max_rent:undefined,
            minBedrooms:typeof saved.min_beds==="number"?saved.min_beds:undefined,
            maxBedrooms:typeof saved.max_beds==="number"?saved.max_beds:undefined,
          },location,{maxPerPortal:25,enrichTop:0});
          for(const item of result.results){const row=searchRow(item);if(row.url)collected.set(row.url,row);}
        } catch(error) { locationsFailed++; errors.push(`${String(saved.name)} / ${String(query)}: ${error instanceof Error?error.message:String(error)}`); }
      }
      const allowedTypes=(Array.isArray(saved.property_types)?saved.property_types:[]).map((v:unknown)=>String(v).toLowerCase());
      const filtered=[...collected.values()].filter(row=>{
        if(row.rentPeriod&&row.rentPeriod!=="pcm")return false;
        if(row.bedrooms!=null&&saved.min_beds!=null&&row.bedrooms<Number(saved.min_beds))return false;
        if(row.bedrooms!=null&&saved.max_beds!=null&&row.bedrooms>Number(saved.max_beds))return false;
        if(allowedTypes.length&&!allowedTypes.some((v:string)=>v==="apartment"?row.kind==="flat":v==="house"?["terraced","semi-detached","detached","bungalow"].includes(row.kind??""):v===(row.kind??"")))return false;
        return true;
      });
      for(const row of filtered){
        listingsSeen++;
        try{
          const existing=await getRows("properties",{select:"id,monthly_rent,listing_status",workspace_id:`eq.${workspaceId}`,source_url:`eq.${row.url}`,limit:"1"});
          const rent=Number(row.price);
          if(existing.length){
            const prior=existing[0]!;
            const oldRent=prior.monthly_rent==null?null:Number(prior.monthly_rent);
            await patchRow("properties",{id:`eq.${prior.id}`,workspace_id:`eq.${workspaceId}`},{monthly_rent:rent,last_verified_at:new Date().toISOString(),listing_status:prior.listing_status==="unavailable"||prior.listing_status==="possibly_withdrawn"?"relisted":prior.listing_status});
            if(oldRent!==null&&oldRent!==rent){
              await postRow("pipeline_events",{workspace_id:workspaceId,property_id:prior.id,event_type:"monitor_price_changed",note:`Automated check: monthly rent changed from £${oldRent} to £${rent}. Source: ${row.url}`});
              priceChanges++;
            }
          }else{
            const inserted=await postRow("properties",{workspace_id:workspaceId,source_name:String(row.portal??"unknown"),source_listing_id:String(row.id??row.url),source_url:row.url,address:row.address??"Address not supplied",area:null,postcode:row.address?extractPostcode(row.address)??null:null,property_type:row.kind==="flat"?"apartment":["terraced","semi-detached","detached","bungalow"].includes(row.kind??"")?"house":"other",bedrooms:row.bedrooms??null,monthly_rent:rent,description:row.description??null,image_urls:row.image?[row.image]:[],permission_status:"unconfirmed",pipeline_stage:"discovered",last_verified_at:new Date().toISOString(),listing_status:"active"});
            const propertyId=inserted[0]?.id;
            if(propertyId)await postRow("pipeline_events",{workspace_id:workspaceId,property_id:propertyId,event_type:"monitor_new_listing",note:`Found by saved search “${String(saved.name)}”. Availability and landlord permission are unverified. Source: ${row.url}`});
            newListings++;
          }
        }catch(error){errors.push(`Listing ${row.url}: ${error instanceof Error?error.message:String(error)}`);}
      }
    }
    return send(res,200,JSON.stringify({ok:true,searchesRun,listingsSeen,newListings,priceChanges,locationsFailed,errors:errors.slice(0,20),note:"Absence is not treated as withdrawal because portal results may be incomplete. Reappearing previously withdrawn listings are marked relisted."}));
  }

  if (path === "/api/search") {
    const query = String(body.location ?? "");
    const criteria: SearchCriteria = {
      transactionType: body.transactionType === "rent" ? "rent" : "sale",
      minPrice: num(body.minPrice),
      maxPrice: num(body.maxPrice),
      minBedrooms: num(body.minBedrooms),
      maxBedrooms: num(body.maxBedrooms),
    };

    // Read-through cache: serve instantly from the snapshot, but only when the
    // snapshot actually covers the place asked for. The board pages through the
    // whole match set, so send all of it (bounded, and `total` says what the
    // bound cut) rather than a silent top slice.
    let cached: FederatedListing[] = [];
    if (ctx.store?.loaded) {
      const all = ctx.store.searchAll(query, criteria);
      cached = all;
      if (all.length > 0 && (ctx.store.coversArea(query) || all.length >= CACHE_HIT_FLOOR)) {
        const hits = all.slice(0, MAX_ROWS);
        return send(
          res,
          200,
          JSON.stringify({
            status: "ok",
            source: "cached",
            collectedAt: ctx.store.collectedAt,
            coveredAreas: ctx.store.coveredAreas,
            coverage: hits.length < all.length ? "partial" : "complete",
            total: all.length,
            results: hits.map(searchRow),
          }),
        );
      }
    }

    // Cache miss → pull it live now (via the unblocker on a server), then cache
    // the result so the next identical search is instant. Kept FAST: no inline
    // enrichment (that's what made it slow); a background pass fills last-sold in
    // after, and the base-layer areas already carry it.
    const location = await resolvePortalLocation(ctx.adapters, ctx.enrichment, query);
    if (!location) {
      // No portal could place the query. If the snapshot still matched a few
      // rows, they beat an empty board.
      if (cached.length) {
        return send(
          res,
          200,
          JSON.stringify({
            status: "ok",
            source: "cached",
            collectedAt: ctx.store?.collectedAt,
            coveredAreas: ctx.store?.coveredAreas,
            coverage: "partial",
            total: cached.length,
            results: cached.slice(0, MAX_ROWS).map(searchRow),
          }),
        );
      }
      return send(res, 200, JSON.stringify({ status: "location_not_found" }));
    }
    const usable = ctx.adapters.filter((a) => location.portalRefs[a.id]);
    const result = await federatedSearch(usable, ctx.enrichment, criteria, location, {
      maxPerPortal: num(body.maxPerPortal) ?? 40,
      enrichTop: 0,
    });
    // Fold in any snapshot rows that matched this query. They were too few to
    // answer with on their own, but they are still real homes in this search.
    const seen = new Set(result.results.map((f) => `${f.primary.portal}:${f.primary.portalListingId}`));
    const merged = result.results
      .concat(cached.filter((f) => !seen.has(`${f.primary.portal}:${f.primary.portalListingId}`)))
      .sort((a, b) => a.primary.price - b.primary.price);

    if (ctx.store && result.results.length) {
      ctx.store.add(result.results, query);
      // Fire-and-forget: enrich the freshly cached results so the next search
      // shows last-sold. Never blocks the response.
      void enrichInBackground(ctx, result.results);
    }
    return send(
      res,
      200,
      JSON.stringify({
        status: "ok",
        source: "live",
        location: { label: location.label, centroid: location.centroid },
        coverage: result.coverage,
        sources: result.sources,
        total: merged.length,
        results: merged.slice(0, MAX_ROWS).map(searchRow),
      }),
    );
  }

  if (path === "/api/saved-search") {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    const workspaceId = String(body.workspaceId ?? "");
    const searchId = String(body.searchId ?? "");
    if (!token || !workspaceId || !searchId) return send(res, 400, JSON.stringify({ error: "Missing sign-in or search details." }));
    const supabaseUrl = process.env.SUPABASE_URL ?? "";
    const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY ?? "";
    if (!supabaseUrl || !publishableKey) return send(res, 503, JSON.stringify({ error: "Workspace authentication is not configured." }));
    const headers = { apikey: publishableKey, Authorization: `Bearer ${token}` };
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, { headers });
    if (!authResponse.ok) return send(res, 401, JSON.stringify({ error: "Your sign-in has expired. Please sign in again." }));
    const user = await authResponse.json() as { id?: string };
    if (!user.id) return send(res, 401, JSON.stringify({ error: "Could not verify your sign-in." }));
    const memberUrl = new URL(`${supabaseUrl}/rest/v1/workspace_members`);
    memberUrl.search = new URLSearchParams({ select: "workspace_id", workspace_id: `eq.${workspaceId}`, user_id: `eq.${user.id}`, limit: "1" }).toString();
    const memberResponse = await fetch(memberUrl, { headers: { ...headers, Accept: "application/json" } });
    if (!memberResponse.ok) return send(res, 403, JSON.stringify({ error: "Could not verify workspace access." }));
    const members = await memberResponse.json() as Array<{ workspace_id: string }>;
    if (!members.length) return send(res, 403, JSON.stringify({ error: "You do not have access to this workspace." }));
    const searchUrl = new URL(`${supabaseUrl}/rest/v1/saved_searches`);
    searchUrl.search = new URLSearchParams({ select: "id,name,locations,min_beds,max_beds,min_rent,max_rent,property_types,enabled", id: `eq.${searchId}`, workspace_id: `eq.${workspaceId}`, limit: "1" }).toString();
    const searchResponse = await fetch(searchUrl, { headers: { ...headers, Accept: "application/json" } });
    if (!searchResponse.ok) return send(res, 502, JSON.stringify({ error: "Could not load the saved search." }));
    const searches = await searchResponse.json() as Array<{ id:string; name:string; locations:string[]; min_beds:number|null; max_beds:number|null; min_rent:number|null; max_rent:number|null; property_types:string[]|null; enabled:boolean }>;
    const saved = searches[0];
    if (!saved) return send(res, 404, JSON.stringify({ error: "Saved search not found in this workspace." }));
    if (!saved.enabled) return send(res, 409, JSON.stringify({ error: "This saved search is paused. Enable it before running." }));
    const locations = (saved.locations ?? []).slice(0, 5);
    if (!locations.length) return send(res, 400, JSON.stringify({ error: "Add at least one area to this saved search." }));
    const collected: ReturnType<typeof searchRow>[] = [];
    const sources: Array<{ location:string; portals:unknown }> = [];
    for (const query of locations) {
      const location = await resolvePortalLocation(ctx.adapters, ctx.enrichment, query);
      if (!location) { sources.push({ location: query, portals: "Location not recognised" }); continue; }
      const usable = ctx.adapters.filter((a) => location.portalRefs[a.id]);
      const result = await federatedSearch(usable, ctx.enrichment, {
        transactionType: "rent", rentPeriod: "pcm",
        minPrice: saved.min_rent ?? undefined, maxPrice: saved.max_rent ?? undefined,
        minBedrooms: saved.min_beds ?? undefined, maxBedrooms: saved.max_beds ?? undefined,
      }, location, { maxPerPortal: 25, enrichTop: 0 });
      sources.push({ location: query, portals: result.sources });
      for (const item of result.results) {
        const row = searchRow(item);
        const key = row.url;
        if (!collected.some((existing) => existing.url === key)) collected.push(row);
      }
    }
    const allowedTypes = (saved.property_types ?? []).map((v) => v.toLowerCase());
    const filtered = collected.filter((row) => {
      if (row.rentPeriod && row.rentPeriod !== "pcm") return false;
      if (row.bedrooms != null && saved.min_beds != null && row.bedrooms < saved.min_beds) return false;
      if (row.bedrooms != null && saved.max_beds != null && row.bedrooms > saved.max_beds) return false;
      if (allowedTypes.length && !allowedTypes.some((v) => v === "apartment" ? row.kind === "flat" : v === "house" ? ["terraced","semi-detached","detached","bungalow"].includes(row.kind ?? "") : v === (row.kind ?? ""))) return false;
      return true;
    }).sort((a,b) => a.price-b.price).slice(0,100);

    // Persist every discovered lead automatically in the authenticated workspace.
    // Conflicts are ignored so rerunning a search never creates duplicate records.
    // Permission remains explicitly unconfirmed: a portal advert is not consent
    // for short-let / subletting use.
    let autoSaved = 0;
    const saveErrors: string[] = [];
    for (const row of filtered) {
      // Stable source URL is mandatory; never collapse unrelated listings into a blank portal ID.
      // Production has a workspace/source_url unique index, used as the canonical dedupe key.
      if (!row.url) { saveErrors.push("Listing skipped: source URL missing."); continue; }
      const propertyUrl = new URL(`${supabaseUrl}/rest/v1/properties`);
      propertyUrl.searchParams.set("on_conflict", "workspace_id,source_url");
      const propertyRecord = {
        workspace_id: workspaceId,
        source_name: String(row.portal ?? "unknown"),
        source_listing_id: String(row.id ?? row.url),
        source_url: row.url,
        address: row.address || "Address not supplied",
        area: null,
        postcode: row.address ? extractPostcode(row.address) ?? null : null,
        property_type: row.kind === "flat" ? "apartment" : ["terraced","semi-detached","detached","bungalow"].includes(row.kind ?? "") ? "house" : "other",
        bedrooms: row.bedrooms ?? null,
        monthly_rent: row.rentPeriod === "pw" ? Number(row.price) * 52 / 12 : Number(row.price),
        description: row.description ?? null,
        image_urls: row.image ? [row.image] : [],
        permission_status: "unconfirmed",
        pipeline_stage: "discovered",
        listing_status: "active",
        last_verified_at: new Date().toISOString(),
      };
      const saveResponse = await fetch(propertyUrl, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" },
        body: JSON.stringify(propertyRecord),
      });
      if (saveResponse.ok) {
        const savedRows = await saveResponse.json() as unknown[];
        autoSaved += savedRows.length;
      } else {
        saveErrors.push(`${row.url}: ${(await saveResponse.text()).slice(0,180)}`);
      }
    }
    return send(res, 200, JSON.stringify({
      status: "ok", searchName: saved.name, locations, count: filtered.length,
      autoSaved, alreadyInWorkspace: filtered.length - autoSaved - saveErrors.length,
      saveErrors: saveErrors.slice(0,5), results: filtered, sources,
      note: "New listings are saved automatically. All portal leads remain permission_unconfirmed until written short-let permission is independently verified."
    }));
  }


  if (path === "/api/market-intelligence") {
    if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "method_not_allowed" }));
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    const workspaceId = String(body.workspaceId ?? "");
    const propertyId = String(body.propertyId ?? "");
    if (!token || !workspaceId || !propertyId) return send(res, 400, JSON.stringify({ error: "Missing sign-in, workspace or property details." }));
    const supabaseUrl = process.env.SUPABASE_URL ?? "";
    const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY ?? "";
    const pmiKey = process.env.PMI_API_KEY ?? "";
    if (!supabaseUrl || !publishableKey) return send(res, 503, JSON.stringify({ error: "Workspace authentication is not configured." }));
    if (!pmiKey) return send(res, 503, JSON.stringify({ error: "PMI market data is not configured on the server." }));
    const userHeaders = { apikey: publishableKey, Authorization: `Bearer ${token}`, Accept: "application/json" };
    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: userHeaders });
    if (!authResponse.ok) return send(res, 401, JSON.stringify({ error: "Your sign-in has expired. Please sign in again." }));
    const user = await authResponse.json() as { id?: string };
    if (!user.id) return send(res, 401, JSON.stringify({ error: "Could not verify your sign-in." }));
    const memberUrl = new URL(`${supabaseUrl}/rest/v1/workspace_members`);
    memberUrl.search = new URLSearchParams({ select: "workspace_id", workspace_id: `eq.${workspaceId}`, user_id: `eq.${user.id}`, limit: "1" }).toString();
    const memberResponse = await fetch(memberUrl, { headers: userHeaders });
    if (!memberResponse.ok) return send(res, 403, JSON.stringify({ error: "Could not verify workspace access." }));
    const members = await memberResponse.json() as Array<{ workspace_id: string }>;
    if (!members.length) return send(res, 403, JSON.stringify({ error: "You do not have access to this workspace." }));
    const propertyUrl = new URL(`${supabaseUrl}/rest/v1/properties`);
    propertyUrl.search = new URLSearchParams({ select: "id,address,area,postcode,bedrooms,property_type,workspace_id", id: `eq.${propertyId}`, workspace_id: `eq.${workspaceId}`, limit: "1" }).toString();
    const propertyResponse = await fetch(propertyUrl, { headers: userHeaders });
    if (!propertyResponse.ok) return send(res, 502, JSON.stringify({ error: "Could not load the property for market research." }));
    const properties = await propertyResponse.json() as Array<{id:string;address:string;area:string|null;postcode:string|null;bedrooms:number|null;property_type:string|null;workspace_id:string}>;
    const property = properties[0];
    if (!property) return send(res, 404, JSON.stringify({ error: "Property not found in this workspace." }));
    if (!Number.isInteger(property.bedrooms) || Number(property.bedrooms) < 1) return send(res, 400, JSON.stringify({ error: "Add the verified bedroom count before requesting an STR estimate." }));
    const pmiHeaders = { Authorization: `Bearer ${pmiKey}`, Accept: "application/json", "Content-Type": "application/json" };
    const pmiGet = async (path: string, params: Record<string,string>) => {
      const u = new URL(`https://api.propertymarketintel.com/v1${path}`);
      u.search = new URLSearchParams(params).toString();
      const response = await fetch(u, { headers: pmiHeaders });
      const raw = await response.text();
      if (!response.ok) throw new Error(`PMI ${path} failed (${response.status}): ${raw.slice(0,350)}`);
      return JSON.parse(raw) as Record<string, any>;
    };
    const pmiPost = async (path: string, payload: Record<string,unknown>) => {
      const response = await fetch(`https://api.propertymarketintel.com/v1${path}`, { method:"POST", headers:pmiHeaders, body:JSON.stringify(payload) });
      const raw = await response.text();
      if (!response.ok) throw new Error(`PMI ${path} failed (${response.status}): ${raw.slice(0,350)}`);
      return JSON.parse(raw) as Record<string, any>;
    };
    try {
      const addressQuery = [property.address, property.postcode, property.area].filter(Boolean).join(", ");
      const addressOnly = String(property.address || "").trim();
      const postcodeInput = String(property.postcode || "").trim().toUpperCase();
      const addressResult = await pmiGet("/addresses/search", { q: addressQuery, limit: "5" });
      type AddressCandidate = {uprn:string|number;address:string;postcode:string;score:number;latitude?:number;longitude?:number};
      let matches = Array.isArray(addressResult.results) ? addressResult.results as AddressCandidate[] : [];
      // Search is useful for broad typeahead. When it returns nothing and we
      // have a postcode, use PMI's dedicated postcode-filtered matcher, which
      // returns one match plus alternatives for messy CRM/listing addresses.
      if (!matches.length && postcodeInput && addressOnly) {
        const matchResult = await pmiPost("/addresses/match", { address:addressOnly, postcode:postcodeInput });
        const exact = matchResult.match as Record<string,any> | undefined;
        const alternatives = Array.isArray(matchResult.alternatives) ? matchResult.alternatives as Array<Record<string,any>> : [];
        const normalise = (item:Record<string,any>):AddressCandidate => ({
          uprn:item.uprn, address:String(item.address || ""), postcode:String(item.postcode || postcodeInput),
          score:Number(item.confidence ?? item.score ?? 0), latitude:item.latitude, longitude:item.longitude
        });
        matches = [...(exact ? [normalise(exact)] : []), ...alternatives.map(normalise)]
          .filter(item => item.uprn !== undefined && item.address);
      }
      const requestedUprn = String(body.confirmUprn ?? "").trim();
      const candidates = matches.slice(0, 5);
      // Never buy a paid estimate from the first fuzzy match. Require an explicit
      // user choice, then verify that the chosen UPRN is still in PMI's live result.
      if (!requestedUprn) {
        return send(res, 200, JSON.stringify({
          ok:false, needsAddressReview:true, addressQuery, candidates,
          message: candidates.length
            ? "Choose the exact address below. No paid property estimate has been purchased."
            : "PMI found no address candidates. Add a full flat or building address and postcode, then search again. No paid estimate has been purchased."
        }));
      }
      const match = candidates.find(candidate => String(candidate.uprn) === requestedUprn);
      if (!match) {
        return send(res, 409, JSON.stringify({ error:"That address choice is no longer in the current PMI results. Search again and select a current match." }));
      }
      const postcode = match.postcode || property.postcode;
      const outcode = String(postcode ?? "").trim().toUpperCase().split(/\s+/)[0];
      if (!outcode) return send(res, 422, JSON.stringify({ error:"PMI resolved the property but did not return a usable postcode for market research." }));
      // Persist the provider-confirmed postal address before any paid estimate.
      // If the workspace update fails, stop here so no estimate credits are spent.
      const propertyUpdate = await fetch(propertyUrl, {
        method:"PATCH",
        headers:{...userHeaders,"Content-Type":"application/json",Prefer:"return=minimal"},
        body:JSON.stringify({address:match.address,postcode,area:property.area || null})
      });
      if (!propertyUpdate.ok) {
        const detail=(await propertyUpdate.text()).slice(0,300);
        return send(res,502,JSON.stringify({error:`The verified address could not be saved, so no paid estimate was requested: ${detail}`}));
      }
      const market = await pmiGet("/str/market", { outcode, bedrooms:String(property.bedrooms), include:"summary,historical,supply,ratings,by_bedrooms,by_listing_type,by_price_tier,demand,grade" });
      const estimate = await pmiPost("/valuations/str-estimate", {
        uprn:String(match.uprn), bedrooms:Number(property.bedrooms),
        property_type:property.property_type === "house" ? "house" : "apartment",
        finish_quality:"average", include_comparables:true
      });
      const snapshot = {
        workspace_id:workspaceId, property_id:property.id, provider:"property_market_intel",
        query_address:addressQuery, resolved_address:match.address, uprn:String(match.uprn),
        postcode, bedrooms:Number(property.bedrooms), market_data:market,
        property_estimate:estimate, retrieved_at:new Date().toISOString(), created_by:user.id
      };
      const saveResponse = await fetch(`${supabaseUrl}/rest/v1/market_data_snapshots`, {
        method:"POST", headers:{...userHeaders,"Content-Type":"application/json",Prefer:"return=minimal"},
        body:JSON.stringify(snapshot)
      });
      if (!saveResponse.ok) {
        const detail=(await saveResponse.text()).slice(0,350);
        return send(res, 502, JSON.stringify({ error:`PMI research completed, but saving the evidence failed: ${detail}`, research: { market, estimate, resolvedAddress:match.address, postcode, uprn:String(match.uprn) } }));
      }
      return send(res,200,JSON.stringify({ok:true,provider:"Property Market Intel",resolvedAddress:match.address,postcode,outcode,bedrooms:Number(property.bedrooms),market,estimate,retrievedAt:snapshot.retrieved_at,creditsEstimate:54,creditNote:"Estimated 1 address lookup + 3 market analysis + 50 property-level estimate credits."}));
    } catch (error) {
      const message=error instanceof Error?error.message:String(error);
      return send(res,502,JSON.stringify({error:message.includes("PMI")?message:"Market research provider request failed. Check PMI account access and try again."}));
    }
  }

  if (path === "/api/intelligence") {
    const address = body.address ? String(body.address) : undefined;
    const postcode =
      (body.postcode ? String(body.postcode) : undefined) ?? (address ? extractPostcode(address) : undefined);
    const intel = await ctx.enrichment.propertyIntelligence({
      postcode,
      address,
      paon: address ? extractPaon(address) : undefined,
    });
    return send(res, 200, JSON.stringify(intel));
  }

  send(res, 404, JSON.stringify({ error: "unknown api" }));
}

async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  config: ReturnType<typeof loadConfig>,
  ctx: ReturnType<typeof createContext>,
  transports: Map<string, StreamableHTTPServerTransport>,
): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  let transport = sessionId ? transports.get(sessionId) : undefined;
  const body = await readJson(req);

  if (!transport) {
    if (!isInitializeRequest(body)) {
      res.writeHead(400).end("missing or unknown mcp-session-id");
      return;
    }
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        transports.set(id, transport!);
      },
    });
    transport.onclose = () => {
      if (transport!.sessionId) transports.delete(transport!.sessionId);
    };
    const server = buildServer(config, { ctx, chatgptAliases: true });
    await server.connect(transport);
  }

  await transport.handleRequest(req, res, body);
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(undefined);
      }
    });
    req.on("error", reject);
  });
}

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Enrich freshly cached live results with last-sold data, in the background.
 * Mutates the (by-reference) stored listings so the next search shows it.
 * Never awaited by a request; failures are swallowed.
 */
async function enrichInBackground(ctx: ReturnType<typeof createContext>, results: FederatedListing[]): Promise<void> {
  for (const fed of results.slice(0, 40)) {
    try {
      const p = fed.primary;
      const postcode = p.postcode ?? extractPostcode(p.address);
      if (!postcode) continue;
      const sold = await ctx.enrichment.soldHistory(postcode);
      if (sold.length) fed.property = { transactions: sold.slice(0, 3), attributes: {} };
    } catch {
      /* best-effort */
    }
  }
}

/** Map a federated/stored listing to the compact row the UI renders. */
function searchRow(f: FederatedListing) {
  return {
    portal: f.primary.portal,
    id: f.primary.portalListingId,
    price: f.primary.price,
    rentPeriod: f.primary.rentPeriod,
    bedrooms: f.primary.bedrooms,
    bathrooms: f.primary.bathrooms,
    kind: f.primary.propertyKind,
    address: f.primary.address,
    url: f.primary.url,
    image: f.primary.imageUrls[0],
    description: [
      f.primary.description,
      f.primary.agent ? "Portal-listed agent (not necessarily the landlord): " + f.primary.agent.name + (f.primary.agent.branch ? " · " + f.primary.agent.branch : "") + (f.primary.agent.phone ? " · " + f.primary.agent.phone : "") : undefined,
    ].filter(Boolean).join("\n\n") || undefined,
    agent: f.primary.agent,
    seenOn: f.portalListings.map((p) => ({ portal: p.portal, price: p.price, url: p.url })),
    pricePerSqft: f.pricePerSqft,
    floorAreaSqm: f.primary.floorAreaSqm ?? f.property?.attributes?.epc?.floorAreaSqm,
    epcRating: f.property?.attributes?.epc?.currentRating,
    lastSale: saleFor(f.primary.address, f.property?.transactions),
  };
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
