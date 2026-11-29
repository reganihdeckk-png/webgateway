export interface Env {
  DB: D1Database;
  APP_NAME?: string;
  APP_ENV?: string;
  ALLOWED_ORIGIN?: string;
  SESSION_TTL_SECONDS?: string;
  PREMKU_BASE_URL?: string;
  PREMKU_API_KEY?: string;
  PREMKU_API_SECRET?: string;
  PREMKU_AUTH_MODE?: string;
}

type UserRow = { id:string; name:string; email:string; role:string; password_hash?:string; is_active:number };
const json = (data: unknown, status = 200, extra: HeadersInit = {}): Response => {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "same-origin");
  return new Response(JSON.stringify(data), { status, headers });
};
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const encoder = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const unb64 = (value: string) => Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-value.length%4)%4)), c=>c.charCodeAt(0));
async function digest(value: string): Promise<string> {
  return b64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
async function passwordHash(password: string, salt = b64(crypto.getRandomValues(new Uint8Array(16)))): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({name:"PBKDF2",salt:unb64(salt),iterations:310000,hash:"SHA-256"},key,256);
  return "pbkdf2$310000$"+salt+"$"+b64(new Uint8Array(bits));
}
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, rounds, salt, expected] = stored.split("$");
  if (scheme !== "pbkdf2" || rounds !== "310000" || !salt || !expected) return false;
  const actual = await passwordHash(password,salt);
  return actual === stored;
}
function cookie(request: Request, name: string, value: string, maxAge: number): string {
  const secure = new URL(request.url).protocol === "https:";
  const sameSite = secure ? "None; Secure" : "Lax";
  return name+"="+value+"; HttpOnly; Path=/; SameSite="+sameSite+"; Max-Age="+maxAge;
}
function clearCookie(request: Request): string { return cookie(request,"glassy_session","",0); }
function sessionFrom(request: Request): string | null {
  const raw=request.headers.get("Cookie") ?? "";
  const part=raw.split(";").map(x=>x.trim()).find(x=>x.startsWith("glassy_session="));
  return part ? decodeURIComponent(part.slice("glassy_session=".length)) : null;
}
async function getUser(request: Request, env: Env): Promise<UserRow | null> {
  const token=sessionFrom(request);
  if (!token) return null;
  const tokenHash=await digest(token);
  const row=await env.DB.prepare("SELECT u.id,u.name,u.email,u.role,u.is_active FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id_hash=? AND s.expires_at>datetime('now') AND u.is_active=1").bind(tokenHash).first<UserRow>();
  return row ?? null;
}
function originAllowed(request: Request, env: Env): boolean {
  const origin=request.headers.get("Origin");
  if (!origin) return true;
  return Boolean(env.ALLOWED_ORIGIN && origin === env.ALLOWED_ORIGIN);
}
async function bodyObject(request: Request): Promise<Record<string,unknown> | null> {
  const type=request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return null;
  const length=Number(request.headers.get("content-length") ?? 0);
  if (length>12000) return null;
  try { const value=await request.json(); return value && typeof value==="object" && !Array.isArray(value) ? value as Record<string,unknown> : null; }
  catch { return null; }
}
async function limited(env: Env, key: string): Promise<boolean> {
  const now=Math.floor(Date.now()/1000);
  const row=await env.DB.prepare("SELECT attempts,window_started_at,blocked_until FROM auth_rate_limits WHERE bucket=?").bind(key).first<{attempts:number;window_started_at:number;blocked_until:number|null}>();
  if (row?.blocked_until && row.blocked_until>now) return true;
  if (!row || now-row.window_started_at>=900) {
    await env.DB.prepare("INSERT INTO auth_rate_limits(bucket,attempts,window_started_at,blocked_until) VALUES(?,0,?,NULL) ON CONFLICT(bucket) DO UPDATE SET attempts=0,window_started_at=excluded.window_started_at,blocked_until=NULL").bind(key,now).run();
    return false;
  }
  return row.attempts>=8;
}
async function recordFailure(env: Env,key: string): Promise<void> {
  const now=Math.floor(Date.now()/1000);
  await env.DB.prepare("INSERT INTO auth_rate_limits(bucket,attempts,window_started_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1,blocked_until=CASE WHEN attempts+1>=8 THEN ? ELSE blocked_until END").bind(key,now,now+900).run();
}
function validEmail(email:string):boolean { return email.length<=254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url=new URL(request.url);
    if (request.method==="OPTIONS") {
      const origin=request.headers.get("Origin");
      if (!origin || !env.ALLOWED_ORIGIN || origin!==env.ALLOWED_ORIGIN) return new Response(null,{status:403});
      return new Response(null,{status:204,headers:{
        "access-control-allow-origin":origin,
        "access-control-allow-methods":"GET, POST, OPTIONS",
        "access-control-allow-headers":"Content-Type, Idempotency-Key",
        "access-control-allow-credentials":"true",
        "access-control-max-age":"600",
        "vary":"Origin"
      }});
    }
    if (["POST","PUT","PATCH","DELETE"].includes(request.method) && !originAllowed(request,env)) return json({success:false,message:"Origin not allowed"},403);
    let response:Response;
    try {
      if (url.pathname==="/api/health" && request.method==="GET") {
        response=json({success:true,app:env.APP_NAME??"GLASSY STORE",status:"ok",supplier:"not_configured_until_official_auth_is_verified"});
      } else if (url.pathname==="/api/auth/register" && request.method==="POST") {
        const input=await bodyObject(request);
        const name=typeof input?.name==="string"?input.name.trim():"";
        const email=typeof input?.email==="string"?input.email.trim().toLowerCase():"";
        const password=typeof input?.password==="string"?input.password:"";
        if (!input || name.length<2 || name.length>80 || !validEmail(email) || password.length<10 || password.length>128) {
          response=json({success:false,message:"Periksa nama, email, dan kata sandi (minimal 10 karakter)."},400);
        } else {
          const bucket="register:"+await digest(email);
          if (await limited(env,bucket)) response=json({success:false,message:"Terlalu banyak percobaan. Coba lagi nanti."},429);
          else {
            const exists=await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first();
            if (exists) { await recordFailure(env,bucket); response=json({success:false,message:"Email sudah terdaftar."},409); }
            else {
              const id=crypto.randomUUID(), hash=await passwordHash(password);
              await env.DB.batch([
                env.DB.prepare("INSERT INTO users(id,name,email,password_hash,role) VALUES(?,?,?,?,'member')").bind(id,name,email,hash),
                env.DB.prepare("INSERT INTO baypay_wallet_accounts(id,user_id,account_type) VALUES(? ,?,'user_wallet')").bind(crypto.randomUUID(),id)
              ]);
              response=json({success:true,message:"Akun berhasil dibuat. Verifikasi email perlu diaktifkan sebelum penggunaan produksi.",data:{id,name,email,role:"member"}},201);
            }
          }
        }
      } else if (url.pathname==="/api/auth/login" && request.method==="POST") {
        const input=await bodyObject(request);
        const email=typeof input?.email==="string"?input.email.trim().toLowerCase():"";
        const password=typeof input?.password==="string"?input.password:"";
        if (!input || !validEmail(email) || password.length>128 || !password) response=json({success:false,message:"Email atau kata sandi tidak valid."},400);
        else {
          const bucket="login:"+await digest(email);
          if (await limited(env,bucket)) response=json({success:false,message:"Terlalu banyak percobaan. Coba lagi dalam 15 menit."},429);
          else {
            const user=await env.DB.prepare("SELECT id,name,email,role,password_hash,is_active FROM users WHERE email=?").bind(email).first<UserRow>();
            const valid=Boolean(user?.is_active===1 && user.password_hash && await verifyPassword(password,user.password_hash));
            if (!valid || !user) { await recordFailure(env,bucket); response=json({success:false,message:"Email atau kata sandi salah."},401); }
            else {
              await env.DB.prepare("DELETE FROM sessions WHERE user_id=? OR expires_at<=datetime('now')").bind(user.id).run();
              const token=b64(crypto.getRandomValues(new Uint8Array(32)));
              const ttl=Math.max(900,Math.min(2592000,Number(env.SESSION_TTL_SECONDS??604800)));
              await env.DB.prepare("INSERT INTO sessions(id_hash,user_id,expires_at) VALUES(?,?,datetime('now',?))").bind(await digest(token),user.id,"+"+ttl+" seconds").run();
              response=json({success:true,data:{id:user.id,name:user.name,email:user.email,role:user.role}},200,{"set-cookie":cookie(request,"glassy_session",token,ttl)});
            }
          }
        }
      } else if (url.pathname==="/api/auth/me" && request.method==="GET") {
        const user=await getUser(request,env);
        response=user?json({success:true,data:{id:user.id,name:user.name,email:user.email,role:user.role}}):json({success:false,message:"Unauthorized"},401);
      } else if (url.pathname==="/api/auth/logout" && request.method==="POST") {
        const token=sessionFrom(request);
        if (token) await env.DB.prepare("DELETE FROM sessions WHERE id_hash=?").bind(await digest(token)).run();
        response=json({success:true},200,{"set-cookie":clearCookie(request)});
      } else if (url.pathname==="/api/wallet/balance" && request.method==="GET") {
        const user=await getUser(request,env);
        if(!user) response=json({success:false,message:"Unauthorized"},401);
        else {
          const account=await env.DB.prepare("SELECT balance_minor,currency,is_active FROM baypay_wallet_accounts WHERE user_id=? AND account_type='user_wallet'").bind(user.id).first<{balance_minor:number;currency:string;is_active:number}>();
          response=account?json({success:true,data:{balance_minor:account.balance_minor,currency:account.currency,is_active:account.is_active===1}}):json({success:false,message:"Wallet not found"},404);
        }
      } else if (url.pathname==="/api/wallet/transactions" && request.method==="GET") {
        const user=await getUser(request,env);
        if(!user) response=json({success:false,message:"Unauthorized"},401);
        else {
          const page=Math.max(1,Math.min(1000,Number(url.searchParams.get("page")??1)||1));
          const limit=Math.max(1,Math.min(50,Number(url.searchParams.get("limit")??20)||20));
          const rows=await env.DB.prepare("SELECT t.id,t.transaction_type,t.amount_minor,t.currency,t.status,t.description,t.created_at,e.amount_minor AS entry_amount_minor FROM baypay_ledger_transactions t JOIN baypay_ledger_entries e ON e.transaction_id=t.id JOIN baypay_wallet_accounts a ON a.id=e.account_id WHERE a.user_id=? AND t.status='completed' ORDER BY t.created_at DESC,t.id DESC LIMIT ? OFFSET ?").bind(user.id,limit,(page-1)*limit).all();
          response=json({success:true,data:rows.results,pagination:{page,limit}});
        }
      } else if (url.pathname==="/api/wallet/transfers" && request.method==="POST") {
        const user=await getUser(request,env);
        if(!user) response=json({success:false,message:"Unauthorized"},401);
        else {
          const input=await bodyObject(request);
          const recipientEmail=typeof input?.recipient_email==="string"?input.recipient_email.trim().toLowerCase():"";
          const amount=Number(input?.amount_minor);
          const password=typeof input?.password==="string"?input.password:"";
          const note=typeof input?.note==="string"?input.note.trim().slice(0,200):"";
          const clientKey=request.headers.get("Idempotency-Key")??"";
          const transferBucket="transfer:"+await digest(user.id);
          if(!validEmail(recipientEmail)||!Number.isSafeInteger(amount)||amount<1000||amount>50000000||password.length<10||password.length>128||!/^[A-Za-z0-9._:-]{8,128}$/.test(clientKey)) {
            response=json({success:false,message:"Email penerima, jumlah transfer, kata sandi konfirmasi, atau Idempotency-Key tidak valid."},400);
          } else if(await limited(env,transferBucket)) {
            response=json({success:false,message:"Terlalu banyak percobaan konfirmasi. Coba lagi dalam 15 menit."},429);
          } else {
            const credential=await env.DB.prepare("SELECT password_hash FROM users WHERE id=? AND is_active=1").bind(user.id).first<{password_hash:string}>();
            if(!credential||!await verifyPassword(password,credential.password_hash)) {
              await recordFailure(env,transferBucket);
              response=json({success:false,message:"Kata sandi konfirmasi salah."},403);
            } else {
              await env.DB.prepare("DELETE FROM auth_rate_limits WHERE bucket=?").bind(transferBucket).run();
            const recipient=await env.DB.prepare("SELECT id,email FROM users WHERE email=? AND is_active=1").bind(recipientEmail).first<{id:string;email:string}>();
            if(!recipient) response=json({success:false,message:"Pengguna penerima tidak ditemukan."},404);
            else if(recipient.id===user.id) response=json({success:false,message:"Tidak dapat transfer ke akun sendiri."},400);
            else {
              const idempotencyKey=user.id+":"+clientKey;
              const existing=await env.DB.prepare("SELECT id,user_id,counterparty_user_id,amount_minor,transaction_type,status FROM baypay_ledger_transactions WHERE idempotency_key=?").bind(idempotencyKey).first<{id:string;user_id:string;counterparty_user_id:string|null;amount_minor:number;transaction_type:string;status:string}>();
              if(existing) {
                if(existing.user_id!==user.id||existing.counterparty_user_id!==recipient.id||existing.amount_minor!==amount||existing.transaction_type!=="transfer") response=json({success:false,message:"Idempotency-Key sudah digunakan untuk transaksi berbeda."},409);
                else response=json({success:true,data:{id:existing.id,status:existing.status,amount_minor:existing.amount_minor,duplicate:true}});
              } else {
                const senderAccount=await env.DB.prepare("SELECT id FROM baypay_wallet_accounts WHERE user_id=? AND account_type='user_wallet' AND is_active=1").bind(user.id).first<{id:string}>();
                const recipientAccount=await env.DB.prepare("SELECT id FROM baypay_wallet_accounts WHERE user_id=? AND account_type='user_wallet' AND is_active=1").bind(recipient.id).first<{id:string}>();
                if(!senderAccount||!recipientAccount) response=json({success:false,message:"Wallet tidak aktif atau belum tersedia."},409);
                else {
                  const transactionId=crypto.randomUUID();
                  const statements=[
                    env.DB.prepare("INSERT INTO baypay_ledger_transactions(id,idempotency_key,transaction_type,user_id,counterparty_user_id,amount_minor,status,description) VALUES(?,?,'transfer',?,?,?,'pending',?)").bind(transactionId,idempotencyKey,user.id,recipient.id,amount,note||"Transfer internal"),
                    env.DB.prepare("INSERT INTO baypay_ledger_entries(id,transaction_id,account_id,amount_minor,balance_before_minor,balance_after_minor,description) SELECT ?,?,id,-?,balance_minor,balance_minor-?,'Transfer keluar' FROM baypay_wallet_accounts WHERE id=?").bind(crypto.randomUUID(),transactionId,amount,amount,senderAccount.id),
                    env.DB.prepare("INSERT INTO baypay_ledger_entries(id,transaction_id,account_id,amount_minor,balance_before_minor,balance_after_minor,description) SELECT ?,?,?,?,balance_minor,balance_minor+?,'Transfer masuk' FROM baypay_wallet_accounts WHERE id=?").bind(crypto.randomUUID(),transactionId,recipientAccount.id,amount,amount,recipientAccount.id),
                    env.DB.prepare("UPDATE baypay_ledger_transactions SET status='completed',updated_at=datetime('now') WHERE id=? AND status='pending'").bind(transactionId)
                  ];
                  try {
                    await env.DB.batch(statements);
                    response=json({success:true,data:{id:transactionId,status:"completed",amount_minor:amount,currency:"IDR",recipient_email:recipient.email}});
                  } catch(error) {
                    const concurrent=await env.DB.prepare("SELECT id,user_id,counterparty_user_id,amount_minor,transaction_type,status FROM baypay_ledger_transactions WHERE idempotency_key=?").bind(idempotencyKey).first<{id:string;user_id:string;counterparty_user_id:string|null;amount_minor:number;transaction_type:string;status:string}>();
                    if(concurrent&&concurrent.user_id===user.id&&concurrent.counterparty_user_id===recipient.id&&concurrent.amount_minor===amount&&concurrent.transaction_type==="transfer") response=json({success:true,data:{id:concurrent.id,status:concurrent.status,amount_minor:concurrent.amount_minor,duplicate:true}});
                    else if(error instanceof Error&&error.message.includes("wallet balance or account state is invalid")) response=json({success:false,message:"Saldo tidak mencukupi atau wallet tidak aktif."},422);
                    else throw error;
                  }
                }
                }
              }
            }
          }
        }
      } else if (url.pathname==="/api/wallet/deposits" && request.method==="POST") {
        const user=await getUser(request,env);
        if(!user) response=json({success:false,message:"Unauthorized"},401);
        else {
          const input=await bodyObject(request);
          const amount=Number(input?.amount_minor);
          const clientKey=request.headers.get("Idempotency-Key")??"";
          if(!Number.isSafeInteger(amount)||amount<10000||amount>100000000||!/^[A-Za-z0-9._:-]{8,128}$/.test(clientKey)) {
            response=json({success:false,message:"Jumlah deposit (Rp10.000–Rp100.000.000) atau Idempotency-Key tidak valid."},400);
          } else {
            const idempotencyKey=user.id+":"+clientKey;
            const existing=await env.DB.prepare("SELECT id,invoice,amount_minor,total_minor,status FROM deposits WHERE user_id=? AND idempotency_key=?").bind(user.id,idempotencyKey).first();
            if(existing) response=json({success:true,data:{...existing,payment_status:"provider_not_configured",duplicate:true}});
            else {
              const id=crypto.randomUUID();
              const invoice="DEP-"+crypto.randomUUID().replace(/-/g,"").slice(0,16).toUpperCase();
              try {
                await env.DB.prepare("INSERT INTO deposits(id,user_id,invoice,amount_minor,unique_code,total_minor,status,expires_at,idempotency_key) VALUES(?,?,?, ?,0,?,'pending',datetime('now','+24 hours'),?)").bind(id,user.id,invoice,amount,amount,idempotencyKey).run();
                response=json({success:true,message:"Permintaan deposit dibuat. Saldo belum dikreditkan karena payment provider belum dikonfigurasi.",data:{id,invoice,amount_minor:amount,total_minor:amount,status:"pending",payment_status:"provider_not_configured"}},201);
              } catch(error) {
                const concurrent=await env.DB.prepare("SELECT id,invoice,amount_minor,total_minor,status FROM deposits WHERE user_id=? AND idempotency_key=?").bind(user.id,idempotencyKey).first();
                if(concurrent) response=json({success:true,data:{...concurrent,payment_status:"provider_not_configured",duplicate:true}});
                else throw error;
              }
            }
          }
        }
      } else if (url.pathname==="/api/payments/methods" && request.method==="GET") {
        response=json({success:true,data:[{code:"wallet",name:"BAYPAY Wallet",active:true},{code:"external",name:"Payment provider",active:false}]});
      } else if (url.pathname==="/api/admin/overview" && request.method==="GET") {
        const user=await getUser(request,env);
        if (!user) response=json({success:false,message:"Unauthorized"},401);
        else if (user.role!=="admin") response=json({success:false,message:"Forbidden"},403);
        else {
          const [users,products,orders,deposits,wallets]=await Promise.all([
            env.DB.prepare("SELECT COUNT(*) AS total FROM users").first<{total:number}>(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM products").first<{total:number}>(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM orders").first<{total:number}>(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM deposits").first<{total:number}>(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM baypay_wallet_accounts WHERE account_type='user_wallet'").first<{total:number}>()
          ]);
          response=json({success:true,data:{users:users?.total??0,products:products?.total??0,orders:orders?.total??0,deposits:deposits?.total??0,wallets:wallets?.total??0}});
        }
      } else if (url.pathname==="/api/categories" && request.method==="GET") {
        const result=await env.DB.prepare("SELECT id,name,slug,description FROM categories WHERE is_active=1 ORDER BY sort_order ASC,name ASC").all();
        response=json({success:true,data:result.results});
      } else if (url.pathname==="/api/products" && request.method==="GET") {
        const page=Math.max(1,Math.min(1000,Number(url.searchParams.get("page")??1)||1));
        const limit=Math.max(1,Math.min(50,Number(url.searchParams.get("limit")??20)||20));
        const category=url.searchParams.get("category");
        const search=(url.searchParams.get("q")??"").trim().slice(0,80);
        if (category && !slugPattern.test(category)) response=json({success:false,message:"Invalid category"},400);
        else {
          const conditions=["p.status='available'","p.stock>0","c.is_active=1"];
          const values:(string|number)[]=[];
          if(category){conditions.push("c.slug=?");values.push(category);}
          if(search){conditions.push("(p.name LIKE ? OR p.description LIKE ?)");values.push("%"+search+"%","%"+search+"%");}
          const where=conditions.join(" AND ");
          const [rows,count]=await Promise.all([
            env.DB.prepare("SELECT p.id,p.name,p.slug,p.description,p.price_minor,p.currency,p.stock,p.image_url,c.name AS category_name,c.slug AS category_slug FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE "+where+" ORDER BY p.name ASC LIMIT ? OFFSET ?").bind(...values,limit,(page-1)*limit).all(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE "+where).bind(...values).first<{total:number}>()
          ]);
          response=json({success:true,data:rows.results,pagination:{page,limit,total:count?.total??0}});
        }
      } else if (url.pathname.startsWith("/api/products/") && request.method==="GET") {
        const slug=decodeURIComponent(url.pathname.slice("/api/products/".length));
        if(!slugPattern.test(slug)) response=json({success:false,message:"Product not found"},404);
        else {
          const product=await env.DB.prepare("SELECT p.id,p.name,p.slug,p.description,p.price_minor,p.currency,p.stock,p.image_url,c.name AS category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.slug=? AND p.status='available' AND p.stock>0").bind(slug).first();
          response=product?json({success:true,data:product}):json({success:false,message:"Product not found"},404);
        }
      } else response=json({success:false,message:"Not found"},404);
    } catch(error) {
      console.error("request_failed",error instanceof Error?error.name:"unknown");
      response=json({success:false,message:"Internal server error"},500);
    }
    const headers=new Headers(response.headers);
    const origin=request.headers.get("Origin");
    if(origin && env.ALLOWED_ORIGIN && origin===env.ALLOWED_ORIGIN){
      headers.set("access-control-allow-origin",origin);
      headers.set("access-control-allow-credentials","true");
      headers.append("vary","Origin");
    }
    headers.set("strict-transport-security","max-age=31536000; includeSubDomains");
    headers.set("x-frame-options","DENY");
    headers.set("content-security-policy","default-src 'none'; frame-ancestors 'none'");
    return new Response(response.body,{status:response.status,headers});
  }
};
