// UV_THREADPOOL_SIZE harus di-set sebelum I/O apapun (dotenv terlambat untuk ini).
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = "4";
}

// libsignal mencetak seluruh objek sesi (termasuk privKey/rootKey/chainKey) lewat console.info/log
// saat sesi ditutup/dibuka. Buang agar kunci tidak bocor ke log hosting.
const SIGNAL_SESSION_LOG = /^(Closing|Opening|Removing old closed|Migrating) session/;
for (const method of ["log", "info", "warn"]) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    if (typeof args[0] === "string" && SIGNAL_SESSION_LOG.test(args[0])) {
      original(`[SIGNAL] ${args[0].replace(/:\s*$/, "")} (detail disembunyikan)`);
      return;
    }
    original(...args);
  };
}

const http = require("http");
const path = require("path");
const {
  default: makeWASocket,
  DisconnectReason,
  Browsers,
  fetchLatestWaWebVersion,
  useMultiFileAuthState
} = require("@whiskeysockets/baileys");
const P = require("pino");
const qrcode = require("qrcode-terminal");
const QRCode = require("qrcode");
const sharp = require("sharp");

const settings = require("./config/settings");
const { readMysqlConfig, createMysqlPool, useMysqlAuthState } = require("./services/mysqlAuthState");
const { startHeartbeat } = require("./utils/diagnostics");
const { handleMessage, setBotLid, resetBotLid, tryCaptureBotLid } = require("./handlers/messageHandler");
const { configureMediaQueue, drainMediaQueue } = require("./utils/mediaQueue");

sharp.concurrency(settings.sharpConcurrency);
configureMediaQueue({
  maxConcurrent: settings.mediaMaxConcurrent,
  queueLimit: settings.mediaQueueLimit
});

const AUTH_DIR = path.join(process.cwd(), "auth");

// Sesi login di MySQL bila AUTH_MYSQL_HOST diisi (untuk hosting yang menghapus berkas saat deploy);
// kosong = folder auth/ seperti biasa. Konfigurasi yang kurang langsung melempar galat saat boot.
const mysqlAuthConfig = readMysqlConfig(process.env);
let mysqlAuthPool = null;
let waConnection = "starting"; // untuk log [HEARTBEAT]

console.log(
  process.env.MASTER_DATA_URL
    ? "[MASTER DATA] Aktif: isi #3, #12, dan #13 diambil dari Google Sheet"
    : "[MASTER DATA] MASTER_DATA_URL kosong: #3, #12, dan #13 memakai teks statis di help.js"
);

async function loadAuthState() {
  if (!mysqlAuthConfig) return useMultiFileAuthState(AUTH_DIR);
  if (!mysqlAuthPool) mysqlAuthPool = createMysqlPool(mysqlAuthConfig);
  return useMysqlAuthState({ pool: mysqlAuthPool, sessionName: mysqlAuthConfig.session });
}

let isStarting = false;
let reconnectTimer = null;
let httpServerStarted = false;
let activeSocket = null;
let reconnectAttempts = 0;
let latestQrPng = null;
let latestQrVersion = 0;
const detectedIncomingGroupIds = new Set();

function getQrBrowserUrl() {
  const configuredUrl = process.env.QR_BROWSER_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (configuredUrl) {
    const baseUrl = configuredUrl.replace(/\/+$/, "");
    return baseUrl.endsWith("/qr") ? baseUrl : `${baseUrl}/qr`;
  }
  return `http://localhost:${settings.port}/qr`;
}

const MAX_RECONNECT_DELAY_MS = 60000;

// Status codes yang TIDAK boleh reconnect
const NO_RECONNECT_CODES = new Set([
  DisconnectReason.loggedOut,   // 401
  DisconnectReason.forbidden,   // 403
  DisconnectReason.badSession,  // 500
]);

// Status codes yang butuh delay lebih panjang
const SLOW_RECONNECT_CODES = new Set([
  DisconnectReason.connectionReplaced, // 440
  DisconnectReason.unavailableService, // 503
]);

// ─── Cache versi WA ───────────────────────────────────────────────────────────
// Fetch sekali saja saat startup — tidak perlu ulang setiap reconnect
// Versi diambil langsung dari WhatsApp Web (sw.js), BUKAN dari file GitHub Baileys
// (fetchLatestBaileysVersion) yang bisa usang dan memicu error 405 saat connect.
let cachedWAVersion = null;

async function getWAVersion() {
  if (cachedWAVersion) return cachedWAVersion;
  try {
    const result = await fetchLatestWaWebVersion();
    if (result.error) throw new Error(result.error.message || "client_revision tidak ditemukan");
    cachedWAVersion = result.version;
    console.log(`[VERSION] WA version: ${cachedWAVersion.join(".")}`);
  } catch (err) {
    console.warn("[VERSION] Gagal fetch versi WA, pakai fallback:", err.message);
    cachedWAVersion = [2, 3000, 1056658690];
  }
  return cachedWAVersion;
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────

function startHttpServer() {
  if (httpServerStarted) return;

  const server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (requestUrl.pathname === "/qr.png") {
      if (!latestQrPng) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("QR belum tersedia atau sesi sudah terhubung.");
        return;
      }

      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": latestQrPng.length,
        "Cache-Control": "no-store, no-cache, must-revalidate"
      });
      res.end(latestQrPng);
      return;
    }

    if (requestUrl.pathname === "/qr") {
      if (!latestQrPng) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end("<h2>QR belum tersedia</h2><p>Tunggu QR baru dibuat atau sesi WhatsApp sudah terhubung.</p>");
        return;
      }

      const imageUrl = `/qr.png?v=${latestQrVersion}`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>WhatsApp QR</title></head><body style="font-family:sans-serif;text-align:center;background:#f5f5f5;padding:24px"><h2>Scan QR WhatsApp</h2><img src="${imageUrl}" alt="WhatsApp QR" style="width:min(90vw,480px);image-rendering:pixelated;background:#fff;padding:16px"><p>Halaman diperbarui otomatis.</p></body></html>`);
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      service: "whatsapp-bot",
      connected: activeSocket?.user != null,
      uptime: Math.floor(process.uptime())
    }));
  });

  server.listen(settings.port, () => {
    console.log(`[HTTP] Server aktif di port ${settings.port}`);
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[HTTP ERROR] Port ${settings.port} sedang dipakai proses lain.`);
      return;
    }
    console.error("[HTTP ERROR]", err.message);
  });

  httpServerStarted = true;
}

// ─── Reconnect Logic ──────────────────────────────────────────────────────────

function scheduleReconnect(forceSlow = false) {
  if (reconnectTimer) return;

  if (forceSlow) {
    reconnectAttempts = Math.max(reconnectAttempts, 3);
  }

  // Exponential backoff: 5s → 10s → 20s → 40s → 60s (cap)
  const delay = Math.min(5000 * Math.pow(2, reconnectAttempts), MAX_RECONNECT_DELAY_MS);
  reconnectAttempts++;

  console.log(`[RECONNECT] Percobaan ke-${reconnectAttempts} dalam ${delay / 1000}s...`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch((err) => {
      console.error("[RECONNECT ERROR]", err.message);
      scheduleReconnect();
    });
  }, delay);
}

function cancelReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// ─── Socket Cleanup ───────────────────────────────────────────────────────────

function destroySocket(sock) {
  if (!sock) return;
  try {
    sock.ws?.removeAllListeners();
    sock.ev?.removeAllListeners();
    sock.end();
  } catch (_) { /* abaikan */ }
}

// ─── Bot Start ────────────────────────────────────────────────────────────────

async function startBot() {
  if (isStarting) return;
  isStarting = true;

  destroySocket(activeSocket);
  activeSocket = null;
  resetBotLid();

  try {
    const { state, saveCreds } = await loadAuthState();
    console.log(`[AUTH] Sesi disimpan di ${mysqlAuthConfig ? `MySQL (${mysqlAuthConfig.database}, sesi "${mysqlAuthConfig.session}")` : "folder auth/"}`);

    // Pakai cache — tidak fetch ulang setiap reconnect
    const version = await getWAVersion();

    // Cache pesan untuk retry decrypt (Bad MAC) — max 200 entri
    const msgCache = new Map();
    const MSG_CACHE_LIMIT = 200;

    const sock = makeWASocket({
      version,
      auth: state,
      logger: P({ level: "silent" }),

      // Fingerprint WA Web resmi
      browser: Browsers.appropriate("Chrome"),

      keepAliveIntervalMs: settings.whatsappKeepAliveMs,
      connectTimeoutMs: settings.whatsappConnectTimeoutMs,
      defaultQueryTimeoutMs: settings.whatsappDefaultQueryTimeoutMs,

      markOnlineOnConnect: false,
      printQRInTerminal: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      fireInitQueries: true,
      retryRequestDelayMs: 2000,

      // Diperlukan agar Baileys bisa retry pesan Bad MAC
      getMessage: async (key) => {
        return msgCache.get(key.id)?.message || undefined;
      },
    });

    activeSocket = sock;

    // Handle WebSocket error — cegah unhandled rejection
    sock.ws.on("error", (err) => {
      console.error("[WS ERROR]", err?.message || err);
    });

    // Simpan creds + tangkap LID sesegera mungkin
    sock.ev.on("creds.update", () => {
      saveCreds();
      const lid = state?.creds?.me?.lid;
      if (lid) setBotLid(lid);
    });

    // ── Connection state ──
    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (connection) waConnection = connection;

      if (qr) {
        console.log("[QR] Scan QR berikut dari WhatsApp:");
        // Jangan kirim data QR ke layanan pihak ketiga — data ini bisa dipakai untuk pairing akun.
        qrcode.generate(qr, { small: true });
        QRCode.toBuffer(qr, {
          type: "png",
          width: 480,
          margin: 2,
          errorCorrectionLevel: "M"
        }).then((png) => {
          latestQrPng = png;
          latestQrVersion += 1;
          console.log(`[QR] Versi gambar: ${getQrBrowserUrl()}`);
          if (String(process.env.QR_EXTERNAL_LINK || "").toLowerCase() === "true") {
            const quickChartUrl = `https://quickchart.io/qr?size=480&text=${encodeURIComponent(qr)}`;
            console.log(`[QR] Link eksternal: ${quickChartUrl}`);
          }
        }).catch((err) => {
          console.error("[QR] Gagal membuat gambar QR:", err.message);
        });
      }

      if (connection === "open") {
        latestQrPng = null;
        isStarting = false;
        reconnectAttempts = 0;
        cancelReconnect();

        console.log(`[CONNECTED] ${new Date().toISOString()} — Bot terhubung ke WhatsApp`);
        console.log(`[BOT INFO] ID: ${sock.user?.id} | LID: ${sock.user?.lid || "-"}`);

        // Tangkap LID dari semua sumber saat connect
        const lid =
          sock.user?.lid ||
          state?.creds?.me?.lid ||
          (typeof state?.creds?.me === "string" && state.creds.me.endsWith("@lid")
            ? state.creds.me : null);

        if (lid) {
          setBotLid(lid);
        } else {
          console.warn("[BOT LID] LID belum tersedia, akan dicoba dari pesan pertama.");
        }
      }

      if (connection === "close") {
        isStarting = false;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || "";
        const isStreamError = errMsg.toLowerCase().includes("stream errored");

        console.log(`[DISCONNECTED] ${new Date().toISOString()} — Code: ${statusCode} | ${errMsg || "no message"}`);

        if (NO_RECONNECT_CODES.has(statusCode)) {
          if (statusCode === DisconnectReason.badSession) {
            console.error("[BAD SESSION] Auth corrupt. Hapus folder 'auth' lalu scan ulang QR.");
          } else if (statusCode === DisconnectReason.forbidden) {
            console.error("[FORBIDDEN] Akun diblokir WhatsApp.");
          } else {
            console.log("[LOGOUT] Session logout. Hapus folder 'auth' lalu scan ulang QR.");
          }
          return;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          console.log("[RESTART REQUIRED] WA minta restart session. Reconnect segera...");
          reconnectAttempts = 0;
          scheduleReconnect();
          return;
        }

        if (SLOW_RECONNECT_CODES.has(statusCode) || isStreamError) {
          console.log("[SLOW RECONNECT] Tunggu lebih lama sebelum reconnect...");
          scheduleReconnect(true);
          return;
        }

        scheduleReconnect();
      }
    });

    // ── Message handler ──
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      // Cache semua pesan untuk retry decrypt
      for (const msg of messages) {
        const remoteJid = msg.key?.remoteJid;
        if (typeof remoteJid === "string" && remoteJid.endsWith("@g.us") && !detectedIncomingGroupIds.has(remoteJid)) {
          detectedIncomingGroupIds.add(remoteJid);
          console.log(`[GROUP EVENT] type=${type} jid=${remoteJid}`);
        }

        if (msg.key?.id && msg.message) {
          if (msgCache.size >= MSG_CACHE_LIMIT) {
            msgCache.delete(msgCache.keys().next().value);
          }
          msgCache.set(msg.key.id, msg);
        }
      }

      // Hanya proses pesan real-time, skip history sync
      if (type !== "notify") return;

      // Satu event bisa berisi beberapa pesan (burst / setelah reconnect) — proses semuanya.
      // handleMessage sudah menangkap error-nya sendiri.
      await Promise.all(messages.map((message) => handleMessage(sock, message)));
    });

    // Update cache saat pesan retry berhasil didekripsi
    sock.ev.on("messages.update", (updates) => {
      for (const update of updates) {
        if (update.update?.message && update.key?.id) {
          const existing = msgCache.get(update.key.id);
          if (existing) {
            msgCache.set(update.key.id, { ...existing, message: update.update.message });
          }
        }
      }
    });

  } catch (err) {
    console.error("[START ERROR]", err.message);
    isStarting = false;
    scheduleReconnect();
  }
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────

startHttpServer();

// Fetch versi WA di background saat startup — siap sebelum bot connect
getWAVersion();

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err);
});

async function gracefulShutdown(signal) {
  console.log(`[SHUTDOWN] ${signal} diterima. Menutup bot...`);
  cancelReconnect();
  drainMediaQueue();
  destroySocket(activeSocket);
  setTimeout(() => process.exit(0), 3000).unref?.();
}

// Jejak diagnostik: bila log berhenti tanpa [SHUTDOWN] atau [EXIT], proses dimatikan paksa dari luar
// (mis. SIGKILL karena memori habis). [HEARTBEAT] terakhir menunjukkan memori saat itu.
process.on("exit", (code) => console.log(`[EXIT] Proses berhenti, kode ${code}.`));
startHeartbeat({ getStatus: () => waConnection });
console.log("[HEARTBEAT]", `Node ${process.version}, pid ${process.pid}, setiap 5 menit.`);

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

startBot();
