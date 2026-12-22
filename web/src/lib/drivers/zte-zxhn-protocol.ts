import type { Band, Device, GuestWifi, Overview, ScheduledBlock, ScheduledBlockInput, WanConnection, WifiNetwork } from "../router/types";

/**
 * Pure protocol helpers for the ZTE ZXHN Lua/XML web UI: XML shapes, token
 * extraction, the login hash and encoded-field decoding. Kept free of
 * transport and UI concerns so the wire format can be tested on fixtures.
 */

export type Fields = Record<string, string>;

export function decodeXmlText(s: string): string {
  return s
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => {
      const code = parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#(\d+);/g, (whole, dec) => {
      const code = Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

/** Instances of one XML object, as ParaName -> ParaValue maps. */
export function xmlInstances(body: string, object: string): Fields[] {
  const block = body.match(new RegExp(`<${object}>([\\s\\S]*?)</${object}>`))?.[1];
  if (!block) return [];
  const out: Fields[] = [];
  for (const instance of block.matchAll(/<Instance>([\s\S]*?)<\/Instance>/g)) {
    const fields: Fields = {};
    const pairs = [...instance[1].matchAll(/<ParaName>([\s\S]*?)<\/ParaName>\s*<ParaValue>([\s\S]*?)<\/ParaValue>/g)];
    for (const [, name, value] of pairs) fields[decodeXmlText(name)] = decodeXmlText(value);
    if (Object.keys(fields).length) out.push(fields);
  }
  return out;
}

/** Field names the firmware marked as encoded, from <encode>A,B</encode>. */
export function encodedFields(body: string): Set<string> {
  const out = new Set<string>();
  for (const m of body.matchAll(/<encode>([\s\S]*?)<\/encode>/g)) {
    for (const name of decodeXmlText(m[1]).split(",")) if (name.trim()) out.add(name.trim());
  }
  return out;
}

/** The IF_ERRORSTR value of a menuData reply, if it carries one. */
export function xmlErrorValue(body: string): string | undefined {
  const err = body.match(/<IF_ERRORSTR>([\s\S]*?)<\/IF_ERRORSTR>/)?.[1];
  return err === undefined ? undefined : decodeXmlText(err);
}

function unescapeJsHex(raw: string): string {
  return raw.replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Reads a _sessionTOKEN-style value out of shell/menuView HTML or XML. */
export function extractToken(body: string, name: string): string | undefined {
  const assigned = body.match(new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`))?.[1];
  if (assigned) return unescapeJsHex(assigned).trim() || undefined;
  const tagged = body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];
  if (tagged) return unescapeJsHex(decodeXmlText(tagged)) || undefined;
  const para = body.match(
    new RegExp(`<ParaName>${name}</ParaName>\\s*<ParaValue>([\\s\\S]*?)</ParaValue>`),
  )?.[1];
  if (para) return unescapeJsHex(decodeXmlText(para)) || undefined;
  const input = body.match(new RegExp(`(?:name|id)=["']${name}["'][^>]*value=["']([^"']+)["']`))?.[1];
  if (input) return unescapeJsHex(input).trim() || undefined;
  return undefined;
}

/** Model name from the login banner, e.g. "Welcome to F679L. Please login." */
export function probeModel(body: string): string | undefined {
  return body.match(/Welcome to ([A-Za-z0-9]+)\. Please login/i)?.[1].toUpperCase();
}

async function sha256Bytes(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function sha256Hex(text: string): Promise<string> {
  return [...(await sha256Bytes(text))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(s: string): Uint8Array | null {
  const compact = s.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  try {
    const bin = atob(compact);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function printableText(bytes: Uint8Array): string | undefined {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const plain = bytes.slice(0, end);
  // WPA passphrases are printable ASCII. Anything else means the field was
  // decoded with the wrong token (or was never base64), so show nothing
  // rather than garbage or ciphertext.
  if (!plain.length || plain.some((b) => b < 0x20 || b > 0x7e)) return undefined;
  return new TextDecoder().decode(plain);
}

/**
 * Decrypts a getEncode field: AES-256-CBC, zero padding,
 * key = SHA256(_sessionTmpToken), iv = SHA256(reverse(_sessionTmpToken))[0..16].
 *
 * WebCrypto only accepts PKCS#7 padding, so an extra block is appended whose
 * decryption is sixteen 0x10 bytes; that makes the padding check pass and
 * leaves the zero-padded plaintext untouched.
 */
export async function decodeEncodedField(raw: string, tmpToken: string): Promise<string | undefined> {
  const cipher = base64ToBytes(raw);
  if (!cipher || cipher.length === 0 || cipher.length % 16 !== 0) return undefined;
  try {
    const keyBytes = await sha256Bytes(tmpToken);
    const iv = (await sha256Bytes([...tmpToken].reverse().join(""))).slice(0, 16);
    const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, "AES-CBC", false, [
      "encrypt",
      "decrypt",
    ]);
    const lastBlock = cipher.slice(-16);
    const padPlain = Uint8Array.from(lastBlock, (b) => b ^ 0x10);
    const padCipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, key, padPlain as BufferSource),
    ).slice(0, 16);
    const joined = new Uint8Array(cipher.length + 16);
    joined.set(cipher);
    joined.set(padCipher, cipher.length);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-CBC", iv: iv as BufferSource }, key, joined as BufferSource),
    );
    return printableText(plain);
  } catch {
    return undefined;
  }
}

/** Random decimal digits, matching the firmware JS randomNum(16). */
export function randomDigitString(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length))) {
      if (b < 250 && out.length < length) out += String(b % 10);
    }
  }
  return out;
}

/**
 * Encrypts a setEncode field: AES-256-CBC, zero padding,
 * key = SHA256(cryptoKey), iv = SHA256(cryptoIv)[0..16]. The key and IV
 * seeds travel in the RSA-wrapped `encode` form field.
 *
 * WebCrypto only encrypts with PKCS#7 padding, so CBC is chained by hand:
 * encrypting one block with a zero IV appends a padding block, and the
 * first block out is exactly the CBC block wanted.
 */
export async function encodeEncodedField(
  value: string,
  cryptoKey: string,
  cryptoIv: string,
): Promise<string> {
  if (!value) return "";
  const plain = new TextEncoder().encode(value);
  const paddedLength = Math.max(16, Math.ceil(plain.length / 16) * 16);
  const padded = new Uint8Array(paddedLength);
  padded.set(plain);
  const key = await crypto.subtle.importKey(
    "raw",
    (await sha256Bytes(cryptoKey)) as BufferSource,
    "AES-CBC",
    false,
    ["encrypt"],
  );
  let previous: Uint8Array = (await sha256Bytes(cryptoIv)).slice(0, 16);
  const cipher = new Uint8Array(paddedLength);
  for (let offset = 0; offset < paddedLength; offset += 16) {
    const block = Uint8Array.from(padded.slice(offset, offset + 16), (b, i) => b ^ previous[i]);
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, key, block as BufferSource),
    );
    previous = encrypted.slice(0, 16);
    cipher.set(previous, offset);
  }
  let bin = "";
  for (const b of cipher) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function clean(value?: string): string | undefined {
  const v = value?.trim();
  if (!v || v === "NULL" || v === "0.0.0.0" || v === "::") return undefined;
  return v;
}

// Kept local (instead of router/util) so this module stays dependency-free
// and its fixture tests can run under plain Node type stripping.
export function normalizeMac(input: string): string | null {
  const hex = input.toLowerCase().replace(/[^0-9a-f]/g, "");
  if (hex.length !== 12) return null;
  return hex.match(/.{2}/g)!.join(":");
}

function parseNumber(s?: string): number | undefined {
  const m = s?.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : undefined;
}

export function fmtDuration(totalSeconds?: number): string | undefined {
  if (totalSeconds === undefined || !Number.isFinite(totalSeconds) || totalSeconds <= 0) return undefined;
  const d = Math.floor(totalSeconds / 86400);
  const h = Math.floor((totalSeconds % 86400) / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  return [d && `${d}d`, (d || h) && `${h}h`, `${m}m`].filter(Boolean).join(" ");
}

export function parseDevices(wlanBody: string, lanBody: string): Device[] {
  const devices = new Map<string, Device>();
  for (const f of xmlInstances(lanBody, "OBJ_ACCESSDEV_ID")) {
    const mac = normalizeMac(f.MACAddress ?? "");
    if (!mac) continue;
    devices.set(mac, {
      mac,
      hostname: clean(f.HostName),
      ipv4: clean(f.IPAddress),
      ipv6: clean(f.IPV6Address),
      medium: "wired",
      online: true,
      blocked: false,
    });
  }
  for (const f of xmlInstances(wlanBody, "OBJ_WLAN_AD_ID")) {
    const mac = normalizeMac(f.MACAddress ?? "");
    if (!mac) continue;
    const ap = Number(`${f.AliasName ?? ""} ${f._InstID ?? ""}`.match(/AP(\d+)/i)?.[1] ?? 0);
    const txRate = parseNumber(f.TxRate);
    devices.set(mac, {
      mac,
      hostname: clean(f.HostName),
      ipv4: clean(f.IPAddress),
      ipv6: clean(f.IPV6Address),
      medium: "wifi",
      band: ap >= 5 ? "5GHz" : "2.4GHz",
      online: true,
      blocked: false,
      signal: parseNumber(f.RSSI),
      linkMbps: txRate ? Math.round(txRate / 1000) : undefined,
    });
  }
  return [...devices.values()];
}

function securityLabel(fields: Fields): string {
  const beacon = (fields.BeaconType ?? "").toLowerCase();
  if (!beacon || beacon === "none" || beacon === "open") return "Open (no password)";
  if (beacon === "basic" || beacon === "wep") return "WEP";
  if (beacon === "wpaand11iandwpa3") return "WPA/WPA2/WPA3-Personal";
  if (beacon === "11iandwpa3") return "WPA2/WPA3-Personal";
  if (beacon === "wpa3") return "WPA3-Personal";
  if (beacon === "wpaand11i") return "WPA/WPA2-Personal";
  if (beacon === "11i") return "WPA2-Personal";
  if (beacon === "wpa") return "WPA-Personal";
  return fields.BeaconType ?? "Open (no password)";
}

/** True for WPA-family PSK networks; open and WEP write differently. */
export function isPskBeacon(beaconType?: string): boolean {
  return !!beaconType && !/^(none|open|basic|wep)$/i.test(beaconType.trim());
}

export interface WifiSsidConfig {
  id: string;
  band: Band;
  /** Radio instance this SSID sits on, e.g. DEV.WIFI.RD1. */
  radioId: string;
  /** Whether that radio is on; a disabled radio cannot broadcast the SSID. */
  radioEnabled: boolean;
  /** Raw OBJ_WLANAP_ID fields, preserved verbatim on write. */
  fields: Fields;
  pskId: string;
  rawPassword?: string;
  /** The XML marked KeyPassphrase as getEncode-protected. */
  passwordEncoded: boolean;
}

export type MainWifiConfig = WifiSsidConfig;

function apNumber(id: string): number {
  const n = Number(id.match(/\.AP(\d+)$/i)?.[1]);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/** Every SSID config from wlan_wlansssidconf_lua.lua, in AP-number order. */
export function parseWifiSsidConfigs(body: string): WifiSsidConfig[] {
  const radios = new Map(xmlInstances(body, "OBJ_WLANSETTING_ID").map((f) => [f._InstID, f]));
  const pskByAp = new Map<string, { id: string; raw?: string }>();
  for (const f of xmlInstances(body, "OBJ_WLANPSK_ID")) {
    const apId = (f._InstID ?? "").replace(/\.PSK\d+$/i, "");
    if (apId && f._InstID) pskByAp.set(apId, { id: f._InstID, raw: f.KeyPassphrase || undefined });
  }

  const passwordEncoded = encodedFields(body).has("KeyPassphrase");
  return xmlInstances(body, "OBJ_WLANAP_ID")
    .filter((f) => f._InstID)
    .map((f) => {
      const radio = radios.get(f.WLANViewName ?? "");
      const band: Band = radio?.Band === "5GHz" || f.WLANViewName === "DEV.WIFI.RD2" ? "5GHz" : "2.4GHz";
      const id = f._InstID!;
      const psk = pskByAp.get(id);
      return {
        id,
        band,
        radioId: f.WLANViewName || (band === "5GHz" ? "DEV.WIFI.RD2" : "DEV.WIFI.RD1"),
        radioEnabled: radio?.RadioStatus !== "0",
        fields: f,
        pskId: psk?.id ?? `${id}.PSK1`,
        rawPassword: psk?.raw,
        passwordEncoded,
      } satisfies WifiSsidConfig;
    })
    .sort((a, b) => apNumber(a.id) - apNumber(b.id) || a.id.localeCompare(b.id));
}

/**
 * The main SSID config per band. AP1/AP5 are the main networks on the
 * F679L (SSID1/SSID5 in the router's own page); falls back to the first
 * AP on the radio if a firmware numbers them differently.
 */
export function parseMainWifiConfigs(body: string): MainWifiConfig[] {
  const all = parseWifiSsidConfigs(body);
  const configs: MainWifiConfig[] = [];
  for (const band of ["2.4GHz", "5GHz"] as Band[]) {
    const aps = all.filter((c) => c.band === band);
    if (!aps.length) continue;
    const canonical = band === "5GHz" ? "DEV.WIFI.AP5" : "DEV.WIFI.AP1";
    configs.push(aps.find((c) => c.id === canonical) ?? aps[0]);
  }
  return configs;
}

/**
 * Guest SSID slots: the extra APs beside the main network on each band,
 * paired by order (F679L: SSID2+SSID6, SSID3+SSID7, SSID4+SSID8). The
 * router has no dedicated guest menu; these spare SSIDs are the guest
 * networks, confirmed editable for the unifiber account on a real F679L.
 */
export function guestSsidConfigs(body: string): WifiSsidConfig[][] {
  const mainIds = new Set(parseMainWifiConfigs(body).map((c) => c.id));
  const all = parseWifiSsidConfigs(body);
  const extras = (band: Band) => all.filter((c) => c.band === band && !mainIds.has(c.id));
  const byBand = [extras("2.4GHz"), extras("5GHz")];
  const slots: WifiSsidConfig[][] = [];
  for (let i = 0; i < Math.max(byBand[0].length, byBand[1].length); i++) {
    const slot = byBand.map((list) => list[i]).filter((c): c is WifiSsidConfig => !!c);
    if (slot.length) slots.push(slot);
  }
  return slots;
}

/** One guest slot as the Guest Pass UI reads it; undefined when absent. */
export async function parseGuestWifi(
  body: string,
  slot: number,
  tmpToken?: string,
): Promise<GuestWifi | undefined> {
  const slots = guestSsidConfigs(body);
  const configs = slots[slot];
  if (!configs?.length) return undefined;
  const broadcasting = configs.filter((c) => c.fields.Enable === "1" && c.radioEnabled);
  const shown = broadcasting[0] ?? configs[0];
  const isolation = (broadcasting.length ? broadcasting : configs)
    .map((c) => c.fields.VapIsolationEnable)
    .filter((v) => v !== undefined);
  const maxUserNum = Number(shown.fields.MaxUserNum);
  return {
    enabled: broadcasting.length > 0,
    ssid: shown.fields.ESSID || undefined,
    password: await decodeWifiPassword(shown, tmpToken),
    bands: broadcasting.map((c) => c.band),
    availableBands: configs.map((c) => c.band),
    isolated: isolation.length ? isolation.every((v) => v === "1") : undefined,
    // The SSID page sends no isolation or device-limit field (F679L
    // capture), so RouterDeck reports those values but cannot change them.
    canIsolate: false,
    maxDevices: Number.isFinite(maxUserNum) && maxUserNum > 0 ? maxUserNum : undefined,
    networkSlots: slots.length,
    slot,
  };
}

/** Decodes a stored KeyPassphrase; never returns the ciphertext itself. */
export async function decodeWifiPassword(
  config: MainWifiConfig,
  tmpToken?: string,
): Promise<string | undefined> {
  const raw = config.rawPassword;
  if (!raw || !isPskBeacon(config.fields.BeaconType)) return undefined;
  if (!config.passwordEncoded) return raw;
  // Encoded fields are AES ciphertext on current firmware and plain
  // base64 on older builds.
  if (tmpToken) {
    const decoded = await decodeEncodedField(raw, tmpToken);
    if (decoded) return decoded;
  }
  const bytes = base64ToBytes(raw);
  return bytes ? printableText(bytes) : undefined;
}

export async function parseWifiNetworks(body: string, tmpToken?: string): Promise<WifiNetwork[]> {
  const radios = new Map(xmlInstances(body, "OBJ_WLANSETTING_ID").map((f) => [f._InstID, f]));
  const networks: WifiNetwork[] = [];
  for (const config of parseMainWifiConfigs(body)) {
    const f = config.fields;
    const editable = isPskBeacon(f.BeaconType);
    networks.push({
      id: config.id,
      band: config.band,
      enabled: f.Enable === "1" && radios.get(f.WLANViewName ?? "")?.RadioStatus !== "0",
      ssid: f.ESSID ?? "",
      password: await decodeWifiPassword(config, tmpToken),
      security: securityLabel(f),
      hidden: f.ESSIDHideEnable === "1",
      // SSID/password writes need a PSK network. The radio toggle only
      // makes sense while the SSID itself is enabled: turning the radio
      // on cannot revive a disabled SSID, so the switch stays locked.
      editable: { ssid: editable, password: editable, enabled: f.Enable === "1" },
    });
  }
  return networks;
}

export interface RouterStatus {
  model?: string;
  firmware?: string;
  hardware?: string;
  uptime?: string;
  cpuPercent?: number;
  memoryPercent?: number;
}

export function parseRouterStatus(body: string): RouterStatus {
  const info = xmlInstances(body, "OBJ_DEVINFO_ID")[0] ?? {};
  const usage = xmlInstances(body, "OBJ_CPUMEMUSAGE_ID")[0] ?? {};
  const power = xmlInstances(body, "OBJ_POWERONTIME_ID")[0] ?? {};
  const cpuValues = [parseNumber(usage.CpuUsage1), parseNumber(usage.CpuUsage2)].filter(
    (v): v is number => v !== undefined,
  );
  return {
    model: clean(info.ModelName),
    firmware: clean(info.SoftwareVer),
    hardware: clean(info.HardwareVer),
    uptime: fmtDuration(parseNumber(power.PowerOnTime)),
    cpuPercent: cpuValues.length
      ? Math.round(cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length)
      : undefined,
    memoryPercent: parseNumber(usage.MemUsage),
  };
}

export interface WanStatus {
  wan: WanConnection[];
  internet?: WanConnection;
  dns: string[];
}

export function parseWanStatus(body: string): WanStatus {
  const rows = xmlInstances(body, "ID_WAN_COMFIG");
  const wan: WanConnection[] = rows.map((f) => {
    const name = clean(f.WANCName) ?? "WAN";
    const kind = /voice|voip/i.test(name)
      ? "voice"
      : /iptv|tv/i.test(name)
        ? "iptv"
        : /internet|inet/i.test(name)
          ? "internet"
          : "other";
    return {
      name,
      kind,
      protocol: clean(f.TransType) ?? clean(f.Addressingtype) ?? clean(f.linkMode) ?? "IP",
      ipv4: clean(f.IPAddress),
      gateway: clean(f.GateWay),
      up: /connected/i.test(f.ConnStatus ?? ""),
      uptime: fmtDuration(parseNumber(f.UpTime)),
      vlan: name.match(/VID_(\d+)/i)?.[1],
    } satisfies WanConnection;
  });
  // The TR-069 management connection is never the internet connection,
  // even when it is the only one reporting Connected.
  const internet =
    wan.find((w) => w.kind === "internet") ??
    wan.find((w) => w.up && !/tr069|mng|management/i.test(w.name));
  const fields = internet ? rows[wan.indexOf(internet)] : undefined;
  const dns = [fields?.DNS1, fields?.DNS2, fields?.DNS3]
    .map(clean)
    .filter((d): d is string => !!d);
  return { wan, internet, dns };
}

// ------------------------------------------------------------------ writes
// menuData POSTs carry an integrity header on firmware with IntegCheck:
//   Check: RSA-PKCS1v15-encrypt(hex(SHA256(form body))) as base64
// using the RSA public key the shell page embeds for its own JS. Field
// order in the body matters because the digest covers the exact bytes.

export type FormField = readonly [string, string];

/** Serializes fields the way the firmware's own JS does (encodeURIComponent). */
export function encodeFormBody(fields: readonly FormField[]): string {
  return fields.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
}

export interface ShellCrypto {
  integCheck: boolean;
  /** commConf setEncode, when the shell stated it. */
  setEncode?: boolean;
  rsaPem?: string;
  /** True only when commConf itself stated the flag, not inferred. */
  explicit?: boolean;
}

/** The RSA public key embedded in the shell page JS, if it carries one. */
export function extractRsaPem(body: string): string | undefined {
  const begin = "-----BEGIN PUBLIC KEY-----";
  const end = "-----END PUBLIC KEY-----";
  const start = body.indexOf(begin);
  if (start < 0) return undefined;
  const stop = body.indexOf(end, start);
  if (stop < 0) return undefined;
  return body.slice(start, stop + end.length).replace(/\\r\\n|\\n/g, "\n");
}

/**
 * Reads the write-protection flags from a shell/menuView page. Returns
 * undefined for bodies that say nothing either way (menuData XML, login
 * JSON), so callers keep whatever an earlier page established. A page that
 * mentions the crypto machinery without a readable commConf is treated as
 * protected; a plain ZTE shell without any marker is plaintext firmware.
 */
export function detectShellCrypto(body: string): ShellCrypto | undefined {
  const rsaPem = extractRsaPem(body);
  const commConf = body.match(/commConf\s*=\s*JSON\.parse\(\s*(['"])([\s\S]*?)\1\s*\)/)?.[2];
  if (commConf) {
    try {
      const flags = JSON.parse(commConf) as Record<string, unknown>;
      return {
        integCheck: flags.IntegCheck !== false,
        setEncode: typeof flags.setEncode === "boolean" ? flags.setEncode : undefined,
        rsaPem,
        explicit: true,
      };
    } catch {
      return { integCheck: true, rsaPem };
    }
  }
  if (rsaPem || /setEncode|getEncode|IntegCheck|asyEncode|encodeParaValue/.test(body)) {
    return { integCheck: true, rsaPem };
  }
  if (/_sessionTmpToken|_sessionTOKEN|menuView|menuData|login_entry/.test(body)) {
    return { integCheck: false };
  }
  return undefined;
}

/**
 * Fallback for protected firmware whose shell does not expose the key: the
 * public key ZTE embeds in this UI family's JS. It is a public key, the
 * same for every unit, and only ever used to encrypt towards the router.
 */
export const FALLBACK_RSA_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAodPTerkUVCYmv28SOfRV
7UKHVujx/HjCUTAWy9l0L5H0JV0LfDudTdMNPEKloZsNam3YrtEnq6jqMLJV4ASb
1d6axmIgJ636wyTUS99gj4BKs6bQSTUSE8h/QkUYv4gEIt3saMS0pZpd90y6+B/9
hZxZE/RKU8e+zgRqp1/762TB7vcjtjOwXRDEL0w71Jk9i8VUQ59MR1Uj5E8X3WIc
fYSK5RWBkMhfaTRM6ozS9Bqhi40xlSOb3GBxCmliCifOJNLoO9kFoWgAIw5hkSIb
GH+4Csop9Uy8VvmmB+B3ubFLN35qIa5OG5+SDXn4L7FeAA5lRiGxRi8tsWrtew8w
nwIDAQAB
-----END PUBLIC KEY-----`;

// WebCrypto cannot do RSAES-PKCS1-v1_5 encryption (only OAEP), and that is
// the padding the firmware's JSEncrypt uses, so the RSA step is done with
// BigInt directly: parse the SPKI key, pad, modexp.

interface DerNode {
  tag: number;
  value: Uint8Array;
  children?: DerNode[];
}

function readDer(bytes: Uint8Array, offset: number): { node: DerNode; next: number } {
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let pos = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[pos++];
  }
  const value = bytes.slice(pos, pos + length);
  const node: DerNode = { tag, value };
  if (tag === 0x30) {
    node.children = [];
    let inner = 0;
    while (inner < value.length) {
      const child = readDer(value, inner);
      node.children.push(child.node);
      inner = child.next;
    }
  }
  return { node, next: pos + length };
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n;
}

function parseRsaPublicKey(pem: string): { modulus: bigint; exponent: bigint; size: number } {
  const der = base64ToBytes(pem.replace(/-----[^-]+-----/g, ""));
  if (!der) throw new Error("Unreadable router RSA key.");
  // SubjectPublicKeyInfo: SEQUENCE { algorithm, BIT STRING { RSAPublicKey } }
  const spki = readDer(der, 0).node;
  const bitString = spki.children?.[1];
  if (!bitString || bitString.tag !== 0x03) throw new Error("Unreadable router RSA key.");
  const key = readDer(bitString.value.slice(1), 0).node; // skip unused-bits byte
  const [modulusNode, exponentNode] = key.children ?? [];
  if (!modulusNode || !exponentNode) throw new Error("Unreadable router RSA key.");
  const modulusBytes = modulusNode.value[0] === 0 ? modulusNode.value.slice(1) : modulusNode.value;
  return {
    modulus: bytesToBigInt(modulusBytes),
    exponent: bytesToBigInt(exponentNode.value),
    size: modulusBytes.length,
  };
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

/** RSAES-PKCS1-v1_5 encryption, base64 out, matching JSEncrypt.encrypt. */
export function rsaEncryptBase64(pem: string, plaintext: string): string {
  const { modulus, exponent, size } = parseRsaPublicKey(pem);
  const message = new TextEncoder().encode(plaintext);
  if (message.length > size - 11) throw new Error("Value too long for the router RSA key.");
  const padded = new Uint8Array(size);
  padded[1] = 2;
  const psLength = size - message.length - 3;
  const ps = new Uint8Array(psLength);
  crypto.getRandomValues(ps);
  for (let i = 0; i < psLength; i++) {
    while (ps[i] === 0) ps[i] = crypto.getRandomValues(new Uint8Array(1))[0];
  }
  padded.set(ps, 2);
  padded[size - message.length - 1] = 0;
  padded.set(message, size - message.length);
  const cipher = modPow(bytesToBigInt(padded), exponent, modulus);
  const out = new Uint8Array(size);
  let rest = cipher;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  let bin = "";
  for (const b of out) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The Check integrity header for one serialized form body. */
export async function integrityCheckHeader(body: string, pem: string): Promise<string> {
  return rsaEncryptBase64(pem, await sha256Hex(body));
}

// ------------------------------------------------------- WLAN MAC filtering
// Per-SSID policy (Disabled | Ban | Allow) plus MAC rules per SSID.
// Blocking a device means: a rule for its MAC on each main SSID, with those
// SSIDs' policy set to Ban. Other SSIDs keep whatever policy they had.

export type MacFilterMode = "Disabled" | "Ban" | "Allow";

export interface MacFilterPolicy {
  ssidId: string;
  alias: string;
  band: Band;
  mode: MacFilterMode;
}

export interface MacFilterRule {
  id: string;
  mac: string;
  name: string;
  interfaceId: string;
}

export function parseMacFilterPolicies(body: string): MacFilterPolicy[] {
  const radios = new Map(xmlInstances(body, "OBJ_WLANSETTING_ID").map((f) => [f._InstID, f]));
  const policies: MacFilterPolicy[] = [];
  for (const f of xmlInstances(body, "OBJ_WLANAP_ID")) {
    const ssidId = f._InstID?.trim();
    if (!ssidId) continue;
    const ap = Number(ssidId.match(/AP(\d+)/i)?.[1] ?? 0);
    const radio = radios.get(f.WLANViewName ?? "");
    const band: Band =
      radio?.Band === "5GHz" || f.WLANViewName === "DEV.WIFI.RD2" || ap >= 5 ? "5GHz" : "2.4GHz";
    const raw = (f.ACLPolicy ?? "").toLowerCase();
    policies.push({
      ssidId,
      alias: clean(f.Alias) ?? `SSID${ap || ""}`,
      band,
      mode: raw === "ban" ? "Ban" : raw === "allow" ? "Allow" : "Disabled",
    });
  }
  return policies;
}

export function parseMacFilterRules(body: string): MacFilterRule[] {
  const rules: MacFilterRule[] = [];
  for (const f of xmlInstances(body, "OBJ_ACLCFG_ID")) {
    const id = f._InstID?.trim();
    const mac = normalizeMac(f.MACAddress ?? "");
    if (!id || !mac) continue;
    rules.push({ id, mac, name: clean(f.Name) ?? "", interfaceId: f.Interface?.trim() ?? "" });
  }
  return rules;
}

/** The main SSID per band (AP1/AP5), same choice as the Wi-Fi page. */
export function mainSsidPolicies(policies: MacFilterPolicy[]): MacFilterPolicy[] {
  const main: MacFilterPolicy[] = [];
  for (const band of ["2.4GHz", "5GHz"] as Band[]) {
    const onBand = policies.filter((p) => p.band === band);
    const canonical = band === "5GHz" ? "DEV.WIFI.AP5" : "DEV.WIFI.AP1";
    const pick = onBand.find((p) => p.ssidId === canonical) ?? onBand[0];
    if (pick) main.push(pick);
  }
  return main;
}

/** Policy write: every SSID is sent, targets change, the rest are preserved. */
export function buildPolicyFields(
  policies: MacFilterPolicy[],
  targetIds: ReadonlySet<string>,
  mode: MacFilterMode,
): FormField[] {
  const fields: FormField[] = [
    ["IF_ACTION", "Apply"],
    ["_InstNum", String(policies.length)],
  ];
  policies.forEach((p, i) => {
    fields.push([`_InstID_${i}`, p.ssidId]);
    fields.push([`ACLPolicy_${i}`, targetIds.has(p.ssidId) ? mode : p.mode]);
  });
  return fields;
}

export function buildRuleSaveFields(mac: string, interfaceId: string, band?: string): FormField[] {
  return [
    ["IF_ACTION", "Apply"],
    ["_InstID", "-1"],
    ["MACAddress", mac.toUpperCase()],
    // One rule per main SSID; identical names across bands can be refused
    // as duplicates, so the band is part of the name.
    ["Name", band ? `RouterDeck-${band}` : "RouterDeck"],
    ["Interface", interfaceId],
  ];
}

export function buildRuleDeleteFields(id: string): FormField[] {
  return [
    ["IF_ACTION", "Delete"],
    ["_InstID", id],
  ];
}

// ------------------------------------------------------------ PON optical
// Read-only telemetry on optical_info_lua.lua. Some firmware hides this
// behind a superadmin account; the driver treats a denial as "no fiber
// data" instead of failing the overview.

const PON_REG_STATES: Record<string, string> = {
  "1": "O1 Initial",
  "2": "O2 Standby",
  "3": "O3 Serial number",
  "4": "O4 Ranging",
  "5": "O5 Operation",
  "6": "O6 POPUP",
  "7": "O7 Emergency stop",
};

export function parsePonOptical(body: string): Overview["fiber"] {
  const optical = xmlInstances(body, "OBJ_PON_OPTICALPARA_ID")[0];
  const reg = xmlInstances(body, "OBJ_GPONREGSTATUS_ID")[0];
  const rxPowerDbm = parseNumber(optical?.RxPower);
  const txPowerDbm = parseNumber(optical?.TxPower);
  const temperatureC = parseNumber(optical?.Temp);
  const status = reg?.RegStatus ? (PON_REG_STATES[reg.RegStatus.trim()] ?? clean(reg.RegStatus)) : undefined;
  if (rxPowerDbm === undefined && txPowerDbm === undefined && temperatureC === undefined && !status) {
    return undefined;
  }
  return { rxPowerDbm, txPowerDbm, temperatureC, status };
}

// ------------------------------------------------------- parental controls
// Scheduled per-device blocks on firewall_parentctrl_lua.lua. Week is a
// 7-bit mask, Sunday in the top bit (Sun=64 .. Sat=1, 127 = every day).
// The F679L page also serializes its template button names on both Apply
// and Delete; without them the handler refuses the write.

export function weekMask(days: readonly number[]): number {
  return days.reduce((mask, day) => (day >= 0 && day <= 6 ? mask | (64 >> day) : mask), 0);
}

export function maskDays(week: number): number[] {
  return [0, 1, 2, 3, 4, 5, 6].filter((day) => (week & (64 >> day)) !== 0);
}

function clock(hour?: string, min?: string): string {
  const h = Math.min(23, Math.max(0, Number(hour) || 0));
  const m = Math.min(59, Math.max(0, Number(min) || 0));
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function parseParentControls(body: string): ScheduledBlock[] {
  const rules: ScheduledBlock[] = [];
  for (const f of xmlInstances(body, "OBJ_PARENT_CONTROL_ID")) {
    const id = f._InstID?.trim();
    const mac = normalizeMac(f.ChildId ?? "");
    if (!id || !mac) continue;
    rules.push({
      id,
      name: clean(f.Name) ?? "",
      mac,
      enabled: f.Enable === "1",
      days: maskDays(Number(f.Week) || 0),
      start: clock(f.StartHour, f.StartMin),
      end: clock(f.EndHour, f.EndMin),
    });
  }
  return rules;
}

/** Apply (id "-1" creates) and Delete share the page's full field set. */
export function buildParentControlFields(
  action: "Apply" | "Delete",
  id: string,
  input: ScheduledBlockInput,
): FormField[] {
  const [startHour, startMin] = input.start.split(":");
  const [endHour, endMin] = input.end.split(":");
  return [
    ["IF_ACTION", action],
    ["Enable", input.enabled ? "1" : "0"],
    ["_InstID", id],
    ["ChildId", input.mac],
    ["Week", String(weekMask(input.days))],
    ["Name", input.name],
    ["StartHour", String(Number(startHour) || 0)],
    ["StartMin", String(Number(startMin) || 0)],
    ["EndHour", String(Number(endHour) || 0)],
    ["EndMin", String(Number(endMin) || 0)],
    ["FilterMode", "NotAllowed"],
    ["Btn_cancel_ParentCtrl", ""],
    ["Btn_apply_ParentCtrl", ""],
  ];
}

// ------------------------------------------------------------ Wi-Fi writes
// SSID/password Apply on wlan_wlansssidconf_lua.lua. The firmware wants
// the whole PSK config resent, so every field the user did not change is
// preserved from the current config verbatim: Enable, hidden, BeaconType,
// auth modes and encrypt types included. Only ESSID and KeyPassphrase
// carry new values. `passphrase` is already setEncode-encrypted when the
// firmware asks for it, with `encodeValue` as the RSA-wrapped key seed.

export function buildWifiUpdateFields(
  config: MainWifiConfig,
  ssid: string,
  passphrase: string,
  encodeValue?: string,
): FormField[] {
  const f = config.fields;
  const fields: FormField[] = [
    ["IF_ACTION", "Apply"],
    ["_InstID", config.id],
    ["_InstID_PSK", config.pskId],
    ["_PSKCONIG", "Y"],
    ["_WEPCONIG", "N"],
    ["Enable", f.Enable ?? "1"],
    ["ESSID", ssid],
    ["ESSIDHideEnable", f.ESSIDHideEnable ?? "0"],
    ["BeaconType", f.BeaconType ?? "11i"],
    ["WPAAuthMode", f.WPAAuthMode || "PSKAuthentication"],
    ["11iAuthMode", f["11iAuthMode"] || "PSKAuthentication"],
    ["WPAEncryptType", f.WPAEncryptType || "AESEncryption"],
    ["11iEncryptType", f["11iEncryptType"] || "AESEncryption"],
  ];
  if (f.VapIsolationEnable !== undefined) fields.push(["VapIsolationEnable", f.VapIsolationEnable]);
  if (f.MaxUserNum !== undefined) fields.push(["MaxUserNum", f.MaxUserNum]);
  fields.push(["KeyPassphrase", passphrase]);
  if (encodeValue) fields.push(["encode", encodeValue]);
  return fields;
}

/**
 * Guest SSID Apply, field for field as the F679L's own SSID page sends it
 * (captured 2026-12-22 for SSID2/AP2, enable and disable alike; only
 * Enable, ESSID and the passphrase differed). Enabling forces the page's
 * WPA2-PSK-AES shape so a guest pass never lands on an open network;
 * disabling preserves the stored name, passphrase and security. The page
 * also sends re-encoded WEP keys, which the read config cannot reproduce;
 * omitting them leaves the stored keys untouched, as the proven main
 * SSID write already does. `passphrase` is setEncode-encrypted when the
 * firmware asks for it, with `encodeValue` as the RSA-wrapped key seed.
 */
export function buildGuestWifiFields(
  config: WifiSsidConfig,
  opts: { enabled: boolean; ssid: string; passphrase: string; encodeValue?: string },
): FormField[] {
  const f = config.fields;
  const fields: FormField[] = [
    ["IF_ACTION", "Apply"],
    ["Enable", opts.enabled ? "1" : "0"],
    ["_InstID", config.id],
    ["_WEPCONIG", "N"],
    ["_PSKCONIG", "Y"],
    ["BeaconType", opts.enabled ? "11i" : f.BeaconType || "11i"],
    ["WEPAuthMode", f.WEPAuthMode || "None"],
    ["WPAAuthMode", f.WPAAuthMode || "PSKAuthentication"],
    ["11iAuthMode", f["11iAuthMode"] || "PSKAuthentication"],
    ["WPAEncryptType", f.WPAEncryptType || "TKIPandAESEncryption"],
    ["11iEncryptType", f["11iEncryptType"] || "AESEncryption"],
    ["_InstID_WEP0", `${config.id}.WEP1`],
    ["_InstID_WEP1", `${config.id}.WEP2`],
    ["_InstID_WEP2", `${config.id}.WEP3`],
    ["_InstID_WEP3", `${config.id}.WEP4`],
    ["_InstID_PSK", config.pskId],
    ["MasterAuthServerIp", f.MasterAuthServerIp || "..."],
    ["BackupAuthServerIp", f.BackupAuthServerIp || "..."],
    ["MasterAcctServerIp", f.MasterAcctServerIp || "..."],
    ["BackupAcctServerIp", f.BackupAcctServerIp || "..."],
    ["_InstID_GUEST", f._InstID_GUEST ?? ""],
    ["_GUEST", f._GUEST || "N"],
    ["ESSID", opts.ssid],
    ["ESSIDHideEnable", opts.enabled ? "0" : f.ESSIDHideEnable ?? "0"],
    ["EncryptionType", opts.enabled ? "WPA2-PSK-AES" : f.EncryptionType || "WPA2-PSK-AES"],
    ["KeyPassphrase", opts.passphrase],
    ["WEPKeyIndex", f.WEPKeyIndex || "1"],
    ["ShowWEPKey", "0"],
    ["Btn_cancel_WLANSSIDConf", ""],
    ["Btn_apply_WLANSSIDConf", ""],
  ];
  if (opts.encodeValue) fields.push(["encode", opts.encodeValue]);
  return fields;
}

// ----------------------------------------------------------- radio on/off
// wlan_wlanbasiconoff_lua.lua carries both radios plus the radio sleep
// schedule in one Apply. Toggling one band resends the other band and
// the schedule exactly as read, so neither is disturbed.

export interface WifiRadio {
  id: string;
  band: Band;
  enabled: boolean;
}

export interface WifiRadioConfig {
  radios: WifiRadio[];
  timerEnable: string;
  timeStartHour: string;
  timeStartMin: string;
  timeEndHour: string;
  timeEndMin: string;
}

export function parseWifiRadioConfig(body: string): WifiRadioConfig {
  const timer = xmlInstances(body, "OBJ_WLANTIMECFG_ID")[0] ?? {};
  const time = xmlInstances(body, "OBJ_WLANTIME_ID")[0] ?? {};
  const radios: WifiRadio[] = [];
  for (const f of xmlInstances(body, "OBJ_WLANSETTING_ID")) {
    const id = f._InstID?.trim();
    if (!id) continue;
    radios.push({
      id,
      band: f.Band === "5GHz" || id === "DEV.WIFI.RD2" ? "5GHz" : "2.4GHz",
      enabled: f.RadioStatus === "1",
    });
  }
  return {
    radios,
    timerEnable: timer.TimerEnable === "1" ? "1" : "0",
    timeStartHour: time.TimeStartHour || "6",
    timeStartMin: time.TimeStartMin || "0",
    timeEndHour: time.TimeEndHour || "0",
    timeEndMin: time.TimeEndMin || "0",
  };
}

/** Radio toggle Apply; null when the target radio is not in the config. */
export function buildWifiRadioFields(
  config: WifiRadioConfig,
  targetRadioId: string,
  enabled: boolean,
): FormField[] | null {
  if (!config.radios.some((r) => r.id === targetRadioId)) return null;
  const fields: FormField[] = [
    ["IF_ACTION", "Apply"],
    ["RadioStatus", ""],
    ["TimerEnable", config.timerEnable],
  ];
  config.radios.forEach((radio, i) => {
    fields.push([`_InstID_${i}`, radio.id]);
    // The Apply handler expects the band label, whatever spelling the
    // read XML used for it.
    fields.push([`Band_${i}`, radio.band.includes("5") ? "5GHz" : "2.4GHz"]);
    fields.push([`RadioStatus_${i}`, (radio.id === targetRadioId ? enabled : radio.enabled) ? "1" : "0"]);
  });
  // The F679L page also serializes its template's hidden instance fields
  // and button names; without them its handler answers SessionTimeout.
  fields.push(["_InstID", "IGD"]);
  fields.push(["Band", ""]);
  fields.push(["TimeStartHour", config.timeStartHour]);
  fields.push(["TimeStartMin", config.timeStartMin]);
  fields.push(["TimeEndHour", config.timeEndHour]);
  fields.push(["TimeEndMin", config.timeEndMin]);
  fields.push(["Btn_cancel_WlanBasicAdConf", ""]);
  fields.push(["Btn_apply_WlanBasicAdConf", ""]);
  return fields;
}

// --------------------------------------------------------- admin password
// devauth_accountmgr_lua.lua carries the web accounts; its Apply changes
// one account's password. Field shape captured on a real F679L
// (2026-12-22, unifiber account IGD.AU2): Right/Enable/Username are
// resent as read, Password and NewPassword are setEncode-encrypted
// under one seed, Keyword stays empty, and the button names really do
// end in "AccountManag" - the firmware template truncates them itself.

export interface AdminAccount {
  id: string;
  username: string;
  /** Raw account fields, preserved verbatim on write. */
  fields: Fields;
  /** The XML marked Password/NewPassword as getEncode-protected. */
  passwordEncoded: boolean;
}

/**
 * Web accounts from devauth_accountmgr_lua.lua. The object tag around
 * the instances is not part of the capture, so accounts are picked out
 * by shape: an instance carrying both _InstID and Username.
 */
export function parseAdminAccounts(body: string): AdminAccount[] {
  const encoded = encodedFields(body);
  const passwordEncoded = encoded.has("Password") || encoded.has("NewPassword");
  const accounts = new Map<string, AdminAccount>();
  for (const instance of body.matchAll(/<Instance>([\s\S]*?)<\/Instance>/g)) {
    const fields: Fields = {};
    const pairs = [
      ...instance[1].matchAll(/<ParaName>([\s\S]*?)<\/ParaName>\s*<ParaValue>([\s\S]*?)<\/ParaValue>/g),
    ];
    for (const [, name, value] of pairs) fields[decodeXmlText(name)] = decodeXmlText(value);
    const id = fields._InstID?.trim();
    const username = fields.Username?.trim();
    if (!id || !username || accounts.has(id)) continue;
    accounts.set(id, { id, username, fields, passwordEncoded });
  }
  return [...accounts.values()];
}

/** Admin password Apply, field for field as the F679L page sends it. */
export function buildAdminPasswordFields(
  account: AdminAccount,
  current: string,
  next: string,
  encodeValue?: string,
): FormField[] {
  const f = account.fields;
  const fields: FormField[] = [
    ["IF_ACTION", "Apply"],
    ["_InstID", account.id],
    ["Right", f.Right || "2"],
    ["Enable", f.Enable || "1"],
    ["Username", account.username],
    ["Password", current],
    ["NewPassword", next],
    ["Keyword", f.Keyword ?? ""],
    ["Btn_cancel_AccountManag", ""],
    ["Btn_apply_AccountManag", ""],
  ];
  if (encodeValue) fields.push(["encode", encodeValue]);
  return fields;
}

/**
 * The strong-password rules the F679L account page itself states:
 * at least 8 characters, digits + alphabet + special symbols, and no
 * context relationship with the username (same or inverse). Returns
 * the reason a candidate fails, or undefined when it passes.
 */
export function adminPasswordProblem(next: string, username: string): string | undefined {
  if (next.length < 8) return "The new router password must be at least 8 characters.";
  if (!/[0-9]/.test(next) || !/[A-Za-z]/.test(next) || !/[^A-Za-z0-9]/.test(next)) {
    return "The new router password must mix digits, letters and a special symbol.";
  }
  const lower = next.toLowerCase();
  const user = username.toLowerCase();
  if (lower === user || lower === [...user].reverse().join("")) {
    return "The new router password can't be the username or its reverse.";
  }
  return undefined;
}

/** Reboot POST, field for field as the F679L Device Management page sends it. */
export function buildRebootFields(): FormField[] {
  return [
    ["IF_ACTION", "Restart"],
    ["Btn_restart", ""],
  ];
}
