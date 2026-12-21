import type { Band, Device, WanConnection, WifiNetwork } from "../router/types";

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

export function clean(value?: string): string | undefined {
  const v = value?.trim();
  if (!v || v === "NULL" || v === "0.0.0.0" || v === "::") return undefined;
  return v;
}

// Kept local (instead of router/util) so this module stays dependency-free
// and its fixture tests can run under plain Node type stripping.
function normalizeMac(input: string): string | null {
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

export async function parseWifiNetworks(body: string, tmpToken?: string): Promise<WifiNetwork[]> {
  const encoded = encodedFields(body).has("KeyPassphrase");
  const radios = new Map(xmlInstances(body, "OBJ_WLANSETTING_ID").map((f) => [f._InstID, f]));
  const pskByAp = new Map<string, string>();
  for (const f of xmlInstances(body, "OBJ_WLANPSK_ID")) {
    const apId = (f._InstID ?? "").replace(/\.PSK\d+$/i, "");
    if (apId && f.KeyPassphrase) pskByAp.set(apId, f.KeyPassphrase);
  }

  const apsByBand = new Map<Band, Fields[]>();
  for (const f of xmlInstances(body, "OBJ_WLANAP_ID")) {
    const radio = radios.get(f.WLANViewName ?? "");
    const band: Band = radio?.Band === "5GHz" || f.WLANViewName === "DEV.WIFI.RD2" ? "5GHz" : "2.4GHz";
    apsByBand.set(band, [...(apsByBand.get(band) ?? []), f]);
  }
  // AP1/AP5 are the main networks; the other slots are extra/guest SSIDs,
  // which RouterDeck handles separately later. Fall back to the first AP
  // on the radio if a firmware numbers them differently.
  const mainByBand = new Map<Band, Fields>();
  for (const [band, aps] of apsByBand) {
    const canonical = band === "5GHz" ? "DEV.WIFI.AP5" : "DEV.WIFI.AP1";
    mainByBand.set(band, aps.find((f) => f._InstID === canonical) ?? aps[0]);
  }

  const networks: WifiNetwork[] = [];
  for (const band of ["2.4GHz", "5GHz"] as Band[]) {
    const f = mainByBand.get(band);
    if (!f) continue;
    const rawPassword = pskByAp.get(f._InstID ?? "");
    let password: string | undefined;
    if (rawPassword && !/^(none|open|basic|wep)$/i.test(f.BeaconType ?? "")) {
      if (!encoded) {
        password = rawPassword;
      } else {
        // Encoded fields are AES ciphertext on current firmware and plain
        // base64 on older builds. Never surface the ciphertext itself.
        if (tmpToken) password = await decodeEncodedField(rawPassword, tmpToken);
        if (!password) {
          const decoded = base64ToBytes(rawPassword);
          password = decoded ? printableText(decoded) : undefined;
        }
      }
    }
    networks.push({
      id: f._InstID ?? band,
      band,
      enabled: f.Enable === "1" && radios.get(f.WLANViewName ?? "")?.RadioStatus !== "0",
      ssid: f.ESSID ?? "",
      password,
      security: securityLabel(f),
      hidden: f.ESSIDHideEnable === "1",
      editable: { ssid: false, password: false, enabled: false },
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
        : /internet/i.test(name)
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
  const internet = wan.find((w) => w.kind === "internet") ?? wan.find((w) => w.up);
  const fields = internet ? rows[wan.indexOf(internet)] : undefined;
  const dns = [fields?.DNS1, fields?.DNS2, fields?.DNS3]
    .map(clean)
    .filter((d): d is string => !!d);
  return { wan, internet, dns };
}
