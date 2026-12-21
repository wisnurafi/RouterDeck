import type {
  Device,
  DriverContext,
  DriverFactory,
  Overview,
  RouterDriver,
  SiteBlocking,
  WifiNetwork,
  WifiPatch,
} from "../router/types";
import { RouterError } from "../router/types";
import { Mutex } from "../router/util";
import {
  decodeXmlText,
  extractToken,
  parseDevices,
  parseRouterStatus,
  parseWanStatus,
  parseWifiNetworks,
  probeModel,
  sha256Hex,
  xmlErrorValue,
} from "./zte-zxhn-protocol";

/**
 * ZTE ZXHN GPON ONTs (F679L, F670L and relatives) running the Lua/XML web UI.
 *
 * Login is a three-step handshake:
 *   GET  /?_type=loginData&_tag=login_entry   -> JSON with sess_token
 *   GET  /?_type=loginData&_tag=login_token   -> XML with a numeric challenge
 *   POST /?_type=loginData&_tag=login_entry   -> Password = SHA256(password + challenge)
 * The session itself is a cookie held by the transport bridge.
 *
 * Data pages are stateful: the owning menuView page must be fetched before
 * its menuData XML endpoint answers, otherwise the router replies
 * SessionTimeout. Every read below primes its view first.
 *
 * This first version is read-only on purpose: overview, devices and Wi-Fi
 * can be read, every write reports as unsupported until it has been proven
 * against real hardware.
 */

const VIEW = {
  localNetStatus: "localNetStatus",
  ethWanStatus: "ethWanStatus",
  statusMgr: "statusMgr",
  wlanBasic: "wlanBasic",
} as const;

const DATA = {
  routerStatus: "devmgr_statusmgr_lua.lua",
  wanStatus: "wan_internetstatus_lua.lua",
  lanDevices: "accessdev_landevs_lua.lua",
  wlanClients: "wlan_client_stat_lua.lua",
  wlanSsidConf: "wlan_wlansssidconf_lua.lua",
} as const;

interface LoginEntry {
  sess_token?: string;
  login_need_refresh?: boolean | number | string;
  loginErrMsg?: string;
  lockingTime?: number | string;
  promptMsg?: string;
}

function truthy(v: boolean | number | string | undefined): boolean {
  return v === true || v === 1 || v === "1" || v === "true";
}

class ZteZxhnDriver implements RouterDriver {
  readonly id = "zte-zxhn";
  readonly name = "ZTE ZXHN fiber";
  readonly capabilities = {
    devices: true,
    blockDevices: false,
    wifi: true,
    siteBlocking: false,
    adminPassword: false,
    reboot: false,
    fiber: false,
    advanced: false,
  };
  private lock = new Mutex();
  private sessionToken?: string;
  private tmpToken?: string;

  constructor(private ctx: DriverContext) {}

  get baseUrl() {
    return this.ctx.baseUrl;
  }

  // ---------------------------------------------------------------- transport

  private url(type: string, tag: string, extra: Record<string, string> = {}): string {
    const params = new URLSearchParams({ _type: type, _tag: tag, ...extra, _: String(Date.now()) });
    return `${this.ctx.baseUrl}/?${params.toString()}`;
  }

  private async request(url: string, init: { method?: "GET" | "POST"; body?: string } = {}): Promise<string> {
    const res = await this.ctx.transport.request({
      url,
      method: init.method ?? "GET",
      headers: init.body ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : undefined,
      body: init.body,
      timeoutMs: 20000,
    });
    if (res.status >= 400) throw new RouterError(`The router answered ${res.status}.`, "unknown");
    this.sessionToken = extractToken(res.body, "_sessionTOKEN") ?? this.sessionToken;
    this.tmpToken = extractToken(res.body, "_sessionTmpToken") ?? this.tmpToken;
    return res.body;
  }

  private checkXml(body: string): void {
    const value = xmlErrorValue(body);
    if (!value || value === "SUCC") return;
    if (/sessiontimeout/i.test(value)) {
      throw new RouterError("Your router session expired. Please sign in again.", "session-expired");
    }
    throw new RouterError("The router refused that request.", "rejected");
  }

  /** Fetches the owning menuView page; menuData answers only after this. */
  private async prime(view: string): Promise<void> {
    const body = await this.request(this.url("menuView", view));
    this.checkXml(body);
    if (probeModel(body)) {
      throw new RouterError("Your router session expired. Please sign in again.", "session-expired");
    }
  }

  private async menuData(view: string, tag: string, extra: Record<string, string> = {}): Promise<string> {
    await this.prime(view);
    const body = await this.request(this.url("menuData", tag, extra));
    this.checkXml(body);
    return body;
  }

  // ---------------------------------------------------------------- session

  private async loginEntry(): Promise<LoginEntry> {
    const body = await this.request(this.url("loginData", "login_entry"));
    try {
      return JSON.parse(body) as LoginEntry;
    } catch {
      throw new RouterError("The router sent something RouterDeck couldn't read.", "parse");
    }
  }

  private checkLoginEntry(entry: LoginEntry, submitted: boolean): void {
    const locking = Number(entry.lockingTime ?? 0);
    if (Number.isFinite(locking) && locking > 0) {
      throw new RouterError(
        `Too many failed sign-ins, or another session is active. Try again in ${Math.ceil(locking)} seconds.`,
        "rejected",
      );
    }
    const message = `${entry.loginErrMsg ?? ""} ${entry.promptMsg ?? ""}`.trim();
    if (message && /already|another user|other user|logged in|in use|busy|max user/i.test(message)) {
      throw new RouterError(
        "Another admin session is already open on this router. Close the router's own page in other tabs and try again.",
        "rejected",
      );
    }
    if (submitted && !truthy(entry.login_need_refresh)) {
      throw new RouterError("Wrong username or password.", "auth");
    }
  }

  login(username: string, password: string): Promise<void> {
    return this.lock.run(async () => {
      const boot = await this.loginEntry();
      this.checkLoginEntry(boot, false);
      const bootToken = boot.sess_token?.trim();
      if (!bootToken) throw new RouterError("The router didn't start a sign-in session.", "parse");

      const tokenBody = await this.request(this.url("loginData", "login_token"));
      this.checkXml(tokenBody);
      const challenge = decodeXmlText(tokenBody.replace(/<\/?ajax_response_xml_root>/g, ""));
      if (!challenge) throw new RouterError("The router didn't send a sign-in challenge.", "parse");

      const form = new URLSearchParams({
        action: "login",
        Username: username.trim(),
        Password: await sha256Hex(password + challenge),
        _sessionTOKEN: bootToken,
      });
      const body = await this.request(this.url("loginData", "login_entry"), {
        method: "POST",
        body: form.toString(),
      });
      let entry: LoginEntry;
      try {
        entry = JSON.parse(body) as LoginEntry;
      } catch {
        throw new RouterError("The router sent something RouterDeck couldn't read.", "parse");
      }
      this.checkLoginEntry(entry, true);
      this.sessionToken = entry.sess_token?.trim() || bootToken;

      // Best effort: the shell page carries the rotating session tokens,
      // including the temporary one that encoded Wi-Fi fields are keyed with.
      await this.request(`${this.ctx.baseUrl}/`).catch(() => undefined);
    });
  }

  logout(): Promise<void> {
    return this.lock.run(async () => {
      try {
        if (!this.sessionToken) await this.request(`${this.ctx.baseUrl}/`).catch(() => undefined);
        if (this.sessionToken) {
          const form = new URLSearchParams({ IF_LogOff: "1", _sessionTOKEN: this.sessionToken });
          await this.request(this.url("loginData", "logout_entry"), { method: "POST", body: form.toString() });
        }
      } catch {
        // Signing out locally must never trap the user in the app.
      } finally {
        this.sessionToken = undefined;
        this.tmpToken = undefined;
        await this.ctx.transport.resetSession?.(this.ctx.baseUrl).catch(() => undefined);
      }
    });
  }

  isLoggedIn(): Promise<boolean> {
    return this.lock.run(async () => {
      try {
        await this.menuData(VIEW.statusMgr, DATA.routerStatus);
        return true;
      } catch {
        return false;
      }
    });
  }

  // ---------------------------------------------------------------- reads

  private async readDevices(): Promise<Device[]> {
    await this.prime(VIEW.localNetStatus);
    const wlanBody = await this.request(this.url("menuData", DATA.wlanClients));
    this.checkXml(wlanBody);
    const lanBody = await this.request(this.url("menuData", DATA.lanDevices));
    this.checkXml(lanBody);
    return parseDevices(wlanBody, lanBody);
  }

  getOverview(): Promise<Overview> {
    return this.lock.run(async () => {
      const status = parseRouterStatus(await this.menuData(VIEW.statusMgr, DATA.routerStatus));
      const { wan, internet, dns } = parseWanStatus(
        await this.menuData(VIEW.ethWanStatus, DATA.wanStatus, { TypeUplink: "2", pageType: "1" }),
      );
      const devices = await this.readDevices().catch((e) => {
        if (e instanceof RouterError && e.code === "session-expired") throw e;
        return [] as Device[];
      });

      return {
        identity: {
          model: status.model ?? "ZXHN",
          vendor: "ZTE",
          firmware: status.firmware,
          hardware: status.hardware,
        },
        uptime: status.uptime,
        cpuPercent: status.cpuPercent,
        memoryPercent: status.memoryPercent,
        dns,
        lan: { ip: new URL(this.ctx.baseUrl).hostname },
        internet: {
          online: !!internet?.up,
          publicIp: internet?.ipv4,
          gateway: internet?.gateway,
          uptime: internet?.uptime,
          protocol: internet?.protocol,
        },
        wan,
        deviceCount: devices.length,
        fetchedAt: Date.now(),
      } satisfies Overview;
    });
  }

  getDevices(): Promise<Device[]> {
    return this.lock.run(() => this.readDevices());
  }

  getWifi(): Promise<WifiNetwork[]> {
    return this.lock.run(async () => {
      const body = await this.menuData(VIEW.wlanBasic, DATA.wlanSsidConf);
      return parseWifiNetworks(body, this.tmpToken);
    });
  }

  // ---------------------------------------------------------------- writes
  // Not implemented yet: each write lands only after it has been proven on
  // real ZXHN hardware. Until then the UI must hear a clear "not yet".

  private unsupported(what: string): Promise<never> {
    return Promise.reject(
      new RouterError(`${what} isn't available for this router in RouterDeck yet.`, "unsupported"),
    );
  }

  setDeviceBlocked(): Promise<void> {
    return this.unsupported("Blocking devices");
  }

  updateWifi(_id: string, _patch: WifiPatch): Promise<void> {
    return this.unsupported("Changing Wi-Fi settings");
  }

  getSiteBlocking(): Promise<SiteBlocking> {
    return Promise.resolve({ enabled: false, sites: [] });
  }

  setSiteBlockingEnabled(): Promise<void> {
    return this.unsupported("Blocking websites");
  }

  addBlockedSite(): Promise<void> {
    return this.unsupported("Blocking websites");
  }

  removeBlockedSite(): Promise<void> {
    return this.unsupported("Blocking websites");
  }

  changeAdminPassword(): Promise<void> {
    return this.unsupported("Changing the router password");
  }

  reboot(): Promise<void> {
    return this.unsupported("Restarting the router");
  }
}

export const zteZxhn: DriverFactory = {
  id: "zte-zxhn",
  name: "ZTE ZXHN fiber",
  knownModels: ["ZTE ZXHN F679L / F670L GPON ONTs"],
  beta: true,
  probe(_ctx, home) {
    const model = probeModel(home.body);
    if (model) {
      return Promise.resolve({ confidence: 0.95, model, defaultUsername: "admin" });
    }
    if (/loginData|_tag=login_entry/i.test(home.body) && /zte|zxhn/i.test(home.body)) {
      return Promise.resolve({ confidence: 0.6, model: "ZXHN", defaultUsername: "admin" });
    }
    return Promise.resolve(null);
  },
  create: (ctx) => new ZteZxhnDriver(ctx),
};
