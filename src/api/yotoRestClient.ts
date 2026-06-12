/**
 * Thin typed REST wrapper over api.yotoplay.com using the global fetch.
 *
 * Takes an access-token provider so a reactive 401 can trigger exactly one
 * refresh (through AuthSession's mutex) and retry. Authorization headers are
 * never logged; only redacted forms are.
 */
import { API_BASE } from '../settings.js';
import type { Device, DeviceListResponse, DeviceStatus } from './types.js';

export interface TokenProvider {
  getAccessToken(): Promise<string>;
  forceRefresh(): Promise<string>;
}

export class YotoRestClient {
  constructor(
    private readonly auth: TokenProvider,
    private readonly log: (msg: string) => void = () => {},
  ) {}

  private async request<T>(path: string): Promise<T> {
    const doFetch = async (token: string): Promise<Response> =>
      fetch(`${API_BASE}${path}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });

    let token = await this.auth.getAccessToken();
    let res = await doFetch(token);

    // Reactive refresh on a single 401, then retry once.
    if (res.status === 401) {
      this.log(`GET ${path} → 401; refreshing and retrying once`);
      token = await this.auth.forceRefresh();
      res = await doFetch(token);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GET ${path} → ${res.status} ${body.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  /** Discovery. Returns the raw device list. (spec §6.1) */
  async getDevicesMine(): Promise<Device[]> {
    const data = await this.request<DeviceListResponse>('/device-v2/devices/mine');
    return data.devices ?? [];
  }

  /** Player config (name/firmware) at startup. */
  getConfig(deviceId: string): Promise<unknown> {
    return this.request(`/device-v2/${encodeURIComponent(deviceId)}/config`);
  }

  /**
   * Deprecated status endpoint — bootstrap + temperature only. May vanish; the
   * caller must degrade gracefully. (spec §6.1, CLAUDE.md gotchas)
   */
  getStatus(deviceId: string): Promise<DeviceStatus> {
    return this.request<DeviceStatus>(`/device-v2/${encodeURIComponent(deviceId)}/status`);
  }
}
