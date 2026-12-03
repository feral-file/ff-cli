/**
 * Relay v2 connection reuse within one CLI command (feral-file#3597).
 *
 * Without a session, every relay v2 request opens its own socket and closes
 * it after the reply. An off-LAN cast of a large playlist sends two requests,
 * a getDeviceStatus and then the displayPlaylist, so it paid two TLS and
 * WebSocket handshakes. Worse, the second socket had not pinned the FF1, so
 * every chunk of the cast fanned out to all peers on the channel (the
 * Feral File app's retained socket among them) and waited for each to
 * acknowledge, or up to the fan-out grace, before the next chunk went.
 *
 * A RelaySession keeps one RelayClient per endpoint and channel for the life
 * of one command. The client pins the peer whose reply verified under the
 * enrolled profile (relay-client.ts), so the cast that follows the status
 * read goes to the FF1 alone. The Feral File app keeps one socket per FF1
 * for the same reason (ff-app DeviceRelayPool).
 *
 * Rules to keep when changing this:
 * - The command that creates a session closes it, on every path: an open
 *   WebSocket keeps the Node process alive.
 * - A request that did not end with a verified reply retires its client
 *   (secure-transport.ts sendViaV2), so the next request starts on a fresh
 *   socket instead of one whose peer stopped answering. The app retires a
 *   socket on the same condition.
 * - Sessions are not shared across commands or persisted: the pin is only
 *   trusted for as long as the socket that verified it stays open.
 */

import type { RelayClient } from '../relay-client';

/** V2Client is the part of RelayClient that the secure transport uses. */
export type V2Client = Pick<RelayClient, 'requestPrepared' | 'close' | 'isClosed'>;

/** V2ClientFactory opens a relay v2 client on one channel of one endpoint. */
export type V2ClientFactory = (endpoint: string, channelId: string) => V2Client;

/**
 * RelaySession hands out one open relay v2 client per endpoint and channel
 * until it is closed.
 */
export class RelaySession {
  private readonly clients = new Map<string, V2Client>();
  private closed = false;

  /**
   * client returns the open client for an endpoint and channel, creating one
   * when there is none or the last one closed itself (the pinned FF1 left,
   * the socket dropped).
   *
   * @param endpoint - Relay v2 origin
   * @param channelId - The FF1's keyed channel
   * @param create - Opens a new client
   * @returns The client to send on
   * @throws {Error} When the session is closed, or create throws
   */
  client(endpoint: string, channelId: string, create: V2ClientFactory): V2Client {
    if (this.closed) {
      throw new Error('Relay session closed');
    }
    const key = `${endpoint} ${channelId}`;
    const current = this.clients.get(key);
    if (current && !current.isClosed) {
      return current;
    }
    const client = create(endpoint, channelId);
    this.clients.set(key, client);
    return client;
  }

  /**
   * retire closes a client now and forgets it, so the next request on its
   * channel opens a new one.
   *
   * @param client - A client this session handed out
   */
  retire(client: V2Client): void {
    for (const [key, held] of this.clients) {
      if (held === client) {
        this.clients.delete(key);
      }
    }
    client.close();
  }

  /** close closes every client and refuses later requests. */
  close(): void {
    this.closed = true;
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}
