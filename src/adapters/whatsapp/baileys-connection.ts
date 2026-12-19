/** WhatsApp connection via Baileys (WhatsApp Web multi-device protocol). Links like WhatsApp Web: QR or pairing code. */
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  type GroupMetadata,
  type WASocket,
  type proto,
} from 'baileys';
import type { Logger as PinoLogger } from 'pino';
import qrcode from 'qrcode-terminal';
import { CACHE_TTL_MS, LIMITS, TIMING, WHATSAPP } from '../../config/constants.js';
import { TtlCache } from '../../core/cache/ttl-cache.js';
import { messageOf } from '../../core/errors.js';
import { metrics } from '../../core/metrics.js';

export interface WhatsAppOptions {
  authDir: string;
  /** Digits with country code; when set, link with an 8-character code instead of a QR. */
  pairingNumber?: string;
  trigger: string;
  logger: PinoLogger;
  onMessage(sock: WASocket, message: proto.IWebMessageInfo): Promise<void>;
  /** Called when the bot can't keep running (logged out, or another copy took over the login). The process should stop. */
  onFatal(reason: 'logged-out' | 'replaced'): void;
}

export interface WhatsAppConnection {
  /** The current socket (it is replaced on every reconnect). */
  readonly socket: WASocket;
  /** True while connected to WhatsApp. */
  readonly isOpen: boolean;
  /** When the connection was last open (or started), for the self-heal watchdog. */
  readonly lastOpenAt: number;
  close(): void;
}

type WaVersion = [number, number, number];
interface VersionResult {
  version: WaVersion;
  isLatest: boolean;
}

/** WhatsApp closes the handshake with 405 when it no longer accepts the client version we send. */
export const WA_CLIENT_TOO_OLD = 405;

/**
 * The WhatsApp Web version to send. WhatsApp rejects old versions (405), so ask web.whatsapp.com for the build it
 * serves now; Baileys' GitHub constant is only a fallback (it lags behind, e.g. the Dec 1, 2026 cutoff). Each
 * helper returns its bundled version with isLatest=false when it fails: only a confirmed answer is used.
 */
export async function resolveWaVersion(
  logger: { info(obj: object, msg: string): void; warn(obj: object | string, msg?: string): void },
  lastGood?: WaVersion,
  sources: readonly { name: string; fetch: () => Promise<VersionResult> }[] = [
    { name: 'web.whatsapp.com', fetch: () => fetchLatestWaWebVersion() },
    { name: 'Baileys repository', fetch: () => fetchLatestBaileysVersion() },
  ],
): Promise<WaVersion | undefined> {
  for (const source of sources) {
    try {
      const r = await source.fetch();
      if (r.isLatest) {
        logger.info({ version: r.version.join('.'), from: source.name }, 'WhatsApp Web version');
        return r.version;
      }
    } catch {
      // try the next source
    }
  }
  logger.warn(
    lastGood ? { version: lastGood.join('.') } : {},
    lastGood
      ? 'Could not look up the WhatsApp Web version, keeping the last one'
      : 'Could not look up the WhatsApp Web version, using the bundled one',
  );
  return lastGood;
}

export async function startWhatsApp(options: WhatsAppOptions): Promise<WhatsAppConnection> {
  const { authDir, logger } = options;
  // Baileys 7.2 marks the file store deprecated in favour of SQLite, but still supports it.
  // We run a single bot process, and switching stores would mean migrating the live
  // WhatsApp session, so we keep it until we choose to move.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  let version = await resolveWaVersion(logger);

  // Our own messages, so WhatsApp can ask us to re-send them on decrypt retries.
  const sentStore = new TtlCache<proto.IMessage>(Number.POSITIVE_INFINITY, LIMITS.sentMessageStoreSize);
  const groupCache = new TtlCache<GroupMetadata>(CACHE_TTL_MS.groupMetadata, LIMITS.historyMaxChats);
  let retryDelay: number = TIMING.reconnectInitialMs;
  let closed = false;
  let open = false;
  let lastOpenAt = Date.now();
  let current: WASocket;

  const connect = (): WASocket => {
    const sock: WASocket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: logger.child({ module: 'baileys' }, { level: 'warn' }),
      browser: Browsers.ubuntu(WHATSAPP.browserName),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: (key) => Promise.resolve(key.id ? sentStore.get(key.id) : undefined),
      cachedGroupMetadata: async (jid) => {
        const hit = groupCache.get(jid);
        if (hit) return hit;
        const meta = await sock.groupMetadata(jid);
        groupCache.set(jid, meta);
        return meta;
      },
    });

    sock.ev.on('creds.update', () => void saveCreds());
    sock.ev.on('groups.update', (updates) => {
      for (const u of updates) if (u.id) groupCache.delete(u.id);
    });
    sock.ev.on('group-participants.update', ({ id }) => {
      groupCache.delete(id);
    });

    let pairingRequested = false;
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) void showLinkCode(sock, qr);
      if (connection === 'open') {
        open = true;
        metrics.whatsappConnected(true);
        lastOpenAt = Date.now();
        retryDelay = TIMING.reconnectInitialMs;
        logger.info(
          { id: sock.user?.id, lid: sock.user?.lid },
          `✅ WhatsApp connected. Waiting for "${options.trigger}" messages`,
        );
      }
      if (connection === 'close') {
        if (open) lastOpenAt = Date.now();
        open = false;
        metrics.whatsappConnected(false);
      }
      if (connection === 'close' && !closed) {
        const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          metrics.whatsappDisconnect('logged_out');
          logger.error(`Logged out from WhatsApp. Delete the "${authDir}" folder and start again to re-link.`);
          options.onFatal('logged-out');
          return;
        }
        if (code === DisconnectReason.connectionReplaced) {
          metrics.whatsappDisconnect('replaced');
          // Reconnecting would just kick the other copy off and start a loop.
          logger.error(
            'Another copy of the bot is connected with the same WhatsApp login (code 440). ' +
              'Stop the other copy (another terminal, PM2, Docker or server), then start this one again.',
          );
          options.onFatal('replaced');
          return;
        }
        metrics.whatsappDisconnect('other');
        metrics.whatsappReconnect();
        logger.warn({ code }, `Connection closed, reconnecting in ${retryDelay / 1000}s`);
        setTimeout(() => {
          // 405 = "client too old": WhatsApp stopped accepting our Web version. Look up the live one first.
          const ready = code === WA_CLIENT_TOO_OLD ? resolveWaVersion(logger, version) : Promise.resolve(version);
          void ready.then((v) => {
            version = v;
            if (!closed) current = connect();
          });
        }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, TIMING.reconnectMaxMs);
      }
    });

    const showLinkCode = async (socket: WASocket, qr: string) => {
      if (!options.pairingNumber) {
        console.log('\n📱 Scan with the phone: WhatsApp → Settings → Linked devices → Link a device\n');
        qrcode.generate(qr, { small: true });
        return;
      }
      if (pairingRequested || socket.authState.creds.registered) return;
      pairingRequested = true;
      try {
        const code = await socket.requestPairingCode(options.pairingNumber);
        console.log(
          `\n📱 Pairing code: ${code}\nOn the phone: WhatsApp → Linked devices → Link a device → "Link with phone number instead"\n`,
        );
      } catch (error) {
        logger.error({ error: messageOf(error) }, 'Could not request a pairing code');
      }
    };

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const m of messages) {
        if (m.key.fromMe && m.key.id && m.message) sentStore.set(m.key.id, m.message);
        // 'notify' = new incoming message (including ones the owner types on the phone); 'append' = sent by this bot.
        if (type !== 'notify') continue;
        options.onMessage(sock, m).catch((error: unknown) => {
          logger.error({ error: messageOf(error) }, 'message handler crashed');
        });
      }
    });

    return sock;
  };

  current = connect();
  return {
    get socket() {
      return current;
    },
    get isOpen() {
      return open;
    },
    get lastOpenAt() {
      return open ? Date.now() : lastOpenAt;
    },
    close() {
      closed = true;
      void current.end(undefined);
    },
  };
}
