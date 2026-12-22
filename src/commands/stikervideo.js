const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { downloadMediaMessage } = require("@whiskeysockets/baileys");
const P = require("pino");
const ffmpegPath = require("ffmpeg-static");
const ffprobePath = require("ffprobe-static").path;

const settings = require("../config/settings");
const { getMediaSourceMessage } = require("../utils/messageParser");
const { runMediaJob, takeUserMediaSlot } = require("../utils/mediaQueue");
const execFileAsync = promisify(execFile);

// wa-sound-sticker memanggil "ffmpeg" dan "ffprobe" dari PATH. Tambahkan
// binary portable dari npm agar server tidak perlu instalasi sistem terpisah.
const bundledBinaryDirs = [ffmpegPath, ffprobePath]
  .filter(Boolean)
  .map((binaryPath) => path.dirname(binaryPath));
process.env.PATH = [...new Set([...bundledBinaryDirs, process.env.PATH || ""])]
  .filter(Boolean)
  .join(path.delimiter);

async function withTempVideo(videoBuffer, callback) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "fuuka-sound-sticker-"));
  const videoPath = path.join(tempDir, `${randomUUID()}.mp4`);
  const normalizedVideoPath = path.join(tempDir, `${randomUUID()}-normalized.mp4`);

  try {
    await fs.writeFile(videoPath, videoBuffer);

    // Beberapa video WhatsApp memakai HE-AAC dengan timestamp awal negatif/
    // pecahan sample. Jika langsung diubah ke Opus, player WhatsApp dapat
    // menampilkan stiker tetapi menolak memutar audionya. Normalisasi ini
    // menggeser audio ke PTS 0 dan menyamakan formatnya sebelum transcoding.
    await execFileAsync(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      "-i", videoPath,
      "-map", "0:v:0",
      "-map", "0:a:0",
      "-c:v", "copy",
      "-af", "aresample=48000:first_pts=0",
      "-ar", "48000",
      "-ac", "1",
      "-c:a", "aac",
      "-b:a", "96k",
      "-avoid_negative_ts", "make_zero",
      normalizedVideoPath
    ], {
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    });

    return await callback(normalizedVideoPath);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function sendSoundSticker({ sock, message, videoBuffer }) {
  // wa-sound-sticker adalah ESM, sedangkan bot ini CommonJS.
  const { sendSoundSticker } = await import("wa-sound-sticker");

  return withTempVideo(videoBuffer, (videoPath) => sendSoundSticker(
    sock,
    message.key.remoteJid,
    {
      filePath: videoPath,
      useVideoAudio: true,
      maxDurationSec: settings.soundStickerMaxDurationSec,
      fit: "contain",
      emojis: ["🔊"],
      quoted: message
    }
  ));
}

module.exports = {
  name: "stikervideo",
  aliases: ["stikervid", "stickervid", "soundsticker", "stikeraudio"],
  description: "Buat stiker animasi dari video dengan audio.",
  execute: async ({ sock, message }) => {
    const mediaSource = getMediaSourceMessage(message);

    if (!mediaSource || mediaSource.type !== "video") {
      await sock.sendMessage(
        message.key.remoteJid,
        {
          text: "Reply video dengan !stikervideo, atau kirim video dengan caption !stikervideo. Durasi audio maksimal 10 detik yaa~"
        },
        { quoted: message }
      );
      return;
    }

    if (mediaSource.isViewOnce) {
      await sock.sendMessage(
        message.key.remoteJid,
        { text: "Maaf yaa, media sekali lihat tidak boleh Fuuka ubah menjadi stiker demi privasi member~ (｡•́︿•̀｡)" },
        { quoted: message }
      );
      return;
    }

    if (mediaSource.fileLength > settings.mediaMaxBytes) {
      await sock.sendMessage(
        message.key.remoteJid,
        { text: `Ukuran videonya terlalu besar (${(mediaSource.fileLength / 1048576).toFixed(1)} MB). Maksimal ${Math.round(settings.mediaMaxBytes / 1048576)} MB yaa~` },
        { quoted: message }
      );
      return;
    }

    const waitSeconds = takeUserMediaSlot(
      message.key.participant || message.key.remoteJid,
      settings.mediaUserCooldownMs
    );
    if (waitSeconds) {
      await sock.sendMessage(
        message.key.remoteJid,
        { text: `Sabar yaa~ tunggu ${waitSeconds} detik lagi sebelum bikin stiker berikutnya (๑•̀ㅂ•́)و` },
        { quoted: message }
      );
      return;
    }

    try {
      const result = await runMediaJob(async () => {
        const videoBuffer = await downloadMediaMessage(
          mediaSource.message,
          "buffer",
          {},
          {
            logger: P({ level: "silent" }),
            reuploadRequest: sock.updateMediaMessage
          }
        );

        return sendSoundSticker({ sock, message, videoBuffer });
      });

      console.log(`[SOUND STICKER] ${result.webpBytes} bytes WebP + ${result.audioBytes} bytes audio`);
    } catch (error) {
      if (error.code === "MEDIA_QUEUE_FULL") {
        await sock.sendMessage(
          message.key.remoteJid,
          { text: "Antrian stiker sedang penuh. Coba lagi sebentar yaa~ (｡•́︿•̀｡)" },
          { quoted: message }
        );
        return;
      }

      console.error("[SOUND STICKER ERROR]", error);
      const messageText = /ffmpeg|ffprobe|ENOENT/i.test(error.message || "")
        ? "Server belum memiliki FFmpeg/FFprobe. Minta admin memasangnya dulu yaa~"
        : /audio|stream|no such file/i.test(error.message || "")
          ? "Videonya belum punya audio yang bisa dipakai. Coba video lain yaa~"
          : "Fuuka belum bisa membuat sound sticker dari video itu. Coba video pendek lain yaa~";

      await sock.sendMessage(
        message.key.remoteJid,
        { text: messageText },
        { quoted: message }
      );
    }
  }
};
