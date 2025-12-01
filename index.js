// index.js

const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");
const TelegramBot = require("node-telegram-bot-api");
const cron = require("node-cron");
require("dotenv").config();

// ====== PATHS FOR CREDENTIAL FILES ======
const CREDENTIALS_PATH = path.join(__dirname, "credentials.json");
const TOKEN_PATH = path.join(__dirname, "token.json");

// If JSON is provided via env vars (Railway), write them to files
if (process.env.CREDENTIALS_JSON) {
  try {
    fs.writeFileSync(CREDENTIALS_PATH, process.env.CREDENTIALS_JSON);
    console.log("✅ credentials.json written from CREDENTIALS_JSON env");
  } catch (err) {
    console.error("❌ Failed to write credentials.json from env:", err.message);
  }
}

if (process.env.TOKEN_JSON) {
  try {
    fs.writeFileSync(TOKEN_PATH, process.env.TOKEN_JSON);
    console.log("✅ token.json written from TOKEN_JSON env");
  } catch (err) {
    console.error("❌ Failed to write token.json from env:", err.message);
  }
}

// ====== ENV VARIABLES ======
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const GMAIL_QUERY = process.env.GMAIL_QUERY || "is:unread";
const POLL_INTERVAL_CRON = process.env.POLL_INTERVAL_CRON || "*/5 * * * *";

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
  console.error("❌ TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing in env");
  process.exit(1);
}

// ====== TELEGRAM BOT (send-only) ======
const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: false });

async function sendTelegramMessage(text) {
  try {
    await bot.sendMessage(TELEGRAM_CHAT_ID, text);
    console.log("✅ Telegram message sent");
  } catch (err) {
    console.error("❌ Error sending Telegram message:", err.message);
  }
}

// ====== GMAIL API AUTH SETUP ======
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify"]; // allows mark as read

async function loadSavedCredentialsIfExist() {
  try {
    const content = fs.readFileSync(TOKEN_PATH, "utf8");
    const credentials = JSON.parse(content);
    return google.auth.fromJSON(credentials);
  } catch (err) {
    return null;
  }
}

async function saveCredentials(client) {
  // For local dev; on Railway we rely on TOKEN_JSON
  try {
    const content = fs.readFileSync(CREDENTIALS_PATH, "utf8");
    const keys = JSON.parse(content);
    const key = keys.installed || keys.web;
    const payload = JSON.stringify({
      type: "authorized_user",
      client_id: key.client_id,
      client_secret: key.client_secret,
      refresh_token: client.credentials.refresh_token,
    });
    fs.writeFileSync(TOKEN_PATH, payload);
    console.log("💾 token.json saved");
  } catch (err) {
    console.error("❌ Failed to save token.json:", err.message);
  }
}

async function authorize() {
  let client = await loadSavedCredentialsIfExist();
  if (client) {
    console.log("✅ Loaded existing Gmail credentials from token.json");
    return client;
  }

  // Local interactive auth flow (won't be used on Railway because TOKEN_JSON exists)
  const content = fs.readFileSync(CREDENTIALS_PATH, "utf8");
  const keys = JSON.parse(content);
  const { client_secret, client_id, redirect_uris } = keys.installed;

  const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris[0]
  );

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    scope: SCOPES,
  });

  console.log("Authorize this app by visiting this url:\n", authUrl);
  console.log(
    "\nAfter approval, you'll be redirected to a URL. Copy the 'code' param and paste it here."
  );

  const readline = require("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const code = await new Promise((resolve) => {
    rl.question("Enter the code: ", (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });

  const tokenResponse = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokenResponse.tokens);
  await saveCredentials(oAuth2Client);

  console.log("✅ Authorization successful and token saved to token.json");
  return oAuth2Client;
}

// ====== CHECK GMAIL FOR MATCHING EMAILS ======
async function checkJobEmails(auth) {
  const gmail = google.gmail({ version: "v1", auth });

  console.log("🔍 Checking Gmail with query:", GMAIL_QUERY);

  try {
    const res = await gmail.users.messages.list({
      userId: "me",
      q: GMAIL_QUERY,
      maxResults: 20,
    });

    const messages = res.data.messages || [];

    if (messages.length === 0) {
      console.log("📭 No matching emails found.");
      return;
    }

    for (const msg of messages) {
      const full = await gmail.users.messages.get({
        userId: "me",
        id: msg.id,
        format: "metadata",
        metadataHeaders: ["From", "Subject", "Date"],
      });

      const headers = full.data.payload.headers || [];
      const from = headers.find((h) => h.name === "From")?.value || "Unknown";
      const subject =
        headers.find((h) => h.name === "Subject")?.value || "(No subject)";
      const date = headers.find((h) => h.name === "Date")?.value || "";

      const text =
        "📬 New job-related email detected!\n\n" +
        `From: ${from}\n` +
        `Subject: ${subject}\n` +
        (date ? `Date: ${date}\n\n` : "\n") +
        "👉 Check your Gmail for details.";

      await sendTelegramMessage(text);

      // Mark as read so we don't alert on the same email again
      await gmail.users.messages.modify({
        userId: "me",
        id: msg.id,
        requestBody: {
          removeLabelIds: ["UNREAD"],
        },
      });

      console.log(`📨 Processed & marked as read: ${msg.id}`);
    }
  } catch (err) {
    console.error("❌ Error checking Gmail:", err.message);
  }
}

// ====== MAIN ======
async function main() {
  const auth = await authorize();

  // Run once at startup
  await checkJobEmails(auth);

  // Schedule periodic checks
  cron.schedule(POLL_INTERVAL_CRON, async () => {
    console.log("⏰ Cron triggered:", new Date().toISOString());
    await checkJobEmails(auth);
  });

  console.log("🚀 Job watcher started. Cron schedule:", POLL_INTERVAL_CRON);
}

main().catch((err) => {
  console.error("Fatal error:", err);
});
