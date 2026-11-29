import { connect, type Socket } from 'node:net';
import { unixPeerPid } from '../core/unix-peer.ts';
import WebSocket from 'ws-node';
import { z } from 'zod';

const responseSchema = z.object({
  id: z.number().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
});

export type NotificationListener = (method: string, params: unknown) => void;

export class CodexRpcError extends Error {
  readonly reason?:
    | 'managed_policy'
    | 'state_database'
    | 'auth_changed'
    | 'auth_required'
    | 'api_key_auth'
    | 'account_pending'
    | 'no_relay';
  constructor(
    readonly code: number,
    providerText?: string,
  ) {
    super('Codex rejected the app-server request (' + code + ').');
    // Keep only fixed errors from the native Remote Control protocol.
    switch (providerText) {
      case 'remote control is disabled by managed requirements':
        this.reason = 'managed_policy';
        break;
      case 'remote control cannot be enabled because sqlite state db is unavailable':
        this.reason = 'state_database';
        break;
      case 'remote control requires ChatGPT authentication':
        this.reason = 'auth_required';
        break;
      case 'remote control requires ChatGPT authentication; API key auth is not supported':
        this.reason = 'api_key_auth';
        break;
      case 'remote control enrollment is waiting for a ChatGPT account id':
        this.reason = 'account_pending';
        break;
      case 'remote control account changed during enrollment':
      case 'remote control authentication changed':
        this.reason = 'auth_changed';
        break;
      case 'remote control is unavailable for this app-server':
        this.reason = 'no_relay';
        break;
    }
  }
}

export class AppServer {
  peerPid?: number;
  providerVersion?: string;
  codexHome?: string;
  private sequence = 0;
  private readonly notificationListeners = new Set<NotificationListener>();
  private readonly closeListeners = new Set<(error: Error) => void>();
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private constructor(
    private readonly socket: WebSocket,
    private readonly timeoutMs: number,
  ) {
    socket.on('message', (raw) => {
      try {
        const message = responseSchema.parse(JSON.parse(raw.toString()));
        if (message.id === undefined) {
          if (message.method !== undefined)
            for (const listener of this.notificationListeners)
              listener(message.method, message.params);
          return;
        }
        const call = this.pending.get(message.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.pending.delete(message.id);
        if (message.error)
          call.reject(new CodexRpcError(message.error.code, message.error.message));
        else call.resolve(message.result);
      } catch {
        this.close(new Error('Codex returned an invalid JSON-RPC response.'));
      }
    });
    socket.on('error', (error) => this.close(error));
    socket.on('close', () => this.close(new Error('Codex app-server connection closed.')));
  }

  static async connect(
    socketPath: string,
    version: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AppServer> {
    options.signal?.throwIfAborted();
    let endpoint: Socket | undefined;
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => (endpoint = connect(socketPath)),
      perMessageDeflate: false,
      handshakeTimeout: options.timeoutMs ?? 10_000,
      maxPayload: 1024 * 1024,
    });
    const client = new AppServer(socket, options.timeoutMs ?? 15_000);
    const abort = () => client.close(new Error('Codex request canceled.'));
    options.signal?.addEventListener('abort', abort, { once: true });
    socket.once('close', () => options.signal?.removeEventListener('abort', abort));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    try {
      client.peerPid = unixPeerPid(endpoint);
      const info = await client.request('initialize', {
        clientInfo: { name: 'dojo', version },
        capabilities: { experimentalApi: true },
      });
      const response = z
        .object({ userAgent: z.string().optional(), codexHome: z.string().optional() })
        .safeParse(info);
      if (response.success) {
        client.providerVersion = /^[^\s/]+\/(\d+\.\d+\.\d+)(?=\s|$)/.exec(
          response.data.userAgent ?? '',
        )?.[1];
        client.codexHome = response.data.codexHome;
      }
      await new Promise<void>((resolve, reject) =>
        socket.send(JSON.stringify({ method: 'initialized', params: {} }), (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  request(method: string, params: unknown = {}, timeoutMs = this.timeoutMs): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        reject(new Error('Codex app-server is disconnected.'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  onNotification(listener: NotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(error = new Error('Codex app-server connection closed.')): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
    if (this.socket.readyState !== WebSocket.CLOSED) this.socket.terminate();
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener(error);
    this.closeListeners.clear();
    this.notificationListeners.clear();
  }
}
