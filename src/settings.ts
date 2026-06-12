/**
 * Shared constants for the Yoto integration.
 *
 * These values are lifted verbatim into the Homebridge plugin in M2, so keep
 * them authoritative. All endpoints/URLs verified against yoto.dev (2026-06-12).
 */

/**
 * Homebridge registration identifiers.
 * - PLATFORM_NAME must equal `config.schema.json`'s `pluginAlias` and the
 *   `platform` key users put in their Homebridge config.
 * - PLUGIN_NAME must equal the npm package `name`; it is the first arg to
 *   register/unregister PlatformAccessories calls.
 */
export const PLATFORM_NAME = 'YotoPlayer';
export const PLUGIN_NAME = 'homebridge-yoto-player';

/** OAuth identity host (Auth0). */
export const AUTH_BASE = 'https://login.yotoplay.com';
export const AUTHORIZE_URL = `${AUTH_BASE}/authorize`;
export const TOKEN_URL = `${AUTH_BASE}/oauth/token`;

/** REST API host. Also the OAuth `audience`. */
export const API_BASE = 'https://api.yotoplay.com';
export const AUDIENCE = API_BASE;

/**
 * Loopback redirect. MUST be registered on the OAuth app exactly as written.
 * Port is fixed because it is baked into the registered redirect URI.
 */
export const REDIRECT_HOST = '127.0.0.1';
export const REDIRECT_PORT = 8787;
export const REDIRECT_URI = `http://${REDIRECT_HOST}:${REDIRECT_PORT}/callback`;

/**
 * Scopes for M1.
 *
 * M1 FINDING (corrects spec §4.2): `family:device-status:view` does NOT exist
 * in the Yoto developer dashboard — requesting it fails with access_denied
 * ("scopes that have not been pre-approved"). The actual grantable scopes are:
 *   family:library:view, family:library:manage, user:content:view,
 *   user:icons:manage, user:content:manage, family:devices:view,
 *   family:devices:control, family:view, offline_access
 * Device status is covered by `family:devices:view` (+ the deprecated REST
 * status endpoint). If REST `GET /device-v2/{id}/status` later 403s, add
 * `family:view` and re-record.
 *
 * `family:library:view` is intentionally omitted — only needed for the
 * card-picker (M4). Request the minimum so the consent screen stays honest.
 */
export const SCOPES = [
  'family:devices:view',
  'family:devices:control',
  'offline_access',
].join(' ');

/**
 * AWS IoT broker (eu-west-2). The `/mqtt` path is required for the wss
 * websocket transport. (yoto.dev players-mqtt/connecting-to-players)
 */
export const BROKER_URL =
  'wss://aqrphjqbp3u2z-ats.iot.eu-west-2.amazonaws.com/mqtt';

/** Custom authorizer name embedded in the MQTT username. */
export const MQTT_AUTHORIZER = 'PublicJWTAuthorizer';

/** Proactively refresh the access token this many seconds before `exp`. */
export const TOKEN_REFRESH_BUFFER_SECONDS = 60;

/** Slow poll for device/{id}/data/status (never pushed spontaneously, spec §6.2). */
export const STATUS_REQUEST_SECONDS = 60;
