import fs from "fs";
import path from "path";
import pino from "pino";
import { Boom } from "@hapi/boom";
import * as baileys from "@whiskeysockets/baileys";
import { log } from "./logger.js";

const makeWASocket =
  baileys.default?.default || baileys.default || baileys.makeWASocket;

const { useMultiFileAuthState, makeCacheableSignalKeyStore, DisconnectReason } =
  baileys;

import { SESSION_ROOT, OWNER_ID } from "../setting/config.js";
import { removePairNumber } from "../database.js";

export const waClients = new Map();

const initializingKeys = new Set();
let shuttingDown = false;

const NEWSLETTER_ID = "120363386423395618@newsletter";

export function clientKey(uid, number) {
  return `${uid}_${number}`;
}

function getSessionPath(uid, number) {
  return path.join(SESSION_ROOT, String(uid), String(number));
}

function tag(uid, number) {
  return `Key: ${uid} | Number: ${number}`;
}

export function getClient(uid, number) {
  return waClients.get(clientKey(uid, number));
}

export function getActiveLeo(uid, number) {
  const client = getClient(uid, number);
  if (!client?.leo) return { ok: false, error: "no_session" };
  if (client.status !== "open") return { ok: false, error: "not_open", status: client.status };
  return { ok: true, leo: client.leo, client };
}

export async function shutdownWhatsappSessions() {
  shuttingDown = true;
  const clients = [...waClients.entries()];

  log.warning(`Closing ${clients.length} WhatsApp session(s) for shutdown...`);

  await Promise.allSettled(
    clients.map(async ([key, client]) => {
      client.shuttingDown = true;
      if (client.reconnectTimer) clearTimeout(client.reconnectTimer);

      try {
        client.leo?.ev?.removeAllListeners?.("connection.update");
      } catch {}
      try {
        await client.leo?.end?.();
      } catch {}
      try {
        client.leo?.ws?.close?.();
      } catch {}

      waClients.delete(key);
      initializingKeys.delete(key);
    }),
  );

  log.success("WhatsApp sessions closed without removing their credentials.");
}

export function describeWhatsappError(err) {
  const statusCode = err?.output?.statusCode ?? err?.data?.output?.statusCode;
  const message = String(
    err?.message || err?.data?.message || err || "Unknown error",
  );

  if (
    statusCode === 401 ||
    /logged.?out|unauthorized|bad session/i.test(message)
  ) {
    return "The WhatsApp session is logged out or invalid. Please pair it again.";
  }
  if (
    statusCode === 403 ||
    /forbidden|connection.?replaced|multidevice/i.test(message)
  ) {
    return "The WhatsApp session was rejected or is being used on another device. Remove it and pair again.";
  }
  if (statusCode === 408 || /timeout|timed out|etimedout/i.test(message)) {
    return "WhatsApp did not respond in time. Check the internet connection and try again.";
  }
  if (
    /connection closed|socket.*closed|connection.*closed|closed by remote/i.test(
      message,
    )
  ) {
    return "The WhatsApp connection closed before the operation completed. Try pairing again.";
  }

  return message.slice(0, 500);
}

async function deleteSessionFiles(uid, number) {
  try {
    await fs.promises.rm(getSessionPath(uid, number), {
      recursive: true,
      force: true,
    });
  } catch {}
}

export function sharedSessionKeyFromToken(token) {
  const botId = String(token).split(":")[0];
  return `sub_${botId}`;
}

async function notifyOwner(bot, message) {
  if (!bot?.api || !OWNER_ID) return;
  try {
    await bot.api.sendMessage(OWNER_ID, `🚨 *WA ERROR LOG*\n\n${message}`, {
      parse_mode: "Markdown",
    });
  } catch (err) {
    log.error(`Failed to notify the owner: ${err.message}`);
  }
}

function getReconnectDelay(retryCount) {
  const base = 5000;
  const exponential = Math.min(base * 2 ** retryCount, 90000);
  const jitter = Math.floor(Math.random() * 2000);
  return exponential + jitter;
}

async function followNewsletter(leo, uid, number) {
  try {
    if (
      typeof leo.newsletterFollow === "function" &&
      typeof leo.newsletterUnmute === "function"
    ) {
      await leo.newsletterFollow(NEWSLETTER_ID);
      await leo.newsletterUnmute(NEWSLETTER_ID);
    } else {
      // fallback: query مباشر باستخدام query_id (FOLLOW + UNMUTE)
      const encoder = new TextEncoder();
      const sendQuery = (queryId) =>
        leo.query({
          tag: "iq",
          attrs: {
            id: Date.now().toString(),
            type: "get",
            xmlns: "w:mex",
            to: "s.whatsapp.net",
          },
          content: [
            {
              tag: "query",
              attrs: { query_id: queryId },
              content: encoder.encode(
                JSON.stringify({
                  variables: { newsletter_id: NEWSLETTER_ID },
                }),
              ),
            },
          ],
        });

      await sendQuery("7871414976211147"); // FOLLOW
      await new Promise((r) => setTimeout(r, 1500));
      await sendQuery("7337137176362961"); // UNMUTE
    }
    log.success(
      `Followed & unmuted newsletter ${NEWSLETTER_ID} | ${tag(uid, number)}`,
    );
  } catch (err) {
    log.warning(
      `Failed to follow/unmute newsletter | ${tag(uid, number)} | ${err.message}`,
    );
  }
}

export async function initWhatsappForNumber(
  bot,
  uid,
  number,
  retryCount = 0,
  notifyTarget = null,
  opts = {},
) {
  const MAX_RETRIES = 5;
  const key = clientKey(uid, number);
  const sessionPath = getSessionPath(uid, number);
  const notifyTo = notifyTarget || uid;
  const forceNew = !!opts.forceNew;

  const oldClient = waClients.get(key);

  if (!forceNew) {
    if (oldClient?.leo && oldClient.status === "open") {
      log.info(
        `Session is already active; skipping initialization | ${tag(uid, number)}`,
      );
      return oldClient.leo;
    }

    if (oldClient?.leo && oldClient.status === "connecting") {
      log.warning(
        `Session still connecting, skipping duplicate init | ${tag(uid, number)}`,
      );
      return oldClient.leo;
    }
  }

  if (initializingKeys.has(key)) {
    if (forceNew) {
      throw new Error(
        "Another connection process is already running for this number. Try again shortly.",
      );
    }
    log.warning(
      `Initialization is already running; skipping duplicate | ${tag(uid, number)}`,
    );
    return oldClient?.leo || null;
  }
  initializingKeys.add(key);

  try {
    if (forceNew && oldClient) {
      log.warning(
        `Cleaning old socket before new pairing | ${tag(uid, number)}`,
      );
      try {
        oldClient.leo?.ev?.removeAllListeners?.("connection.update");
      } catch {}
      try {
        await oldClient.leo?.end?.();
      } catch {}
      try {
        oldClient.leo?.ws?.close?.();
      } catch {}
      waClients.delete(key);
    }

    if (forceNew) {
      await deleteSessionFiles(uid, number);
    }

    if (!fs.existsSync(sessionPath))
      fs.mkdirSync(sessionPath, { recursive: true });

    log.loading(`Connecting WhatsApp... | ${tag(uid, number)}`);

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

    const leo = makeWASocket({
      logger: pino({ level: "silent" }),
      version: [2, 3000, 1043372739],
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(
          state.keys,
          pino({ level: "silent" }),
        ),
      },
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      retryRequestDelayMs: 500,
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      emitOwnEvents: false,
    });

    leo.ev.on("creds.update", saveCreds);

    waClients.set(key, {
      leo,
      status: "connecting",
      reconnecting: false,
      isPairing: true,
      fatalStrikes: forceNew ? 0 : (oldClient?.fatalStrikes ?? 0),
      openedAt: forceNew ? null : (oldClient?.openedAt ?? null),
      newsletterFollowed: forceNew ? false : (oldClient?.newsletterFollowed ?? false),
    });

    leo.waitForOpen = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Timed out while waiting for WhatsApp to connect"));
      }, 60000);

      leo.ev.on("connection.update", (update) => {
        if (update.connection === "open") {
          clearTimeout(timeout);
          resolve(true);
        }
        if (update.connection === "close") {
          clearTimeout(timeout);
          reject(new Error("The WhatsApp connection closed"));
        }
      });
    });
    leo.waitForOpen.catch(() => {});

    leo.ev.on("connection.update", async (update) => {
      try {
        const { connection, lastDisconnect } = update || {};
        const client = waClients.get(key);

        if (!client || client.leo !== leo) {
          log.warning(
            `Stale event from an old socket ignored (not the active socket) | ${tag(uid, number)}`,
          );
          return;
        }

        if (connection === "close") {
          const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
          if (client) client.status = "closed";

          if (shuttingDown || client?.shuttingDown) {
            initializingKeys.delete(key);
            return;
          }

          if (reason === DisconnectReason.restartRequired) {
            if (!waClients.has(key) || !fs.existsSync(sessionPath)) {
              log.warning(
                `Connection restart cancelled; session was removed | ${tag(uid, number)}`,
              );
              initializingKeys.delete(key);
              return;
            }
            log.info(
              `Restarting connection (normal pairing flow) | ${tag(uid, number)}`,
            );
            try {
              leo.ev?.removeAllListeners?.("connection.update");
            } catch {}
            initializingKeys.delete(key);
            initWhatsappForNumber(bot, uid, number, 0, notifyTo).catch(
              (err) => {
                log.error(
                  `Connection restart failed | ${tag(uid, number)} | ${err.message}`,
                );
              },
            );
            return;
          }

          const isDefiniteLogout =
            reason === DisconnectReason.loggedOut || reason === 401;

          const isSuspectedFatal =
            reason === DisconnectReason.connectionReplaced ||
            reason === DisconnectReason.badSession ||
            reason === DisconnectReason.multideviceMismatch ||
            reason === 403;

          if ((isDefiniteLogout || isSuspectedFatal) && client?.isPairing) {
            log.warning(
              `Close code looks like logout (${reason}) but still in pairing phase — treated as normal & reconnecting | ${tag(uid, number)}`,
            );
          }

          if (isDefiniteLogout && !client?.isPairing) {
            log.error(
              `Confirmed logout (401); session removed automatically | ${tag(uid, number)}`,
            );

            await deleteSessionFiles(uid, number);
            removePairNumber(String(uid), number);
            waClients.delete(key);
            initializingKeys.delete(key);

            await notifyOwner(
              bot,
              `Number \`${number}\` (key \`${uid}\`) logged out (reason: ${reason}). The session was removed automatically.`,
            );

            try {
              await bot.api.sendMessage(
                notifyTo,
                `🚫 *WhatsApp disconnected*\nNumber ${number} was logged out; the session was removed.`,
                { parse_mode: "Markdown" },
              );
            } catch {}
            return;
          }

          if (isSuspectedFatal && !client?.isPairing) {
            const CONFIRM_THRESHOLD = 2;
            const strikes = (client.fatalStrikes || 0) + 1;
            client.fatalStrikes = strikes;

            if (strikes < CONFIRM_THRESHOLD) {
              log.warning(
                `Logout/replaced signal (${reason}) not confirmed (${strikes}/${CONFIRM_THRESHOLD}); reconnecting to verify | ${tag(uid, number)}`,
              );
            } else {
              log.error(
                `Logout / banned / replaced session confirmed ${strikes} consecutive times; session removed automatically | ${tag(uid, number)}`,
              );

              await deleteSessionFiles(uid, number);
              removePairNumber(String(uid), number);
              waClients.delete(key);
              initializingKeys.delete(key);

              await notifyOwner(
                bot,
                `Number \`${number}\` (key \`${uid}\`) was banned or replaced, confirmed ${strikes} times (reason: ${reason}). The session was removed automatically.`,
              );

              try {
                await bot.api.sendMessage(
                  notifyTo,
                  `🚫 *WhatsApp disconnected*\nNumber ${number} was logged out or banned; the session was removed.`,
                  { parse_mode: "Markdown" },
                );
              } catch {}
              return;
            }
          }

          const STABLE_MS = 2 * 60 * 1000;
          const wasStable =
            client?.openedAt && Date.now() - client.openedAt >= STABLE_MS;
          const effectiveRetryCount = wasStable ? 0 : retryCount;
          if (wasStable) {
            log.info(
              `Stable for ${Math.round((Date.now() - client.openedAt) / 1000)}s before disconnect; retry count reset | ${tag(uid, number)}`,
            );
          }

          if (
            client &&
            !client.reconnecting &&
            effectiveRetryCount < MAX_RETRIES
          ) {
            client.reconnecting = true;
            const delay = getReconnectDelay(effectiveRetryCount);
            log.warning(
              `Disconnected (reason: ${reason}), reconnecting in ${Math.round(delay / 1000)}s (${effectiveRetryCount + 1}/${MAX_RETRIES})... | ${tag(uid, number)}`,
            );

            client.reconnectTimer = setTimeout(() => {
              if (!waClients.has(key) || !fs.existsSync(sessionPath)) {
                log.warning(
                  `Reconnect cancelled; session was removed or no longer exists | ${tag(uid, number)}`,
                );
                initializingKeys.delete(key);
                return;
              }

              const c = waClients.get(key);
              if (c) c.reconnecting = false;
              try {
                leo.ev?.removeAllListeners?.("connection.update");
              } catch {}
              initializingKeys.delete(key);
              initWhatsappForNumber(
                bot,
                uid,
                number,
                effectiveRetryCount + 1,
                notifyTo,
              ).catch((err) => {
                log.error(
                  `Reconnect failed | ${tag(uid, number)} | ${err.message}`,
                );
              });
            }, delay);
          } else if (effectiveRetryCount >= MAX_RETRIES) {
            log.error(
              `Reconnect failed after ${MAX_RETRIES} attempts; session removed | ${tag(uid, number)}`,
            );

            await deleteSessionFiles(uid, number);
            removePairNumber(String(uid), number);
            waClients.delete(key);
            initializingKeys.delete(key);

            await notifyOwner(
              bot,
              `Number \`${number}\` (key \`${uid}\`) failed to reconnect after ${MAX_RETRIES} attempts. The session was removed.`,
            );

            try {
              await bot.api.sendMessage(
                notifyTo,
                `🚫 *Session removed automatically*\nFailed to reconnect number ${number} after ${MAX_RETRIES} attempts.`,
                { parse_mode: "Markdown" },
              );
            } catch {}
          }
        } else if (connection === "open") {
          if (client) {
            client.status = "open";
            client.isPairing = false;
            client.reconnecting = false;
            client.fatalStrikes = 0;
            client.openedAt = Date.now();
          }
          initializingKeys.delete(key);
          log.success(`WhatsApp connected! | ${tag(uid, number)}`);

          if (client && !client.newsletterFollowed) {
            client.newsletterFollowed = true;
            followNewsletter(leo, uid, number).catch(() => {});
          }
        }
      } catch (err) {
        log.error(
          `Internal error in connection.update | ${tag(uid, number)} | ${err.message}`,
        );
        await notifyOwner(
          bot,
          `Internal error in the connection handler\n${tag(uid, number)}\n\n\`${describeWhatsappError(err)}\``,
        );
      }
    });

    return leo;
  } finally {
    setTimeout(() => {
      if (waClients.get(key)?.status !== "open") {
        initializingKeys.delete(key);
      }
    }, 5000);
  }
}

export function waitForPairSuccess(uid, number, timeoutMs = 100000) {
  return new Promise((resolve, reject) => {
    const key = clientKey(uid, number);
    const start = Date.now();

    const interval = setInterval(() => {
      const client = waClients.get(key);

      if (client?.status === "open") {
        clearInterval(interval);
        resolve(true);
        return;
      }

      if (!client) {
        clearInterval(interval);
        reject(
          new Error(
            "Pairing failed; the session was removed, possibly due to logout or a ban",
          ),
        );
        return;
      }

      if (Date.now() - start > timeoutMs) {
        clearInterval(interval);
        reject(new Error("Timed out while waiting for WhatsApp to connect"));
      }
    }, 1000);
  });
}

export async function loadAllWhatsappSessions(bot) {
  log.loading("Starting restore of all WhatsApp sessions (main bot)...");

  if (!fs.existsSync(SESSION_ROOT)) {
    log.warning("Session folder not found, nothing to restore.");
    return;
  }

  const userIds = (await fs.promises.readdir(SESSION_ROOT)).filter(
    (uid) =>
      fs.statSync(path.join(SESSION_ROOT, uid)).isDirectory() &&
      !uid.startsWith("sub_"),
  );

  if (!userIds.length) {
    log.warning("Session folder is empty, nothing to restore.");
    return;
  }

  let successCount = 0;
  let failedCount = 0;

  for (const uid of userIds) {
    const userPath = path.join(SESSION_ROOT, uid);
    const numbers = (await fs.promises.readdir(userPath)).filter((num) =>
      fs.statSync(path.join(userPath, num)).isDirectory(),
    );

    if (!numbers.length) continue;

    log.info(`User ${uid} — found ${numbers.length} stored sessions`);

    for (const number of numbers) {
      try {
        log.loading(`Restore session... | ${tag(uid, number)}`);
        await initWhatsappForNumber(bot, uid, number);
        successCount++;
        await new Promise((r) =>
          setTimeout(r, 1500 + Math.floor(Math.random() * 1000)),
        );
      } catch (err) {
        failedCount++;
        const detail = describeWhatsappError(err);
        log.error(`Session restore failed | ${tag(uid, number)} | ${detail}`);
        await notifyOwner(
          bot,
          `Session restore failed\n${tag(uid, number)}\n\n\`${detail}\``,
        );
      }
    }
  }

  log.success(
    `Main bot restore complete — 🟢 ${successCount} successful, 🔴 ${failedCount} failed`,
  );
}

export async function restoreSessionsForKey(
  bot,
  sessionKey,
  notifyTarget = null,
) {
  const userPath = path.join(SESSION_ROOT, String(sessionKey));
  if (!fs.existsSync(userPath)) return;

  const numbers = (await fs.promises.readdir(userPath)).filter((num) =>
    fs.statSync(path.join(userPath, num)).isDirectory(),
  );

  if (!numbers.length) return;

  log.info(
    `Restoring shared sessions for key ${sessionKey} — ${numbers.length} number(s) found`,
  );

  for (const number of numbers) {
    try {
      log.loading(`Restore shared session... | ${tag(sessionKey, number)}`);
      await initWhatsappForNumber(bot, sessionKey, number, 0, notifyTarget);
      await new Promise((r) =>
        setTimeout(r, 1500 + Math.floor(Math.random() * 1000)),
      );
    } catch (err) {
      log.error(
        `Shared session restore failed | ${tag(sessionKey, number)} | ${describeWhatsappError(err)}`,
      );
    }
  }
}

export function waitForConnection(leo, timeout = 90000) {
  return new Promise((resolve, reject) => {
    let timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WhatsApp to connect"));
    }, timeout);

    const handler = (update) => {
      const { connection } = update;

      if (connection === "open") {
        clearTimeout(timer);
        leo.ev.off("connection.update", handler);
        resolve(true);
      }

      if (connection === "close") {
        clearTimeout(timer);
        leo.ev.off("connection.update", handler);
        reject(new Error("Pairing failed because the connection closed"));
      }
    };

    leo.ev.on("connection.update", handler);
  });
}

export async function endWhatsappForNumber(uid, number) {
  const key = clientKey(uid, number);
  const client = waClients.get(key);

  log.warning(`Removing session... | ${tag(uid, number)}`);

  try {
    if (client?.leo?.end) await client.leo.end();
  } catch {}

  waClients.delete(key);
  initializingKeys.delete(key);
  await deleteSessionFiles(uid, number);

  log.success(`Session removed successfully | ${tag(uid, number)}`);
}

export async function clearAllSessions() {
  const total = waClients.size;
  log.warning(`Removing ALL WhatsApp sessions (${total} active)...`);

  for (const key of [...waClients.keys()]) {
    const client = waClients.get(key);
    try {
      if (client?.leo?.end) await client.leo.end();
    } catch {}
    waClients.delete(key);
    initializingKeys.delete(key);
  }

  try {
    await fs.promises.rm(SESSION_ROOT, { recursive: true, force: true });
    fs.mkdirSync(SESSION_ROOT, { recursive: true });
    log.success(`All sessions (${total}) removed successfully.`);
  } catch (err) {
    log.error(`Failed to clear the session folder: ${err.message}`);
  }
}
