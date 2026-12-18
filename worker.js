import { DurableObject } from "cloudflare:workers";

// Only the backend sees Google access/refresh tokens. The browser has an opaque session cookie.
const SESSION = "__Host-drive-session";
const STATE = "__Host-drive-oauth";
const SESSION_MS = 180 * 24 * 60 * 60 * 1000;
const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const COOKIE_FLAGS = "; Path=/; Secure; HttpOnly; SameSite=Lax";
const noCache = {"Cache-Control":"no-store", "Pragma":"no-cache", "X-Content-Type-Options":"nosniff", "Referrer-Policy":"no-referrer"};
const json = (body, status=200, extra={}) => new Response(JSON.stringify(body), {status, headers:{"Content-Type":"application/json; charset=utf-8", ...noCache, ...extra}});
const cookie = (key, value, maxAge) => key + "=" + value + COOKIE_FLAGS + "; Max-Age=" + maxAge;
function getCookie(request, name) {
  return request.headers.get("Cookie")?.split(";").map(s=>s.trim()).find(s=>s.startsWith(name+"="))?.slice(name.length+1) || "";
}
function b64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
function random() { return b64(crypto.getRandomValues(new Uint8Array(32))); }
function validSession(s) { return /^[A-Za-z0-9_-]{43}$/.test(s); }
const enc = new TextEncoder();
const challenge = async (value) => b64(await crypto.subtle.digest("SHA-256", enc.encode(value)));
function redirect(url, cookies=[]) {
  const h = new Headers({...noCache, Location:url});
  for (const c of cookies) h.append("Set-Cookie", c);
  return new Response(null,{status:303,headers:h});
}
const expired = (name) => cookie(name,"",0);
const asObject = (env,sid) => env.SESSIONS.get(env.SESSIONS.idFromName(sid));
async function tokenRequest(env,params) {
  const r = await fetch(TOKEN_URL,{
    method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,...params}),
    redirect:"error"
  });
  const result = await r.json().catch(()=>({}));
  return {ok:r.ok, ...result};
}
function allowedDrive(path,method) {
  if (method === "GET") return /^\/drive\/v3\/files(?:\/[A-Za-z0-9_-]+)?$/.test(path);
  if (method === "POST") return path === "/upload/drive/v3/files";
  if (method === "PATCH") return /^\/upload\/drive\/v3\/files\/[A-Za-z0-9_-]+$/.test(path);
  return false;
}
function safeRequest(req,origin) {
  // Custom header prevents cross-origin browser requests; reject mismatching origins.
  const source = req.headers.get("Origin"), site = req.headers.get("Sec-Fetch-Site");
  return req.headers.get("X-App-Request")==="1" && (!source || source===origin) && (!site || site==="same-origin");
}
function failedLogin(env) {
  return redirect(env.APP_ORIGIN+"/?auth_error=1",[expired(STATE)]);
}
export default {
  async fetch(req,env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/auth/")) return env.ASSETS.fetch(req);
    if (url.origin !== env.APP_ORIGIN || !env.GOOGLE_CLIENT_SECRET) return json({error:"NOT_CONFIGURED"},503);
    try {
      if (url.pathname === "/auth/login" && req.method==="GET") {
        const s = random(), verifier = random();
        const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        auth.search = new URLSearchParams({
          client_id:env.GOOGLE_CLIENT_ID, redirect_uri:env.APP_ORIGIN+"/auth/callback",
          response_type:"code", scope:"openid email "+SCOPE, access_type:"offline",
          prompt:"consent select_account", state:s, code_challenge:await challenge(verifier),
          code_challenge_method:"S256"
        });
        return redirect(auth.toString(),[cookie(STATE,s+"."+verifier+"."+Date.now(),600)]);
      }
      if (url.pathname === "/auth/callback" && req.method==="GET") {
        const [s,verifier,ts] = getCookie(req,STATE).split(".");
        const state = url.searchParams.get("state"), code = url.searchParams.get("code");
        if (!validSession(s||"") || !validSession(verifier||"") || state!==s || !code ||
            !Number.isFinite(Number(ts)) || Date.now()-Number(ts)>600000 || Number(ts)>Date.now() || url.searchParams.has("error")) return failedLogin(env);
        const t = await tokenRequest(env,{code,code_verifier:verifier,grant_type:"authorization_code",redirect_uri:env.APP_ORIGIN+"/auth/callback"});
        if (!t.ok || !t.refresh_token || !t.access_token || !String(t.scope||"").split(/\s+/).includes(SCOPE)) return failedLogin(env);
        const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo",{
          headers:{Authorization:"Bearer "+t.access_token},redirect:"error"
        });
        if (!info.ok) return failedLogin(env);
        const who = await info.json();
        if (!who.sub || !who.email || !who.email_verified) return failedLogin(env);
        const sid = random();
        const r = await asObject(env,sid).fetch("https://session.internal/init",{
          method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({refresh:t.refresh_token,access:t.access_token,accessExpiry:Date.now()+Number(t.expires_in||3600)*1000,
            email:String(who.email).replace(/[<>&"']/g,""),expiry:Date.now()+SESSION_MS})
        });
        if (!r.ok) return failedLogin(env);
        // Replace the previous local session, not the Google grant on other devices.
        const old = getCookie(req,SESSION);
        if (validSession(old)) await asObject(env,old).fetch("https://session.internal/logout",{method:"POST"}).catch(()=>{});
        return redirect(env.APP_ORIGIN+"/?auth_connected=1",[expired(STATE),cookie(SESSION,sid,SESSION_MS/1000)]);
      }
      if (!safeRequest(req,env.APP_ORIGIN)) return json({error:"FORBIDDEN"},403);
      const sid = getCookie(req,SESSION);
      if (!validSession(sid)) return json({error:"NO_SESSION"},401);
      const stub = asObject(env,sid);
      if (url.pathname==="/auth/session" && req.method==="POST") {
        const r = await stub.fetch("https://session.internal/status",{method:"POST"});
        const h = new Headers(r.headers);
        if (r.ok) h.append("Set-Cookie",cookie(SESSION,sid,SESSION_MS/1000));
        else if(r.status===401) h.append("Set-Cookie",expired(SESSION));
        return new Response(r.body,{status:r.status,headers:h});
      }
      if (url.pathname==="/auth/logout" && req.method==="POST") {
        const r = await stub.fetch("https://session.internal/logout",{method:"POST"});
        if (!r.ok) return json({error:"UNAVAILABLE"},503);
        return json({ok:true},200,{"Set-Cookie":expired(SESSION)});
      }
      if (url.pathname.startsWith("/auth/drive/")) {
        const target = url.pathname.slice("/auth/drive".length);
        if (!allowedDrive(target,req.method)) return json({error:"FORBIDDEN"},403);
        const headers = new Headers();
        if (req.headers.has("Content-Type")) headers.set("Content-Type",req.headers.get("Content-Type"));
        const body = req.method==="GET" ? undefined : await req.arrayBuffer();
        if (body && body.byteLength>20*1024*1024) return json({error:"PAYLOAD_TOO_LARGE"},413);
        const r = await stub.fetch("https://session.internal"+target+url.search,{method:req.method,headers,body});
        const h = new Headers({...noCache});
        if(r.headers.has("Content-Type")) h.set("Content-Type",r.headers.get("Content-Type"));
        if(r.status===401) h.append("Set-Cookie",expired(SESSION));
        return new Response(r.body,{status:r.status,headers:h});
      }
      return json({error:"NOT_FOUND"},404);
    } catch {
      // Do not leak OAuth credentials or Google response bodies in logs/errors.
      if(url.pathname==="/auth/callback") return failedLogin(env);
      return json({error:"TEMPORARILY_UNAVAILABLE"},503);
    }
  }
};
export class DriveSession extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.sessionStorage=ctx.storage; this.sessionEnv=env; this.queue=Promise.resolve();
  }
  async store(session) {
    await this.sessionStorage.put("session",session);
    await this.sessionStorage.setAlarm(session.expiry);
  }
  async clear() { await this.sessionStorage.deleteAll(); await this.sessionStorage.deleteAlarm(); }
  async alarm() {
    const s = await this.sessionStorage.get("session");
    if (s && s.expiry > Date.now()) await this.sessionStorage.setAlarm(s.expiry);
    else await this.clear();
  }
  async obtain(force=false) {
    const s = await this.sessionStorage.get("session");
    if(!s || s.expiry<=Date.now()) { await this.clear(); return null; }
    if(!force && s.access && s.accessExpiry>Date.now()+60000) return s;
    const t = await tokenRequest(this.sessionEnv,{grant_type:"refresh_token",refresh_token:s.refresh});
    if(!t.ok) {
      if(t.error==="invalid_grant") { await this.clear(); return null; }
      throw new Error("REFRESH_UNAVAILABLE");
    }
    if(!t.access_token) throw new Error("REFRESH_UNAVAILABLE");
    s.access=t.access_token; s.accessExpiry=Date.now()+Number(t.expires_in||3600)*1000;
    if(t.refresh_token) s.refresh=t.refresh_token;
    await this.store(s);
    return s;
  }
  async handle(req) {
    const url=new URL(req.url);
    if(url.pathname==="/init" && req.method==="POST") { await this.store(await req.json()); return json({ok:true}); }
    if(url.pathname==="/logout" && req.method==="POST") { await this.clear(); return json({ok:true}); }
    const s=await this.obtain();
    if(!s) return json({error:"NO_SESSION"},401);
    if(url.pathname==="/status" && req.method==="POST") {
      // Rolling session expiry; no new Google consent needed.
      s.expiry=Date.now()+SESSION_MS; await this.store(s);
      return json({connected:true,email:s.email});
    }
    if(!allowedDrive(url.pathname,req.method)) return json({error:"FORBIDDEN"},403);
    const body=req.method==="GET"?undefined:await req.arrayBuffer();
    const call=(session)=>{
      const h=new Headers({Authorization:"Bearer "+session.access});
      if(req.headers.has("Content-Type")) h.set("Content-Type",req.headers.get("Content-Type"));
      return fetch("https://www.googleapis.com"+url.pathname+url.search,{method:req.method,headers:h,body,redirect:"error"});
    };
    let r=await call(s);
    if(r.status===401) {
      const fresh=await this.obtain(true);
      if(!fresh) return json({error:"NO_SESSION"},401);
      r=await call(fresh);
      if(r.status===401) { await this.clear(); return json({error:"NO_SESSION"},401); }
    }
    return r;
  }
  fetch(req) {
    const task=this.queue.then(()=>this.handle(req));
    this.queue=task.catch(()=>{});
    return task.catch(()=>json({error:"TEMPORARILY_UNAVAILABLE"},503));
  }
}
