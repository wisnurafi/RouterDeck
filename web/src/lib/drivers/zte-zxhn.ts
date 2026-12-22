import type {
  Device,
  DriverContext,
  DriverFactory,
  GuestWifi,
  GuestWifiConfig,
  Overview,
  RouterDriver,
  ScheduledBlock,
  ScheduledBlockInput,
  SiteBlocking,
  WifiNetwork,
  WifiPatch,
} from "../router/types";
import { RouterError } from "../router/types";
import { Mutex } from "../router/util";
import {
  adminPasswordProblem,
  buildAdminPasswordFields,
  buildGuestWifiFields,
  buildParentControlFields,
  buildPolicyFields,
  buildRebootFields,
  buildRuleDeleteFields,
  buildRuleSaveFields,
  buildWifiRadioFields,
  buildWifiUpdateFields,
  decodeWifiPassword,
  decodeXmlText,
  detectShellCrypto,
  encodeEncodedField,
  encodeFormBody,
  extractToken,
  FALLBACK_RSA_PEM,
  guestSsidConfigs,
  integrityCheckHeader,
  isPskBeacon,
  mainSsidPolicies,
  normalizeMac,
  parseAdminAccounts,
  parseDevices,
  parseGuestWifi,
  parseMacFilterPolicies,
  parseMacFilterRules,
  parseMainWifiConfigs,
  parseParentControls,
  parsePonOptical,
  parseRouterStatus,
  parseWanStatus,
  parseWifiNetworks,
  parseWifiRadioConfig,
  probeModel,
  randomDigitString,
  rsaEncryptBase64,
  sha256Hex,
  xmlErrorValue,
  type FormField,
  type MacFilterPolicy,
  type MacFilterRule,
  type MainWifiConfig,
  type WifiSsidConfig,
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
 * Reads (overview, devices, Wi-Fi) are proven on a real F679L, as is
 * device blocking through the WLAN MAC filter, and SSID/password
 * writes. Writes share one layer (IntegCheck Check header, rotating
 * tmp token, prime-before-POST) plus setEncode field encryption where
 * the firmware asks for it; every other write still reports as
 * unsupported until proven the same way.
 *
 * Writes are menuData POSTs. Firmware with IntegCheck wants a Check header
 * signing the exact form body; the shell page advertises that in commConf.
 */

const VIEW = {
  localNetStatus: "localNetStatus",
  ethWanStatus: "ethWanStatus",
  statusMgr: "statusMgr",
  wlanBasic: "wlanBasic",
  wlanAdvanced: "wlanAdvanced",
  parentCtrl: "parentCtrl",
  ponOpticalInfo: "ponopticalinfo",
  accountMgr: "accountMgr",
  rebootAndReset: "rebootAndReset",
} as const;

const DATA = {
  routerStatus: "devmgr_statusmgr_lua.lua",
  wanStatus: "wan_internetstatus_lua.lua",
  lanDevices: "accessdev_landevs_lua.lua",
  wlanClients: "wlan_client_stat_lua.lua",
  wlanSsidConf: "wlan_wlansssidconf_lua.lua",
  wlanRadio: "wlan_wlanbasiconoff_lua.lua",
  macFilterPolicy: "wlan_macfilteraclpolicy_lua.lua",
  macFilterRule: "wlan_macfilterrule_lua.lua",
  parentCtrl: "firewall_parentctrl_lua.lua",
  opticalInfo: "optical_info_lua.lua",
  accountMgr: "devauth_accountmgr_lua.lua",
  restartMgr: "devmgr_restartmgr_lua.lua",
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
    blockDevices: true,
    // WLAN MAC filtering: a blocked device cannot join the Wi-Fi at all,
    // and devices on a cable are not affected.
    blockScope: "wifi" as const,
    wifi: true,
    siteBlocking: false,
    scheduledBlocking: true,
    adminPassword: true,
    reboot: true,
    fiber: true,
    advanced: false,
  };
  private lock = new Mutex();
  private sessionToken?: string;
  private tmpToken?: string;
  private integCheck?: boolean;
  private setEncode?: boolean;
  private rsaPem?: string;
  private fiberCache?: { at: number; value: Overview["fiber"] };
  /** Account signed in with, so writes target that account's instance. */
  private username?: string;

  constructor(private ctx: DriverContext) {}

  get baseUrl() {
    return this.ctx.baseUrl;
  }

  // ---------------------------------------------------------------- transport

  private url(type: string, tag: string, extra: Record<string, string> = {}): string {
    const params = new URLSearchParams({ _type: type, _tag: tag, ...extra, _: String(Date.now()) });
    return `${this.ctx.baseUrl}/?${params.toString()}`;
  }

  private async request(
    url: string,
    init: { method?: "GET" | "POST"; body?: string; headers?: Record<string, string> } = {},
  ): Promise<string> {
    const res = await this.ctx.transport.request({
      url,
      method: init.method ?? "GET",
      headers: init.body
        ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", ...init.headers }
        : init.headers,
      body: init.body,
      timeoutMs: 20000,
    });
    if (res.status >= 400) throw new RouterError(`The router answered ${res.status}.`, "unknown");
    // The rotating token pages hand out is _sessionTmpToken; the plain
    // _sessionTOKEN assignment can be stale, and posting it gets
    // "This page has expired" from the firmware. Prefer the tmp value
    // for writes too, falling back to the plain one.
    this.tmpToken = extractToken(res.body, "_sessionTmpToken") ?? this.tmpToken;
    this.sessionToken =
      extractToken(res.body, "_sessionTmpToken") ??
      extractToken(res.body, "_sessionTOKEN") ??
      this.sessionToken;
    // The login page also matches the plaintext-shell shape; it must not
    // downgrade what an authenticated shell already established.
    const crypto = probeModel(res.body) ? undefined : detectShellCrypto(res.body);
    if (crypto) {
      // A menuView page without commConf looks plaintext even on protected
      // firmware, so only an explicit commConf may turn IntegCheck off.
      // Inferring "off" here once sent a block POST without its Check
      // header and the router answered 400.
      if (crypto.integCheck || crypto.explicit) this.integCheck = crypto.integCheck;
      if (crypto.explicit && crypto.setEncode !== undefined) this.setEncode = crypto.setEncode;
      this.rsaPem = crypto.rsaPem ?? this.rsaPem;
    }
    return res.body;
  }

  private checkXml(body: string): void {
    const value = xmlErrorValue(body);
    if (!value || value === "SUCC") return;
    const param = body.match(/<IF_ERRORPARAM>([\s\S]*?)<\/IF_ERRORPARAM>/)?.[1]?.trim();
    if (/sessiontimeout/i.test(value)) {
      const detail = param && param !== "SUCC" ? ` (${param.replace(/[<>]/g, "").trim().slice(0, 80)})` : "";
      throw new RouterError(
        `Your router session expired. Please sign in again.${detail}`,
        "session-expired",
      );
    }
    // Surface the firmware's own reason; a bare "refused" once hid whether
    // a write failed on parameters, privilege, or something else entirely.
    const detail = param && param !== "SUCC" ? `${value}, ${param}` : value;
    const reason = detail.replace(/[<>]/g, "").trim().slice(0, 120);
    throw new RouterError(
      reason ? `The router refused that request (${reason}).` : "The router refused that request.",
      "rejected",
    );
  }

  /**
   * Names the failing step; firmware reasons alone ("FAIL", a bare
   * session-expired) don't say where a write actually stopped.
   */
  private async step<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      // At most two labels: the innermost step and its caller.
      if (e instanceof RouterError && e.message.split("(while ").length <= 2) {
        throw new RouterError(`${e.message} (while ${what})`, e.code);
      }
      throw e;
    }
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

  /**
   * One menuData write. Primes the owning view immediately before posting,
   * like the firmware's own pages do; a menuData read in between can leave
   * the write refused. Adds the rotating session token as the last field
   * and, on IntegCheck firmware, the Check header over the exact body.
   */
  private async postMenuData(
    view: string,
    tag: string,
    fields: readonly FormField[],
    opts: { prime?: boolean } = {},
  ): Promise<void> {
    if (opts.prime !== false) {
      await this.step(`priming the ${view} page`, () => this.prime(view));
    }
    if (!this.sessionToken || this.integCheck === undefined) {
      // The shell page carries both the fresh token and commConf.
      const shell = await this.request(`${this.ctx.baseUrl}/`);
      if (probeModel(shell)) {
        throw new RouterError("Your router session expired. Please sign in again.", "session-expired");
      }
    }
    if (!this.sessionToken) {
      throw new RouterError("Your router session expired. Please sign in again.", "session-expired");
    }
    const body = encodeFormBody([...fields, ["_sessionTOKEN", this.sessionToken]]);
    const headers: Record<string, string> = {};
    // Unknown means the shell said nothing readable; protected is the safe
    // assumption for this UI family, plaintext firmware ignores the header.
    if (this.integCheck !== false) {
      headers.Check = await integrityCheckHeader(body, this.rsaPem ?? FALLBACK_RSA_PEM);
    }
    const params = new URLSearchParams({ _type: "menuData", _tag: tag });
    await this.step(`posting to ${tag}`, async () => {
      const reply = await this.request(`${this.ctx.baseUrl}/?${params.toString()}`, {
        method: "POST",
        body,
        headers,
      });
      this.checkXml(reply);
    });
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
      this.username = username.trim();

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
        this.integCheck = undefined;
        this.setEncode = undefined;
        this.rsaPem = undefined;
        this.fiberCache = undefined;
        this.username = undefined;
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

  private async readMacFilter(): Promise<{ policies: MacFilterPolicy[]; rules: MacFilterRule[] }> {
    await this.prime(VIEW.wlanAdvanced);
    const policyBody = await this.request(this.url("menuData", DATA.macFilterPolicy));
    this.checkXml(policyBody);
    const ruleBody = await this.request(this.url("menuData", DATA.macFilterRule));
    this.checkXml(ruleBody);
    return { policies: parseMacFilterPolicies(policyBody), rules: parseMacFilterRules(ruleBody) };
  }

  /** MACs currently banned from a main SSID. */
  private bannedMacs(policies: MacFilterPolicy[], rules: MacFilterRule[]): Set<string> {
    const banned = new Set<string>();
    for (const main of mainSsidPolicies(policies)) {
      if (main.mode !== "Ban") continue;
      for (const rule of rules) {
        if (rule.interfaceId === main.ssidId) banned.add(rule.mac);
      }
    }
    return banned;
  }

  private async readDevices(): Promise<Device[]> {
    await this.prime(VIEW.localNetStatus);
    const wlanBody = await this.request(this.url("menuData", DATA.wlanClients));
    this.checkXml(wlanBody);
    const lanBody = await this.request(this.url("menuData", DATA.lanDevices));
    this.checkXml(lanBody);
    const devices = parseDevices(wlanBody, lanBody);

    // Blocked status is decoration on top of the client lists: if the MAC
    // filter pages fail, devices still show, just without the badge.
    const banned = await this.readMacFilter()
      .then(({ policies, rules }) => this.bannedMacs(policies, rules))
      .catch((e) => {
        if (e instanceof RouterError && e.code === "session-expired") throw e;
        return new Set<string>();
      });
    const seen = new Set(devices.map((d) => d.mac));
    for (const device of devices) device.blocked = banned.has(device.mac);
    for (const mac of banned) {
      if (!seen.has(mac)) {
        devices.push({ mac, medium: "wifi", online: false, blocked: true });
      }
    }
    return devices;
  }

  /**
   * PON optical telemetry, cached for a minute. Firmware that gates this
   * behind a superadmin account answers with a denial (often dressed as
   * SessionTimeout); that means "no fiber data", never a failed overview.
   * The status and WAN reads earlier in the same overview already proved
   * the session is alive.
   */
  private async readFiber(): Promise<Overview["fiber"]> {
    if (this.fiberCache && Date.now() - this.fiberCache.at < 60_000) {
      return this.fiberCache.value;
    }
    let value: Overview["fiber"];
    try {
      value = parsePonOptical(await this.menuData(VIEW.ponOpticalInfo, DATA.opticalInfo));
    } catch {
      value = undefined;
    }
    this.fiberCache = { at: Date.now(), value };
    return value;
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
      const fiber = await this.readFiber();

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
        fiber,
        deviceCount: devices.filter((d) => d.online).length,
        fetchedAt: Date.now(),
      } satisfies Overview;
    });
  }

  getDevices(): Promise<Device[]> {
    return this.lock.run(() => this.readDevices());
  }

  /** Main SSID configs plus their decoded view, from one config read. */
  private async readMainWifi(): Promise<{ configs: MainWifiConfig[]; networks: WifiNetwork[] }> {
    const body = await this.menuData(VIEW.wlanBasic, DATA.wlanSsidConf);
    return {
      configs: parseMainWifiConfigs(body),
      networks: await parseWifiNetworks(body, this.tmpToken),
    };
  }

  getWifi(): Promise<WifiNetwork[]> {
    return this.lock.run(async () => (await this.readMainWifi()).networks);
  }

  // ---------------------------------------------------------------- writes
  // Blocking goes through the WLAN MAC filter, SSID/password through the
  // SSID config Apply. The remaining writes land one at a time, each
  // after proof on real hardware; until then the UI must hear a clear
  // "not yet".

  private unsupported(what: string): Promise<never> {
    return Promise.reject(
      new RouterError(`${what} isn't available for this router in RouterDeck yet.`, "unsupported"),
    );
  }

  setDeviceBlocked(macInput: string, blocked: boolean): Promise<void> {
    return this.lock.run(async () => {
      const mac = normalizeMac(macInput);
      if (!mac) throw new RouterError("That device address doesn't look right.", "rejected");

      const { policies, rules } = await this.readMacFilter();
      const main = mainSsidPolicies(policies);
      if (!main.length) {
        throw new RouterError("Blocking devices isn't available for this router in RouterDeck yet.", "unsupported");
      }
      // In Allow mode the rule list means the opposite. Flipping the policy
      // from here would silently change who may join at all, so refuse and
      // let the user change the mode in the router's own page first.
      if (main.some((p) => p.mode === "Allow")) {
        throw new RouterError(
          "Your Wi-Fi MAC filter is in allow-list mode. Switch it to block-list mode in the router's own page first.",
          "rejected",
        );
      }
      const mainIds = new Set(main.map((p) => p.ssidId));
      const own = rules.filter((r) => r.mac === mac && mainIds.has(r.interfaceId));

      if (blocked) {
        // Rules first, policy last: a rule under a Disabled policy does
        // nothing, so a failure midway never half-blocks anyone.
        for (const ssid of main) {
          if (!own.some((r) => r.interfaceId === ssid.ssidId)) {
            await this.step(`saving the ${ssid.band} block rule`, () =>
              this.postMenuData(VIEW.wlanAdvanced, DATA.macFilterRule, buildRuleSaveFields(mac, ssid.ssidId, ssid.band)),
            );
          }
        }
        if (main.some((p) => p.mode !== "Ban")) {
          await this.step("switching the MAC filter to block mode", () =>
            this.postMenuData(VIEW.wlanAdvanced, DATA.macFilterPolicy, buildPolicyFields(policies, mainIds, "Ban")),
          );
        }
      } else {
        for (const rule of own) {
          await this.step("removing the block rule", () =>
            this.postMenuData(VIEW.wlanAdvanced, DATA.macFilterRule, buildRuleDeleteFields(rule.id)),
          );
        }
        // The Ban policy stays: other rules may rely on it, and an empty
        // ban list blocks nobody.
      }

      // The firmware answers SUCC even for some no-ops, so read back and
      // only claim success when the router state actually matches.
      const after = await this.readMacFilter();
      const banned = this.bannedMacs(after.policies, after.rules).has(mac);
      if (banned !== blocked) {
        throw new RouterError(
          blocked
            ? "The router didn't apply the block. Please try again."
            : "The router didn't lift the block. Please try again.",
          "rejected",
        );
      }
    });
  }

  /** Radio on/off for the band the given main SSID sits on. */
  private async setRadioEnabled(id: string, enabled: boolean): Promise<void> {
    const { configs } = await this.step("reading the Wi-Fi config", () => this.readMainWifi());
    const config = configs.find((c) => c.id === id);
    if (!config) {
      throw new RouterError("That Wi-Fi network wasn't found on the router.", "rejected");
    }
    if (config.fields.Enable !== "1") {
      throw new RouterError(
        "This network is disabled in the router's own settings, so the radio switch can't turn it on. Enable it on the router's page first.",
        "unsupported",
      );
    }
    const readRadio = async () =>
      parseWifiRadioConfig(await this.menuData(VIEW.wlanBasic, DATA.wlanRadio));
    const radioConfig = await this.step("reading the radio state", readRadio);
    const fields = buildWifiRadioFields(radioConfig, config.radioId, enabled);
    if (!fields) {
      throw new RouterError("That Wi-Fi radio wasn't found on the router.", "rejected");
    }
    // Already in the wanted state: no write, no radio restart.
    if (radioConfig.radios.find((r) => r.id === config.radioId)?.enabled === enabled) return;

    // No re-prime here: the radio read just primed wlanBasic, and this
    // Apply follows that read directly.
    await this.step(`turning the ${config.band} radio ${enabled ? "on" : "off"}`, () =>
      this.postMenuData(VIEW.wlanBasic, DATA.wlanRadio, fields, { prime: false }),
    );

    let reachable = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((r) => setTimeout(r, 2000));
      const after = await readRadio().catch((e) => {
        if (e instanceof RouterError && e.code === "session-expired") {
          throw new RouterError(`${e.message} (while verifying the radio switch)`, e.code);
        }
        return null;
      });
      if (!after) continue;
      reachable = true;
      if (after.radios.find((r) => r.id === config.radioId)?.enabled === enabled) return;
    }
    throw new RouterError(
      reachable
        ? `The router didn't turn the ${config.band} Wi-Fi ${enabled ? "on" : "off"}. Try again, or use the router's own page.`
        : `The ${config.band} Wi-Fi switch was sent, but RouterDeck couldn't reconnect to verify it. Reconnect your devices and refresh.`,
      "rejected",
    );
  }

  updateWifi(id: string, patch: WifiPatch): Promise<void> {
    if (patch.enabled !== undefined) {
      if (patch.ssid !== undefined || patch.password !== undefined) {
        return Promise.reject(
          new RouterError("Change the name/password and the on/off switch separately.", "validation"),
        );
      }
      return this.lock.run(() => this.setRadioEnabled(id, patch.enabled!));
    }
    const ssid = patch.ssid?.trim();
    if (ssid !== undefined && (!ssid || new TextEncoder().encode(ssid).length > 32)) {
      return Promise.reject(new RouterError("Network name must be 1-32 characters.", "validation"));
    }
    if (
      patch.password !== undefined &&
      (patch.password.length < 8 || patch.password.length > 63 || /[^\x20-\x7e]/.test(patch.password))
    ) {
      return Promise.reject(
        new RouterError("Wi-Fi password must be 8-63 printable characters.", "validation"),
      );
    }
    if (ssid === undefined && patch.password === undefined) return Promise.resolve();

    return this.lock.run(async () => {
      // Applying one password to both bands saves back to back; the
      // first save restarts its radio, so the second read may need a
      // moment before the config answers again.
      let configs: MainWifiConfig[] | undefined;
      for (let attempt = 0; attempt < 4 && !configs; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 2000));
        configs = await this.readMainWifi()
          .then((r) => r.configs)
          .catch((e) => {
            if (attempt === 3 || (e instanceof RouterError && e.code === "session-expired")) throw e;
            return undefined;
          });
      }
      const config = configs?.find((c) => c.id === id);
      if (!config) {
        throw new RouterError("That Wi-Fi network wasn't found on the router.", "rejected");
      }
      // Open and WEP networks write through a different config shape;
      // sending them a PSK Apply could silently turn security on.
      if (!isPskBeacon(config.fields.BeaconType)) {
        throw new RouterError(
          "Changing this network's name or password isn't available in RouterDeck yet. Use the router's own page.",
          "unsupported",
        );
      }
      const nextSsid = ssid ?? config.fields.ESSID ?? "";
      if (!nextSsid) {
        throw new RouterError("RouterDeck couldn't read the current Wi-Fi name.", "rejected");
      }
      const nextPassword = patch.password ?? (await decodeWifiPassword(config, this.tmpToken));
      if (!nextPassword) {
        throw new RouterError(
          "RouterDeck couldn't read the current Wi-Fi password, so it can't keep it while renaming. Enter a new password too.",
          "rejected",
        );
      }

      const { passphrase, encodeValue } = await this.encodePassphrase(config, nextPassword);

      await this.step(`saving the ${config.band} Wi-Fi settings`, () =>
        this.postMenuData(
          VIEW.wlanBasic,
          DATA.wlanSsidConf,
          buildWifiUpdateFields(config, nextSsid, passphrase, encodeValue),
        ),
      );

      // Saving restarts the radio and the firmware answers SUCC even for
      // some no-ops, so read back until the new values show. If this
      // device was on the renamed network, the router may simply be
      // unreachable from here until it rejoins under the new details.
      let reachable = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((r) => setTimeout(r, 2000));
        const after = await this.readMainWifi().catch((e) => {
          if (e instanceof RouterError && e.code === "session-expired") throw e;
          return null;
        });
        if (!after) continue;
        reachable = true;
        const network = after.networks.find((n) => n.id === id);
        if (
          network &&
          (ssid === undefined || network.ssid === nextSsid) &&
          (patch.password === undefined || network.password === nextPassword)
        ) {
          return;
        }
      }
      throw new RouterError(
        reachable
          ? "The router didn't apply the new Wi-Fi settings. Try again, or change them on the router's own page."
          : "The new Wi-Fi settings were sent, but RouterDeck couldn't reconnect to verify them. If the name or password changed, reconnect your devices and refresh.",
        "rejected",
      );
    });
  }

  /**
   * setEncode firmware wants secret fields AES-encrypted under a one-off
   * key seed that travels RSA-wrapped in the encode field. One seed
   * covers every field of a single Apply, as the router's own pages do.
   */
  private async encodeSecrets(
    values: string[],
  ): Promise<{ values: string[]; encodeValue: string }> {
    if (!this.rsaPem) {
      const shell = await this.request(`${this.ctx.baseUrl}/`);
      if (probeModel(shell)) {
        throw new RouterError("Your router session expired. Please sign in again.", "session-expired");
      }
    }
    const cryptoKey = randomDigitString(16);
    const cryptoIv = randomDigitString(16);
    return {
      values: await Promise.all(values.map((v) => encodeEncodedField(v, cryptoKey, cryptoIv))),
      encodeValue: rsaEncryptBase64(this.rsaPem ?? FALLBACK_RSA_PEM, `${cryptoKey}+${cryptoIv}`),
    };
  }

  /**
   * The XML marking KeyPassphrase encoded proves the paired getEncode;
   * only an explicit commConf "setEncode": false opts out.
   */
  private async encodePassphrase(
    config: WifiSsidConfig,
    password: string,
  ): Promise<{ passphrase: string; encodeValue?: string }> {
    if (!config.passwordEncoded || this.setEncode === false) return { passphrase: password };
    const { values, encodeValue } = await this.encodeSecrets([password]);
    return { passphrase: values[0], encodeValue };
  }

  // ---------------------------------------------------------------- guest Wi-Fi
  // Guest passes run on the spare SSIDs beside the main network on each
  // band (F679L: SSID2-4 + SSID6-8, paired into three slots). The Apply
  // shape is the router page's own, captured on a real F679L; the page
  // offers no isolation or device-limit control, so those are reported
  // from the config but never written.

  getGuestWifi(slot = 0): Promise<GuestWifi> {
    return this.lock.run(async () => {
      const body = await this.menuData(VIEW.wlanBasic, DATA.wlanSsidConf);
      const guest = await parseGuestWifi(body, slot, this.tmpToken);
      if (!guest) {
        throw new RouterError("Guest Wi-Fi isn't available for this router in RouterDeck yet.", "unsupported");
      }
      return guest;
    });
  }

  setGuestWifi(cfg: GuestWifiConfig): Promise<void> {
    const slot = cfg.slot ?? 0;
    if (!Number.isInteger(slot) || slot < 0) {
      return Promise.reject(new RouterError("That guest network doesn't exist.", "validation"));
    }
    const ssid = cfg.ssid?.trim();
    if (cfg.enabled) {
      if (!ssid || new TextEncoder().encode(ssid).length > 32) {
        return Promise.reject(new RouterError("Guest network name must be 1-32 characters.", "validation"));
      }
      if (!cfg.password || cfg.password.length < 8 || cfg.password.length > 63 || /[^\x20-\x7e]/.test(cfg.password)) {
        return Promise.reject(
          new RouterError("Guest password must be 8-63 printable characters.", "validation"),
        );
      }
    }

    return this.lock.run(async () => {
      const body = await this.step("reading the Wi-Fi config", () =>
        this.menuData(VIEW.wlanBasic, DATA.wlanSsidConf),
      );
      const configs = guestSsidConfigs(body)[slot];
      if (!configs?.length) {
        throw new RouterError("Guest Wi-Fi isn't available for this router in RouterDeck yet.", "unsupported");
      }
      const targetBands = cfg.enabled
        ? cfg.bands?.length
          ? [...new Set(cfg.bands)]
          : configs.map((c) => c.band)
        : [];
      for (const band of targetBands) {
        const config = configs.find((c) => c.band === band);
        if (!config) {
          throw new RouterError(`This router has no guest network on the ${band} band.`, "unsupported");
        }
        if (!config.radioEnabled) {
          throw new RouterError(
            `The ${band} Wi-Fi radio is off, so the guest network can't broadcast there. Turn the radio on first.`,
            "rejected",
          );
        }
      }

      let wrote = false;
      for (const config of configs) {
        const wantEnabled = targetBands.includes(config.band);
        // Already off and staying off: no write, no radio restart.
        if (!wantEnabled && config.fields.Enable !== "1") continue;
        const nextSsid = wantEnabled ? ssid! : config.fields.ESSID || "Guest";
        // Disabling preserves the stored passphrase; if it cannot be
        // decoded, the next enable overwrites it with the pass password.
        const nextPassword = wantEnabled
          ? cfg.password!
          : ((await decodeWifiPassword(config, this.tmpToken)) ?? "RouterDeck-Guest");
        const { passphrase, encodeValue } = await this.encodePassphrase(config, nextPassword);
        if (wrote) await new Promise((r) => setTimeout(r, 2000));
        await this.step(
          `${wantEnabled ? "creating" : "turning off"} the ${config.band} guest network`,
          () =>
            this.postMenuData(
              VIEW.wlanBasic,
              DATA.wlanSsidConf,
              buildGuestWifiFields(config, { enabled: wantEnabled, ssid: nextSsid, passphrase, encodeValue }),
            ),
        );
        wrote = true;
      }

      // SUCC alone proves nothing on this firmware; read back until the
      // guest state matches what was asked for.
      let reachable = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt || wrote) await new Promise((r) => setTimeout(r, 2000));
        const after = await this.menuData(VIEW.wlanBasic, DATA.wlanSsidConf)
          .then((b) => parseGuestWifi(b, slot, this.tmpToken))
          .catch((e) => {
            if (e instanceof RouterError && e.code === "session-expired") throw e;
            return null;
          });
        if (!after) continue;
        reachable = true;
        const bandsMatch =
          after.bands.length === targetBands.length &&
          targetBands.every((band) => after.bands.includes(band));
        if (
          bandsMatch &&
          (!cfg.enabled || (after.enabled && after.ssid === ssid && after.password === cfg.password))
        ) {
          return;
        }
      }
      throw new RouterError(
        reachable
          ? "The router didn't apply the guest network change. Try again, or use the router's own page."
          : "The guest network change was sent, but RouterDeck couldn't reconnect to verify it. Reconnect your devices and refresh.",
        "rejected",
      );
    });
  }

  private async readScheduledBlocks(): Promise<ScheduledBlock[]> {
    const body = await this.step("reading scheduled blocks", () =>
      this.menuData(VIEW.parentCtrl, DATA.parentCtrl),
    );
    return parseParentControls(body);
  }

  private validateScheduledBlock(input: ScheduledBlockInput): ScheduledBlockInput {
    const mac = normalizeMac(input.mac);
    if (!mac) throw new RouterError("That device address doesn't look right.", "validation");
    const name = input.name.trim();
    if (!name || new TextEncoder().encode(name).length > 32) {
      throw new RouterError("Give the schedule a name of up to 32 bytes.", "validation");
    }
    const days = [...new Set(input.days)].filter((d) => d >= 0 && d <= 6).sort();
    if (days.length === 0) throw new RouterError("Pick at least one day.", "validation");
    const validClock = (v: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    if (!validClock(input.start) || !validClock(input.end) || input.start === input.end) {
      throw new RouterError("Pick a start and end time that differ.", "validation");
    }
    return { ...input, mac, name, days };
  }

  private async writeScheduledBlock(
    action: "Apply" | "Delete",
    id: string,
    input: ScheduledBlockInput,
  ): Promise<void> {
    await this.step(`${action === "Delete" ? "deleting" : "saving"} the schedule`, () =>
      this.postMenuData(VIEW.parentCtrl, DATA.parentCtrl, buildParentControlFields(action, id, input)),
    );
    // The firmware answers SUCC for some no-ops; only the readback counts.
    const rules = await this.readScheduledBlocks();
    const present =
      action === "Delete"
        ? rules.some((r) => r.id === id)
        : rules.some(
            (r) =>
              (id === "-1" || r.id === id) &&
              r.mac === input.mac &&
              r.name === input.name &&
              r.enabled === input.enabled &&
              r.start === input.start &&
              r.end === input.end &&
              r.days.join() === input.days.join(),
          );
    if (action === "Delete" ? present : !present) {
      throw new RouterError("The router didn't keep that schedule change.", "rejected");
    }
  }

  getScheduledBlocks(): Promise<ScheduledBlock[]> {
    return this.lock.run(() => this.readScheduledBlocks());
  }

  addScheduledBlock(input: ScheduledBlockInput): Promise<void> {
    return this.lock.run(() => this.writeScheduledBlock("Apply", "-1", this.validateScheduledBlock(input)));
  }

  updateScheduledBlock(id: string, input: ScheduledBlockInput): Promise<void> {
    return this.lock.run(() => this.writeScheduledBlock("Apply", id, this.validateScheduledBlock(input)));
  }

  removeScheduledBlock(id: string): Promise<void> {
    return this.lock.run(async () => {
      const rule = (await this.readScheduledBlocks()).find((r) => r.id === id);
      if (!rule) return;
      const { id: _id, ...input } = rule;
      await this.writeScheduledBlock("Delete", id, input);
    });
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

  changeAdminPassword(current: string, next: string): Promise<void> {
    if (!current) {
      return Promise.reject(new RouterError("Enter your current router password.", "validation"));
    }
    return this.lock.run(async () => {
      const body = await this.step("reading the router accounts", () =>
        this.menuData(VIEW.accountMgr, DATA.accountMgr),
      );
      const accounts = parseAdminAccounts(body);
      const account =
        accounts.find((a) => a.username === this.username) ??
        (accounts.length === 1 ? accounts[0] : undefined);
      if (!account) {
        throw new RouterError(
          "Changing the router password isn't available for this account in RouterDeck yet. Use the router's own page.",
          "unsupported",
        );
      }
      // The account page states its strong-password rules; check them
      // here so a weak candidate fails with the reason, not a bare FAIL.
      const problem = adminPasswordProblem(next, account.username);
      if (problem) throw new RouterError(problem, "validation");

      // Captured F679L shape: both passwords setEncode-encrypted under
      // one seed. Plaintext only when the firmware says so explicitly.
      let values = [current, next];
      let encodeValue: string | undefined;
      if (this.setEncode !== false && (account.passwordEncoded || this.setEncode === true)) {
        ({ values, encodeValue } = await this.encodeSecrets(values));
      }
      await this.step("changing the router password", () =>
        this.postMenuData(
          VIEW.accountMgr,
          DATA.accountMgr,
          buildAdminPasswordFields(account, values[0], values[1], encodeValue),
        ),
      );
    });
  }

  reboot(): Promise<void> {
    return this.lock.run(async () => {
      // The F679L answers SUCC before it goes down, so a refusal still
      // surfaces with the firmware's reason instead of a dropped socket.
      await this.step("restarting the router", () =>
        this.postMenuData(VIEW.rebootAndReset, DATA.restartMgr, buildRebootFields()),
      );
      // The reboot kills the session; don't keep posting its token.
      this.sessionToken = undefined;
      this.tmpToken = undefined;
      this.username = undefined;
      this.fiberCache = undefined;
    });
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
